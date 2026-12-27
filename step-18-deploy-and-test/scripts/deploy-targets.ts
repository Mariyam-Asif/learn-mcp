import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { symmetricDecrypt } from "better-auth/crypto";
import { SignJWT, importJWK, type JWK } from "jose";
import { readLocalVar } from "./migrate";

/**
 * The deployed environments that operator scripts can target. Development is
 * local only, so every deployed check names staging or production explicitly.
 * The deployable resource ids mirror cloudflare.config.ts; the URLs use the
 * free workers.dev hostnames recorded in plan.md.
 */

export type DeployEnv = "staging" | "production";
export type CompanyKey = "A" | "B";

export type CompanyIdentity = {
  label: string;
  userId: string;
  orgId: string;
};

export type DeployTarget = {
  env: DeployEnv;
  d1DatabaseId: string;
  mcpUrl: string;
  issuer: string;
  companies: Record<CompanyKey, CompanyIdentity>;
};

export const DEPLOY_TARGETS: Record<DeployEnv, DeployTarget> = {
  staging: {
    env: "staging",
    d1DatabaseId: "6f066672-e4b9-43ad-8c6c-df2f013aecd7",
    mcpUrl: "https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp",
    issuer: "https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/api/auth",
    companies: {
      // The staging branch has clean seed rows under demo-stockroom. The
      // oracle's Company A reads those rows, and Company B is an empty company
      // used for the cross-tenant cases.
      A: {
        label: "Company A (seed data)",
        userId: "staging-oracle-admin",
        orgId: "demo-stockroom",
      },
      B: {
        label: "Company B (empty)",
        userId: "staging-oracle-empty",
        orgId: "stockroom-test-company-b",
      },
    },
  },
  production: {
    env: "production",
    d1DatabaseId: "806d64c2-a643-4fc0-afc8-4394fb88debf",
    mcpUrl: "https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp",
    issuer: "https://learn-mcp-step-18.mariyam-dev.workers.dev/api/auth",
    companies: {
      A: {
        label: "Company A (seed data)",
        userId: "aJWD9ImnLerfF2ZHnwpTgSEbwflg4CoQ",
        orgId: "5vf8zBuHvqgmZ0UW5sqKfbrJDmqmLGW9",
      },
      B: {
        label: "Company B (empty)",
        userId: "stockroom-test-user-b",
        orgId: "stockroom-test-company-b",
      },
    },
  },
};

/**
 * Read the selected environment's Better Auth secret through the single
 * allowed `.dev.vars` reader. CI can pass a mode-specific secret name so the
 * staging and production values never collide in one environment; locally the
 * value comes from `.dev.vars.<env>` (or the process environment). The secret
 * is returned to the caller and never printed.
 */
export async function readDeployedBetterAuthSecret(
  env: DeployEnv,
): Promise<string> {
  const envSpecificName =
    env === "staging"
      ? "STAGING_BETTER_AUTH_SECRET"
      : "PRODUCTION_BETTER_AUTH_SECRET";
  const secret =
    (await readLocalVar(envSpecificName, env)) ??
    (await readLocalVar("BETTER_AUTH_SECRET", env));
  if (!secret || secret.startsWith("replace-me")) {
    throw new Error(
      env === "staging"
        ? "Set STAGING_BETTER_AUTH_SECRET (CI) or BETTER_AUTH_SECRET in the process environment or .dev.vars.staging to the staging Worker's BETTER_AUTH_SECRET."
        : "Set PRODUCTION_BETTER_AUTH_SECRET (CI) or BETTER_AUTH_SECRET in the process environment or .dev.vars.production to the production Worker's BETTER_AUTH_SECRET.",
    );
  }
  return secret;
}

export function resolveDeployEnv(value: string | undefined): DeployEnv {
  if (value === "staging" || value === "production") return value;
  throw new Error(
    `Deployment environment must be staging or production (got "${value ?? ""}").`,
  );
}

/**
 * Choose the Cloudflare CLI authentication mode. Locally the scripts use the
 * named profile; in CI CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are set
 * and `cf` authenticates from them without a profile.
 */
export async function resolveCfProfile(
  explicitProfile: string | undefined,
  env: DeployEnv,
): Promise<string | undefined> {
  if (explicitProfile) return explicitProfile;
  const configured = await readLocalVar("CLOUDFLARE_PROFILE", env);
  if (configured) return configured;
  const apiToken = await readLocalVar("CLOUDFLARE_API_TOKEN", env);
  return apiToken ? undefined : "third-account";
}

export type D1QueryRow = Record<string, unknown>;
type D1QueryResponse = { results?: D1QueryRow[] };

const cfBin = () => resolve(process.cwd(), "node_modules/cf/bin/cf");

function cfD1BaseArgs(databaseId: string, profile: string | undefined): string[] {
  return [
    cfBin(),
    "d1",
    "query",
    databaseId,
    ...(profile ? ["--profile", profile] : []),
  ];
}

