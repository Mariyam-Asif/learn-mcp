import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const businessRelation = /\b(?:public|staging)\.(?:customers|categories|products|orders|order_items|imports|import_rows|tenants|company_settings|reports|report_part_totals|event_outbox|sales_threshold_crossings|flat_sales|sales_1nf|sales_2nf_orders|sales_2nf_order_items)\b/i;

/** Return false when business SQL does not bind or filter the tenant column. */
export function hasExplicitTenantScope(sql: string): boolean {
  if (!businessRelation.test(sql)) return true;
  if (/^\s*(?:WITH|SELECT)\b/i.test(sql)) {
    return /\bWHERE\b[\s\S]*\b(?:[a-z_][\w]*\.)?org_id\s*=\s*\$1\b/i.test(sql);
  }
  if (/^\s*INSERT\b/i.test(sql)) {
    const columns = sql.match(/\bINSERT\s+INTO\s+[\w.]+\s*\(([^)]+)\)/i)?.[1] ?? "";
    return /(?:^|,)\s*org_id\s*(?:,|$)/i.test(columns) &&
      (/\bVALUES\s*\(\s*\$1\b/i.test(sql) || /\bSELECT\s+\$1\b/i.test(sql));
  }
  if (/^\s*(?:UPDATE|DELETE)\b/i.test(sql)) {
    return /\bWHERE\b[\s\S]*\b(?:[a-z_][\w]*\.)?org_id\s*=\s*\$1\b/i.test(sql);
  }
  return false;
}

export async function findUnscopedBusinessQueries(sourceDirectory: string): Promise<string[]> {
  const files = (await readdir(sourceDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"));
  const failures: string[] = [];
  for (const file of files) {
    const path = resolve(sourceDirectory, file.name);
    const source = await readFile(path, "utf8");
    let index = 0;
    for (const match of source.matchAll(/`([\s\S]*?)`/g)) {
      index += 1;
      const sql = match[1] ?? "";
      if (/^\s*(?:WITH|SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql) &&
          businessRelation.test(sql) && !hasExplicitTenantScope(sql)) {
        failures.push(`${file.name} template ${index}`);
      }
    }
  }
  return failures;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === resolve("scripts/tenant-query-check.ts")) {
  const failures = await findUnscopedBusinessQueries(resolve("src"));
  if (failures.length) {
    throw new Error(`Business SQL is missing an explicit org_id scope: ${failures.join(", ")}`);
  }
  console.log("All Worker business SQL includes an explicit org_id scope.");
}
