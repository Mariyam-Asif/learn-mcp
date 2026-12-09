import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  applyMigrations,
  listAppliedMigrations,
  readDatabaseUrl,
  readEnterpriseDatabaseUrl,
  readMigrationOrgId,
} from "./migrate";

/**
 * Run the committed migrations against every tenant database: the shared one and
 * each dedicated one. The same numbered files must be applied everywhere,
 * because the same tool code reads both.
 */

export type TenantDatabase = {
  name: string;
  connectionString: string;
};

export type MigrationLedger = {
  name: string;
  versions: string[];
};

/**
 * Fail when two tenant databases are not at the same migration. A dedicated
 * database that is behind would be read with a schema it does not have; one that
 * is ahead would be read with a schema the shared code does not expect.
 */
export function assertSameMigrations(
  ledgers: readonly MigrationLedger[],
): void {
  if (ledgers.length < 2) return;
  const [reference, ...others] = ledgers;
  for (const ledger of others) {
    const missing = reference.versions.filter(
      (version) => !ledger.versions.includes(version),
    );
    const extra = ledger.versions.filter(
      (version) => !reference.versions.includes(version),
    );
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `Tenant database "${ledger.name}" is not at the same migration as "${reference.name}".` +
          (missing.length > 0 ? ` Missing: ${missing.join(", ")}.` : "") +
          (extra.length > 0 ? ` Extra: ${extra.join(", ")}.` : ""),
      );
    }
  }
}

/**
 * Apply pending migrations to every tenant database, then compare their
 * ledgers. Returns what each database applied in this run.
 */
export async function migrateAll(
  databases: readonly TenantDatabase[],
  migrationOrgId: string,
): Promise<Map<string, string[]>> {
  const applied = new Map<string, string[]>();

  for (const database of databases) {
    const appliedNow = await applyMigrations(
      database.connectionString,
      undefined,
      migrationOrgId,
    );
    applied.set(database.name, appliedNow);
    console.log(
      `${database.name}: ${
        appliedNow.length === 0
          ? "no pending migrations"
          : `applied ${appliedNow.join(", ")}`
      }`,
    );
  }

  const ledgers: MigrationLedger[] = [];
  for (const database of databases) {
    ledgers.push({
      name: database.name,
      versions: await listAppliedMigrations(database.connectionString),
    });
  }
  assertSameMigrations(ledgers);

  return applied;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const databases: TenantDatabase[] = [
    { name: "shared", connectionString: await readDatabaseUrl() },
    {
      name: "enterprise",
      connectionString: await readEnterpriseDatabaseUrl(),
    },
  ];

  await migrateAll(databases, await readMigrationOrgId());
  console.log("Every tenant database is at the same migration.");
}
