import { withPostgresClient } from "../src/database";
import { readDatabaseUrl } from "./migrate";

const connectionString = await readDatabaseUrl();

const report = await withPostgresClient(connectionString, async (client) => {
  const dataset = await client.query<{
    row_count: string;
    first_day: string;
    last_day: string;
    multi_product_rows: string;
  }>(
    `SELECT count(*)::text AS row_count,
            min(order_date)::text AS first_day,
            max(order_date)::text AS last_day,
            count(*) FILTER (WHERE product_name LIKE '%;%')::text AS multi_product_rows
     FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom'`,
  );

  await client.query("BEGIN");
  const updateTarget = await client.query<{ source_row_id: string; customer_name: string; customer_email: string }>(
    `SELECT source_row_id::text, customer_name, customer_email
     FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND customer_email = 'amina@cedar-grocery.example'
     ORDER BY source_row_id LIMIT 1`,
  );
  const target = updateTarget.rows[0];
  if (!target) throw new Error("The demonstration customer was not found.");
  await client.query(
    "UPDATE staging.flat_sales SET customer_city = 'Temporary City Change' WHERE source_row_id = $1",
    [target.source_row_id],
  );
  const updateResult = await client.query<{ customer_city: string; rows: string }>(
    `SELECT customer_city, count(*)::text AS rows
     FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND customer_email = $1
     GROUP BY customer_city ORDER BY customer_city`,
    [target.customer_email],
  );
  await client.query("ROLLBACK");

  await client.query("BEGIN");
  await client.query("SAVEPOINT before_incomplete_customer");
  let insertErrorCode: string | null = null;
  try {
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, customer_name, customer_email, customer_city)
       VALUES ('demo-stockroom', 'New Customer', 'new@example.test', 'Quetta')`,
    );
  } catch (error) {
    insertErrorCode = typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : "unknown";
    await client.query("ROLLBACK TO SAVEPOINT before_incomplete_customer");
  }
  await client.query("ROLLBACK");

  await client.query("BEGIN");
  const deleted = await client.query<{ customer_name: string }>(
    `DELETE FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND customer_email = 'owner@harborviewdeli.example'
     RETURNING customer_name`,
  );
  const afterDelete = await client.query<{ remaining_rows: string }>(
    `SELECT count(*)::text AS remaining_rows FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND customer_email = 'owner@harborviewdeli.example'`,
  );
  await client.query("ROLLBACK");

  const restoredBuyer = await client.query<{ remaining_rows: string }>(
    `SELECT count(*)::text AS remaining_rows FROM staging.flat_sales
     WHERE org_id = 'demo-stockroom' AND customer_email = 'owner@harborviewdeli.example'`,
  );

  return {
    dataset: dataset.rows[0],
    updateAnomaly: { customer: target.customer_name, citiesAfterChangingOneRow: updateResult.rows },
    insertAnomaly: { notNullViolationSqlState: insertErrorCode },
    deleteAnomaly: {
      deletedRows: deleted.rowCount,
      customerRowsRemainingInsideTransaction: afterDelete.rows[0]?.remaining_rows,
      customerRowsRestoredAfterRollback: restoredBuyer.rows[0]?.remaining_rows,
    },
  };
});

console.log(JSON.stringify(report, null, 2));
