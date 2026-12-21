/// <reference types="vite/client" />

import { env, exports } from "cloudflare:workers";
import { createAuth } from "../src/auth";

/** The protected-resource URL the test Worker is called at. */
export const TEST_RESOURCE = "https://learn-mcp-step-16.test/mcp";
/** The issuer (Better Auth base URL) the test tokens are minted for. */
export const TEST_ISSUER = "https://learn-mcp-step-16.test/api/auth";
export const TEST_ORIGIN = "https://learn-mcp-step-16.test";

export const TEST_USER_ID = "test-user-admin";
export const TEST_MEMBER_USER_ID = "test-user-member";
export const TEST_ORG_ID = "test-org-admin";

// Vite loads the generated Better Auth SQL into the test Worker as text. The
// glob keeps the fixture in step with the committed migrations.
const schemaFiles = import.meta.glob("../better-auth_migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

let schemaReady: Promise<void> | undefined;

/**
 * Create Better Auth's tables in the test database. The Worker's real database
 * is migrated with `cf d1 execute`; tests run against a fresh local D1,
 * so they apply the same committed SQL once.
 */
export function ensureAuthSchema(): Promise<void> {
  schemaReady ??= (async () => {
    const memberTable = await env.learn_mcp_step_16_auth
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member'",
      )
      .first();
    if (memberTable) return;

    for (const sql of Object.values(schemaFiles)) {
      await env.learn_mcp_step_16_auth.exec(sql);
    }
  })();

  return schemaReady;
}

/** Seed a user, a company, and one membership in it. */
export async function seedMember(params: {
  userId: string;
  orgId: string;
  role: string;
}): Promise<void> {
  await ensureAuthSchema();
  const now = new Date().toISOString();
  const { userId, orgId, role } = params;

  await env.learn_mcp_step_16_auth.batch([
    env.learn_mcp_step_16_auth
      .prepare(
        'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)',
      )
      .bind(userId, userId, `${userId}@example.com`, now, now),
    env.learn_mcp_step_16_auth
      .prepare(
        'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      )
      .bind(orgId, orgId, orgId, now),
    env.learn_mcp_step_16_auth
      .prepare(
        'INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      )
      .bind(`member-${userId}-${orgId}`, orgId, userId, role, now),
  ]);
}

/** Seed the admin user, a member in the same company, and their memberships. */
export async function seedTestIdentity(): Promise<void> {
  await seedMember({
    userId: TEST_USER_ID,
    orgId: TEST_ORG_ID,
    role: "admin",
  });
  await seedMember({
    userId: TEST_MEMBER_USER_ID,
    orgId: TEST_ORG_ID,
    role: "member",
  });
}

/** Call an authenticated Better Auth endpoint through the test Worker. */
export async function authRequest(
  path: string,
  body: Record<string, unknown>,
  cookie?: string,
): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${TEST_ISSUER}${path}`, {
      method: "POST",
      headers: {
        origin: TEST_ORIGIN,
        "content-type": "application/json",
        accept: "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

/** Create an account and return its Better Auth session cookie. */
export async function signUpTestAccount(params: {
  email: string;
  name?: string;
}): Promise<{ response: Response; cookie: string }> {
  const response = await authRequest("/sign-up/email", {
    name: params.name ?? params.email,
    email: params.email,
    password: "test-password-9x!",
  });
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error(
      `Sign-up did not set a session cookie (${response.status}): ${await response.text()}`,
    );
  }
  return { response, cookie: setCookie.split(";")[0] };
}

/**
 * Mint an access token with the same signing key the OAuth token endpoint uses.
 * Tests bypass the browser sign-in flow but still exercise the real signature,
 * issuer and audience checks in requireMcpAuth.
 */
export async function mintAccessToken(claims: {
  sub?: string;
  org_id?: string;
  audience?: string;
  issuer?: string;
  scope?: string;
  expiresAt?: number;
}): Promise<string> {
  await ensureAuthSchema();
  const auth = createAuth(env, TEST_RESOURCE, TEST_ISSUER);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: claims.sub ?? TEST_USER_ID,
        ...(claims.org_id === undefined ? {} : { org_id: claims.org_id }),
        // The MCP resource server requires the authorized-party claim.
        azp: "test-client",
        iss: claims.issuer ?? TEST_ISSUER,
        aud: claims.audience ?? TEST_RESOURCE,
        scope: claims.scope ?? "openid profile email offline_access stockroom:read stockroom:write stockroom:admin",
        ...(claims.expiresAt === undefined ? {} : { exp: claims.expiresAt }),
      },
    },
  });
  return token;
}

let adminToken: Promise<string> | undefined;

/** One cached admin token for the MCP tool tests. */
export function testAdminToken(): Promise<string> {
  adminToken ??= mintAccessToken({
    sub: TEST_USER_ID,
    org_id: TEST_ORG_ID,
  });
  return adminToken;
}

let memberToken: Promise<string> | undefined;

/** One cached member token in the same company as the admin. */
export function testMemberToken(): Promise<string> {
  memberToken ??= mintAccessToken({
    sub: TEST_MEMBER_USER_ID,
    org_id: TEST_ORG_ID,
  });
  return memberToken;
}