function parseD1Rows(output: string): D1QueryRow[] {
  const start = output.indexOf("[");
  if (start < 0) {
    throw new Error("cf d1 query returned no JSON rows.");
  }
  const parsed = JSON.parse(output.slice(start)) as D1QueryResponse[];
  return parsed[0]?.results ?? [];
}

export async function d1Query(
  databaseId: string,
  sql: string,
  profile: string | undefined,
): Promise<D1QueryRow[]> {
  const output = execFileSync(
    process.execPath,
    [...cfD1BaseArgs(databaseId, profile), "--sql", sql],
    { encoding: "utf8" },
  );
  return parseD1Rows(output);
}

export type D1BatchStatement = { sql: string; params: string[] };

export async function d1Batch(
  databaseId: string,
  statements: D1BatchStatement[],
  profile: string | undefined,
): Promise<void> {
  execFileSync(
    process.execPath,
    [
      ...cfD1BaseArgs(databaseId, profile),
      "--batch",
      JSON.stringify(statements),
    ],
    { encoding: "utf8" },
  );
}

/**
 * Add a user, company and membership to a deployed D1 database idempotently.
 * This is used only for test identities in staging and for verification test
 * users; it never creates an account or sets a password.
 */
export async function seedAuthIdentity(
  databaseId: string,
  identity: CompanyIdentity,
  role: string,
  profile: string | undefined,
): Promise<void> {
  const now = new Date().toISOString();
  const memberId = `member-${identity.userId}-${identity.orgId}`;
  await d1Batch(
    databaseId,
    [
      {
        sql: 'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)',
        params: [
          identity.userId,
          identity.label,
          `${identity.userId}@eval.stockroom.invalid`,
          now,
          now,
        ],
      },
      {
        sql: 'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
        params: [identity.orgId, identity.orgId, identity.orgId, now],
      },
      {
        sql: 'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?) ON CONFLICT("id") DO UPDATE SET "role" = excluded."role"',
        params: [memberId, identity.orgId, identity.userId, role, now],
      },
    ],
    profile,
  );
}

export type SigningKey = {
  id: string;
  alg: string;
  /** The encrypted JWK string stored in the jwks.privateKey column. */
  encryptedPrivateKey: string;
};

export async function loadDeployedSigningKey(
  databaseId: string,
  profile: string | undefined,
): Promise<SigningKey | undefined> {
  const rows = await d1Query(
    databaseId,
    "SELECT id, privateKey, alg FROM jwks ORDER BY createdAt DESC LIMIT 1",
    profile,
  );
  const row = rows[0] as
    | { id?: string; privateKey?: string; alg?: string }
    | undefined;
  if (!row?.id || !row.privateKey || !row.alg) return undefined;
  return {
    id: row.id,
    alg: row.alg,
    // privateKey is stored as JSON of the encrypted JWK string.
    encryptedPrivateKey: JSON.parse(row.privateKey) as string,
  };
}

/**
 * Return the deployed Worker's latest signing key. Better Auth creates a key
 * lazily when its public JWKS endpoint is requested, so call that endpoint
 * once if the database has no key yet (a fresh staging or production D1).
 */
export async function ensureDeployedSigningKey(
  target: DeployTarget,
  profile: string | undefined,
): Promise<SigningKey> {
  const existing = await loadDeployedSigningKey(target.d1DatabaseId, profile);
  if (existing) return existing;

  const response = await fetch(`${target.issuer}/jwks`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(
      `Could not ask the ${target.env} Worker for its JWKS (HTTP ${response.status}). Check that the Worker is deployed and reachable.`,
    );
  }
  const created = await loadDeployedSigningKey(target.d1DatabaseId, profile);
  if (!created) {
    throw new Error(
      `The ${target.env} D1 database still has no JWT signing key after requesting ${target.issuer}/jwks.`,
    );
  }
  return created;
}

export async function decryptSigningKey(
  signingKey: SigningKey,
  betterAuthSecret: string,
): Promise<JWK> {
  const decrypted = await symmetricDecrypt({
    key: betterAuthSecret,
    data: signingKey.encryptedPrivateKey,
  });
  return JSON.parse(decrypted) as JWK;
}

export async function mintAccessToken(options: {
  target: DeployTarget;
  signingKey: SigningKey;
  betterAuthSecret: string;
  identity: Pick<CompanyIdentity, "userId" | "orgId">;
  azp: string;
  scope: string;
  expiresIn?: string;
}): Promise<string> {
  const privateJwk = await decryptSigningKey(
    options.signingKey,
    options.betterAuthSecret,
  );
  const importedKey = await importJWK(privateJwk, options.signingKey.alg);
  return new SignJWT({
    sub: options.identity.userId,
    org_id: options.identity.orgId,
    azp: options.azp,
    scope: options.scope,
  })
    .setProtectedHeader({
      alg: options.signingKey.alg,
      kid: options.signingKey.id,
    })
    .setIssuer(options.target.issuer)
    .setAudience(options.target.mcpUrl)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "15m")
    .sign(importedKey);
}
