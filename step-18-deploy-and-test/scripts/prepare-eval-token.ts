import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEPLOY_TARGETS,
  ensureDeployedSigningKey,
  mintAccessToken,
  readDeployedBetterAuthSecret,
  resolveCfProfile,
  resolveDeployEnv,
  seedAuthIdentity,
  type DeployEnv,
} from "./deploy-targets";
import { writeLocalVar } from "./migrate";

/**
 * Prepare the short-lived, read-only token that `npm run evals` uses against
 * staging. The staged Worker trusts tokens signed by the key in its own D1
 * database and resolved against a membership row, so a fresh staging database
 * needs both before CI can call tools/list:
 *
 * 1. Seed the two staging test identities in D1 (idempotent inserts only).
 * 2. Make sure the staging Worker has a JWT signing key, requesting its public
 *    JWKS endpoint if the jwks table is still empty.
 * 3. Mint a 30-minute token for Company A with `stockroom:read` only.
 * 4. Hand the token to the next CI step through $GITHUB_ENV, or update the
 *    git-ignored `.dev.vars.staging` for a local run. The token value is never
 *    printed or written to a tracked file.
 *
 * This helper is for staging only. Production release checks mint their own
 * tokens in `verify-oracle.ts` from existing identities.
 */

type CliOptions = {
  env: DeployEnv;
  profile?: string;
  githubEnv?: string;
  writeLocal: boolean;
  help: boolean;
};

const USAGE = `Usage: npm run eval:token -- [options]

Creates the staging test identities if needed and mints a short-lived,
read-only staging token for the eval script. Requires Cloudflare CLI access to
staging D1 and the staging Worker's BETTER_AUTH_SECRET (STAGING_BETTER_AUTH_SECRET
in CI, or BETTER_AUTH_SECRET in .dev.vars.staging locally).

Options:
  --env staging          Must be staging (the default and only target)
  --profile <name>       Cloudflare CLI profile (default third-account locally;
                         omit when CLOUDFLARE_API_TOKEN is set)
  --github-env <path>    Append EVAL_MCP_URL and EVAL_MCP_TOKEN to this file
                         (CI passes "$GITHUB_ENV")
  --write-local          Update EVAL_MCP_URL and EVAL_MCP_TOKEN in
                         .dev.vars.staging for a local eval run
  --help, -h             Show this help

Pass at least one of --github-env or --write-local. The token is never printed.
`;

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    env: "staging",
    profile: undefined,
    githubEnv: undefined,
    writeLocal: false,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--env") {
      const value = args[index + 1];
      if (!value) throw new Error("--env needs a value.");
      options.env = resolveDeployEnv(value);
      index += 1;
    } else if (arg === "--profile") {
      const value = args[index + 1];
      if (!value) throw new Error("--profile needs a value.");
      options.profile = value;
      index += 1;
    } else if (arg === "--github-env") {
      const value = args[index + 1];
      if (!value) throw new Error("--github-env needs a path.");
      options.githubEnv = value;
      index += 1;
    } else if (arg === "--write-local") {
      options.writeLocal = true;
    } else {
      throw new Error(`Unknown option "${arg}". Use --help.`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.env !== "staging") {
    throw new Error("The eval token helper targets staging only; refuse to seed production identities.");
  }
  if (!options.githubEnv && !options.writeLocal) {
    throw new Error("Pass --github-env <path> (CI) or --write-local so the minted token has somewhere to go.");
  }

  const target = DEPLOY_TARGETS.staging;
  const profile = await resolveCfProfile(options.profile, options.env);
  const secret = await readDeployedBetterAuthSecret("staging");

  for (const key of ["A", "B"] as const) {
    const identity = target.companies[key];
    await seedAuthIdentity(
      target.d1DatabaseId,
      identity,
      key === "A" ? "admin" : "member",
      profile,
    );
  }

  const signingKey = await ensureDeployedSigningKey(target, profile);
  const token = await mintAccessToken({
    target,
    signingKey,
    betterAuthSecret: secret,
    identity: target.companies.A,
    azp: "learn-mcp-step-18-evals",
    scope: "openid profile email offline_access stockroom:read",
    expiresIn: "30m",
  });

  if (options.githubEnv) {
    const path = resolve(process.cwd(), options.githubEnv);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(
      path,
      `EVAL_MCP_URL=${target.mcpUrl}\nEVAL_MCP_TOKEN=${token}\n`,
      "utf8",
    );
    console.log("Wrote EVAL_MCP_URL and EVAL_MCP_TOKEN to GITHUB_ENV (token value not shown).");
  }
  if (options.writeLocal) {
    await writeLocalVar("EVAL_MCP_URL", target.mcpUrl, "staging");
    await writeLocalVar("EVAL_MCP_TOKEN", token, "staging");
    console.log("Updated EVAL_MCP_URL and EVAL_MCP_TOKEN in .dev.vars.staging (token value not shown).");
  }
  console.log(
    `Seeded staging test identities for ${target.companies.A.orgId} (admin) and ${target.companies.B.orgId} (member), ensured signing key ${signingKey.id}, and minted a 30-minute read-only token for ${target.companies.A.orgId}.`,
  );
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
