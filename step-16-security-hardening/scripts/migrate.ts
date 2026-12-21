import { readdir, readFile } from "node:fs/promises";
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

/**
 * Read one value from the process environment, then from the git-ignored
 * `.dev.vars` file. Keeping one reader means a new database needs one variable,
 * not another copy of this parsing.
 */
export async function readLocalVar(name: string): Promise<string | undefined> {
  const envValue = process.env[name]?.trim();
  if (envValue) return envValue;

  const localVars = await readFile(resolve(process.cwd(), ".dev.vars"), "utf8").catch(
    () => "",
  );
  const line = localVars.split(/\r?\n/).find((item) => item.startsWith(`${name}=`));
  const value = line?.slice(name.length + 1).trim().replace(/^['"]|['"]$/g, "");
  return value || undefined;
}

export async function readDatabaseUrl(): Promise<string> {
  const value = await readLocalVar("DATABASE_URL");
  if (!value) {
    throw new Error(
      "Set DATABASE_URL in .dev.vars or the process environment before running migrations.",
    );
  }
  return value;
}

/** The owner connection string for the enterprise database, for migrations only. */
export async function readEnterpriseDatabaseUrl(): Promise<string> {
  const value = await readLocalVar("ENTERPRISE_DATABASE_URL");
  if (!value) {
    throw new Error(
      "Set ENTERPRISE_DATABASE_URL (owner, enterprise database) in .dev.vars or the process environment before running all migrations.",
    );
  }
  return value;
}

export async function readMigrationOrgId(): Promise<string> {
  const value = await readLocalVar("MIGRATION_ORG_ID");
  if (!value) {
    throw new Error(
      "Set MIGRATION_ORG_ID to the company being migrated in .dev.vars or the process environment.",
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

