import { readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createPostgresClient, withPostgresClient } from "../src/database";

const migrationNamePattern = /^\d{3,}_[a-z0-9_-]+\.sql$/;

export async function applyMigrations(
  connectionString: string,
  migrationsDirectory = resolve(process.cwd(), "db/migrations"),
  migrationOrgId = process.env.MIGRATION_ORG_ID ?? "",
): Promise<string[]> {
  const client = createPostgresClient(connectionString);
  const appliedNow: string[] = [];

  try {
    await client.connect();
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    let entries: string[];
    try {
      entries = await readdir(migrationsDirectory);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return appliedNow;
      }
      throw error;
    }

    const migrations = entries.filter((entry) => entry.endsWith(".sql")).sort();
    for (const name of migrations) {
      if (!migrationNamePattern.test(name)) {
        throw new Error(`Migration filename must use NN_name.sql: ${name}`);
      }

      const alreadyApplied = await client.query<{ version: string }>(
        "SELECT version FROM public.schema_migrations WHERE version = $1",
        [name],
      );
      if (alreadyApplied.rowCount) continue;

      const sql = (await readFile(resolve(migrationsDirectory, name), "utf8")).trim();
      if (!sql) throw new Error(`Migration is empty: ${name}`);

      await client.query("BEGIN");
      try {
        // The transaction-local tenant is supplied by the operator, never
        // inferred from a migration argument or persisted on a pooled session.
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [migrationOrgId]);
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version) VALUES ($1)",
          [name],
        );
        await client.query("COMMIT");
        appliedNow.push(name);
        console.log(`Applied ${name}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new Error(`Migration failed (${name}); it was rolled back.`, {
          cause: error,
        });
      }
    }

    return appliedNow;
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error("Could not close migration client cleanly", {
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }
}

/** The migrations already recorded in a database's ledger, oldest first. */
export async function listAppliedMigrations(
  connectionString: string,
): Promise<string[]> {
  return withPostgresClient(connectionString, async (client) => {
    const { rows } = await client.query<{ version: string }>(
      "SELECT version FROM public.schema_migrations ORDER BY version",
    );
    return rows.map((row) => row.version);
  });
}

const deployEnvironments = new Set(["development", "staging", "production"]);

async function readVarsFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Read one value from the process environment, then from the git-ignored
 * `.dev.vars.<mode>` file for the selected environment, falling back to the
 * single `.dev.vars` file for compatibility. `DEPLOY_ENV` selects the
 * environment and defaults to development, the same way `cf dev` does. Keeping
 * one reader means a new database needs one variable, not another copy of
 * this parsing, and no production value can leak into a staging run by
 * accident when a mode file exists.
 */
export async function readLocalVar(
  name: string,
  deployEnvOverride?: string,
): Promise<string | undefined> {
  const envValue = process.env[name]?.trim();
  if (envValue) return envValue;

  const deployEnv =
    deployEnvOverride?.trim() || process.env.DEPLOY_ENV?.trim() || "development";
  if (!deployEnvironments.has(deployEnv)) {
    throw new Error(
      `DEPLOY_ENV must be development, staging or production (got "${deployEnv}").`,
    );
  }

  const base = process.cwd();
  const localVars =
    (await readVarsFile(resolve(base, `.dev.vars.${deployEnv}`))) ??
    (await readVarsFile(resolve(base, ".dev.vars"))) ??
    "";
  const line = localVars.split(/\r?\n/).find((item) => item.startsWith(`${name}=`));
  const value = line?.slice(name.length + 1).trim().replace(/^['"]|['"]$/g, "");
  return value || undefined;
}

/**
 * Update one value in the git-ignored `.dev.vars.<mode>` file for the selected
 * environment, or append it when absent. Used only by operator scripts that
 * hand a short-lived token to local scripts; the value is never printed.
 * Writing here, rather than in each script, keeps file access in one module.
 */
export async function writeLocalVar(
  name: string,
  value: string,
  deployEnv: string,
): Promise<void> {
  if (!deployEnvironments.has(deployEnv)) {
    throw new Error(
      `DEPLOY_ENV must be development, staging or production (got "${deployEnv}").`,
    );
  }
  const path = resolve(process.cwd(), `.dev.vars.${deployEnv}`);
  const existing = (await readVarsFile(path)) ?? "";
  const lines = existing.split(/\r?\n/);
  let replaced = false;
  const updated = lines.map((line) => {
    if (line.startsWith(`${name}=`)) {
      replaced = true;
      return `${name}=${value}`;
    }
    return line;
  });
  if (!replaced) updated.push(`${name}=${value}`);
  const text = `${updated.join("\n").replace(/\n+$/, "")}\n`;
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
}

export async function readDatabaseUrl(): Promise<string> {
  const value = await readLocalVar("DATABASE_URL");
  if (!value) {
    throw new Error(
      "Set DATABASE_URL in .dev.vars.<mode> (or .dev.vars) or the process environment before running migrations.",
    );
  }
  return value;
}

/** The owner connection string for the enterprise database, for migrations only. */
export async function readEnterpriseDatabaseUrl(): Promise<string> {
  const value = await readLocalVar("ENTERPRISE_DATABASE_URL");
  if (!value) {
    throw new Error(
      "Set ENTERPRISE_DATABASE_URL (owner, enterprise database) in .dev.vars.<mode> (or .dev.vars) or the process environment before running all migrations.",
    );
  }
  return value;
}

export async function readMigrationOrgId(): Promise<string> {
  const value = await readLocalVar("MIGRATION_ORG_ID");
  if (!value) {
    throw new Error(
      "Set MIGRATION_ORG_ID to the company being migrated in .dev.vars.<mode> (or .dev.vars) or the process environment.",
    );
  }
  return value;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const connectionString = await readDatabaseUrl();
  const migrationOrgId = await readMigrationOrgId();
  const applied = await applyMigrations(connectionString, undefined, migrationOrgId);
  console.log(
    applied.length === 0
      ? "No pending migrations."
      : `Applied ${applied.length} migration(s).`,
  );
}

