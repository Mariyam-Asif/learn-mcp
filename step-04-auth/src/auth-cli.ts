import { createAuth } from "./auth";

/**
 * Config entry point for the Better Auth CLI only. The Worker never imports
 * this file; it builds its instance per request in src/auth.ts.
 *
 * Generate the D1 schema with:
 *   npx auth generate --config src/auth-cli.ts -y
 *
 * The CLI diffs the schema against the live database, so it needs a database
 * object. This stand-in answers every query with "empty result", which the CLI
 * reads as "nothing exists yet", so it writes the full CREATE TABLE script. It
 * never touches Cloudflare or local D1 storage; apply the generated SQL with
 * `wrangler d1 execute` (see the step README).
 */
const emptyResult = async () => ({ results: [], success: true, meta: {} });

const stubStatement = {
  bind: () => stubStatement,
  all: emptyResult,
  first: async () => null,
  run: emptyResult,
  raw: async () => [],
};

const stubD1 = {
  prepare: () => stubStatement,
  batch: async (statements: Array<{ all: typeof emptyResult }>) =>
    Promise.all(statements.map((statement) => statement.all())),
  exec: async () => ({ count: 0, duration: 0 }),
} as unknown as D1Database;

export const auth = createAuth(
  {
    BETTER_AUTH_SECRET: "cli-only-secret-used-to-read-the-plugin-schema",
    learn_mcp_step_04_auth: stubD1,
  } as unknown as Env,
  "https://example.invalid/mcp",
  "https://example.invalid/api/auth",
);
