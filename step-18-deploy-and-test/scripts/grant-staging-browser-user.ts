import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEPLOY_TARGETS,
  d1Batch,
  d1Query,
  resolveCfProfile,
} from "./deploy-targets";

/**
 * Give an existing staging sign-up account the admin role in the staging seed
 * company (`demo-stockroom`) so the learner can sign in to claude.ai with
 * their own test email and password and run the staging browser/manual
 * checks against seed data.
 *
 * The learner creates the account themselves on the staging `/sign-in` page;
 * this helper only reads the user id by email and upserts the membership row.
 * It never reads or sets a password, and it refuses to touch production or any
 * company other than the staging test company.
 */

const STAGING_ORG_ID = DEPLOY_TARGETS.staging.companies.A.orgId;

function parseArgs(args: string[]): { email?: string; profile?: string; help: boolean } {
  const options: { email?: string; profile?: string; help: boolean } = { help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--email") {
      options.email = args[index + 1];
      index += 1;
    } else if (arg === "--profile") {
      options.profile = args[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown option "${arg}". Use --help.`);
    }
  }
  return options;
}

const USAGE = `Usage: npm run staging:grant -- --email <staging-test-email> [--profile <name>]

Adds an existing staging sign-up account as admin of the staging seed company
(demo-stockroom) so you can run browser and manual checks against seed data.
Create the account yourself at the staging /sign-in page first. This helper
never reads or sets a password and only targets staging.
`;

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const email = options.email?.trim();
  if (!email || !/^[^\s'"@]+@[^\s'"@]+$/.test(email)) {
    throw new Error("Pass --email with a simple staging test email address (no quotes).");
  }
  const target = DEPLOY_TARGETS.staging;
  const profile = await resolveCfProfile(options.profile, "staging");
  const escapedEmail = email.replace(/'/g, "''");
  const users = await d1Query(
    target.d1DatabaseId,
    `SELECT id, email FROM "user" WHERE lower(email) = lower('${escapedEmail}') LIMIT 1`,
    profile,
  );
  const user = users[0] as { id?: string; email?: string } | undefined;
  if (!user?.id) {
    throw new Error(
      `No staging account exists for ${email}. Create it first at https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/sign-in (Create account), then rerun this command.`,
    );
  }
  const orgs = await d1Query(
    target.d1DatabaseId,
    `SELECT id FROM "organization" WHERE id = '${STAGING_ORG_ID}' LIMIT 1`,
    profile,
  );
  if (orgs.length === 0) {
    throw new Error(
      `Staging company ${STAGING_ORG_ID} does not exist yet. Run npm run eval:token -- --write-local first to seed the staging test identities.`,
    );
  }
  const now = new Date().toISOString();
  const memberId = `member-${user.id}-${STAGING_ORG_ID}`;
  await d1Batch(
    target.d1DatabaseId,
    [
      {
        sql: 'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?) ON CONFLICT("id") DO UPDATE SET "role" = excluded."role"',
        params: [memberId, STAGING_ORG_ID, user.id, "admin", now],
      },
    ],
    profile,
  );
  console.log(
    `Added ${email} as admin of ${STAGING_ORG_ID} in staging (user id ${user.id}). Sign in at the staging connector and choose ${STAGING_ORG_ID}.`,
  );
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
