import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../../scripts/migrate";
import { withPostgresClient } from "../../src/database";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareBusinessQuestion,
  describeSalesSchema,
} from "../../src/sales-queries";

const execFileAsync = promisify(execFile);
let containerName: string;
let containerId: string | undefined;
let databaseUrl: string;

beforeAll(async () => {
  containerName = `step05-postgres-test-${randomUUID().slice(0, 8)}`;
  try {
    const started = await execFileAsync(
      "docker",
      [
        "run",
        "--rm",
        "--detach",
        "--name",
        containerName,
        "--env",
        "POSTGRES_PASSWORD=step05-test-only",
        "--env",
        "POSTGRES_DB=step05_test",
        "--publish",
        "127.0.0.1::5432",
        "postgres:17-alpine",
      ],
      { timeout: 120_000 },
    );
    containerId = started.stdout.trim();
    const portResult = await execFileAsync("docker", ["port", containerId, "5432/tcp"]);
    const port = portResult.stdout.trim().split(":").at(-1);
    if (!port || !/^\d+$/.test(port)) throw new Error("Docker did not publish a PostgreSQL port.");
    databaseUrl = `postgresql://postgres:step05-test-only@127.0.0.1:${port}/step05_test`;

    let ready = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        await execFileAsync("docker", [
          "exec",
          containerId,
          "psql",
          "-U",
          "postgres",
          "-d",
          "step05_test",
          "-c",
          "SELECT 1",
        ]);
        ready = true;
        break;
      } catch {
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      }
    }
    if (!ready) throw new Error("The PostgreSQL test container did not become ready.");
  } catch {
    throw new Error(
      "Could not start the test-owned PostgreSQL container. Start Docker Desktop and retry npm run test:db.",
    );
  }
}, 120_000);

afterAll(async () => {
  if (containerId) {
    await execFileAsync("docker", ["stop", containerId], { timeout: 30_000 }).catch(
      () => undefined,
    );
  } else if (containerName) {
    await execFileAsync("docker", ["stop", containerName], { timeout: 30_000 }).catch(
      () => undefined,
    );
  }
}, 30_000);

async function newMigrationDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "step05-migrations-"));
  await mkdir(directory, { recursive: true });
  return directory;
}

describe("the real PostgreSQL migration runner", () => {
  it("sorts numbered migrations, records them, and skips them on a rerun", async () => {
    const directory = await newMigrationDirectory();
    try {
      // Write out of order to prove the runner sorts by the numbered filename.
      await writeFile(
        join(directory, "002_create_orders.sql"),
        `CREATE TABLE fixture_orders (
          order_id integer PRIMARY KEY,
          customer_id integer NOT NULL REFERENCES fixture_customers(customer_id)
        );
        INSERT INTO fixture_orders (order_id, customer_id) VALUES (101, 7);`,
      );
      await writeFile(
        join(directory, "001_create_customers.sql"),
        `CREATE TABLE fixture_customers (
          customer_id integer PRIMARY KEY,
          name text NOT NULL
        );
        INSERT INTO fixture_customers (customer_id, name) VALUES (7, 'Stockroom Market');`,
      );

      await expect(applyMigrations(databaseUrl, directory)).resolves.toEqual([
        "001_create_customers.sql",
        "002_create_orders.sql",
      ]);

      const rows = await withPostgresClient(databaseUrl, async (client) => {
        const result = await client.query(
          `SELECT fixture_orders.order_id, fixture_customers.name
           FROM fixture_orders JOIN fixture_customers USING (customer_id)`,
        );
        await expect(
          client.query("INSERT INTO fixture_orders (order_id, customer_id) VALUES (102, 999)"),
        ).rejects.toThrow();
        await expect(
          client.query("INSERT INTO fixture_customers (customer_id, name) VALUES (7, 'Duplicate')"),
        ).rejects.toThrow();
        return result.rows;
      });
      expect(rows).toEqual([{ order_id: 101, name: "Stockroom Market" }]);

      await expect(applyMigrations(databaseUrl, directory)).resolves.toEqual([]);
      await expect(
        withPostgresClient(databaseUrl, (client) =>
          client.query<{ count: string }>("SELECT count(*)::text AS count FROM fixture_orders")
            .then((result) => result.rows[0]?.count),
        ),
      ).resolves.toBe("1");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rolls a failed migration back and does not record it", async () => {
    const directory = await newMigrationDirectory();
    try {
      await writeFile(
        join(directory, "001_fails_atomically.sql"),
        "CREATE TABLE must_rollback (id integer PRIMARY KEY); SELECT 1 / 0;",
      );

      await expect(applyMigrations(databaseUrl, directory)).rejects.toThrow(
        "Migration failed (001_fails_atomically.sql); it was rolled back.",
      );

      const state = await withPostgresClient(databaseUrl, async (client) => {
        const table = await client.query(
          "SELECT to_regclass('public.must_rollback') AS name",
        );
        const migrations = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM public.schema_migrations
           WHERE version = '001_fails_atomically.sql'`,
        );
        return { table: table.rows[0]?.name, recorded: migrations.rows[0]?.count };
      });
      expect(state).toEqual({ table: null, recorded: "0" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("the committed sales schema migration", () => {
  it("creates the related tables and rejects cross-company references", async () => {
    const applied = await applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"));
    expect(applied).toEqual([
      "001_sales_schema.sql",
      "002_flat_sales_dataset.sql",
      "003_correct_demo_order_number.sql",
      "004_first_normal_form.sql",
      "005_second_normal_form.sql",
      "006_third_normal_form.sql",
    ]);

    const schema = await withPostgresClient(databaseUrl, async (client) => {
      const flatSales = await client.query<{
        row_count: string;
        first_day: string;
        last_day: string;
        multi_product_rows: string;
        one_off_customer_rows: string;
      }>(
        `SELECT count(*)::text AS row_count,
                min(order_date)::text AS first_day,
                max(order_date)::text AS last_day,
                count(*) FILTER (WHERE product_name LIKE '%;%' )::text AS multi_product_rows,
                count(*) FILTER (WHERE customer_email = 'owner@harborviewdeli.example')::text AS one_off_customer_rows
         FROM staging.flat_sales
         WHERE org_id = 'demo-stockroom'`,
      );
      const flatStats = flatSales.rows[0];

      await client.query("BEGIN");
      const updateTarget = await client.query<{ source_row_id: string }>(
        `SELECT min(source_row_id)::text AS source_row_id FROM staging.flat_sales
         WHERE org_id = 'demo-stockroom' AND customer_email = 'amina@cedar-grocery.example'`,
      );
      await client.query(
        `UPDATE staging.flat_sales SET customer_city = 'Temporary City Change'
         WHERE source_row_id = $1`,
        [updateTarget.rows[0]?.source_row_id],
      );
      const updateAnomaly = await client.query<{ city_count: string }>(
        `SELECT count(DISTINCT customer_city)::text AS city_count FROM staging.flat_sales
         WHERE org_id = 'demo-stockroom' AND customer_email = 'amina@cedar-grocery.example'`,
      );
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await client.query("SAVEPOINT before_incomplete_customer");
      let insertAnomalyCode: string | undefined;
      try {
        await client.query(
          `INSERT INTO staging.flat_sales (org_id, customer_name, customer_email, customer_city)
           VALUES ('demo-stockroom', 'New Customer', 'new@example.test', 'Quetta')`,
        );
      } catch (error) {
        insertAnomalyCode = typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : undefined;
        await client.query("ROLLBACK TO SAVEPOINT before_incomplete_customer");
      }
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      const deletedBuyer = await client.query(
        `DELETE FROM staging.flat_sales
         WHERE org_id = 'demo-stockroom' AND customer_email = 'owner@harborviewdeli.example'
         RETURNING customer_name`,
      );
      const buyerAfterDelete = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM staging.flat_sales
         WHERE org_id = 'demo-stockroom' AND customer_email = 'owner@harborviewdeli.example'`,
      );
      await client.query("ROLLBACK");

      const tables = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
         ORDER BY table_name`,
      );
      const normalizedCounts = await client.query<{
        first_normal_form_rows: string;
        second_normal_form_orders: string;
        second_normal_form_items: string;
        customers: string;
        categories: string;
        products: string;
        orders: string;
        order_items: string;
      }>(
        `SELECT
          (SELECT count(*)::text FROM staging.sales_1nf WHERE org_id='demo-stockroom') AS first_normal_form_rows,
          (SELECT count(*)::text FROM staging.sales_2nf_orders WHERE org_id='demo-stockroom') AS second_normal_form_orders,
          (SELECT count(*)::text FROM staging.sales_2nf_order_items WHERE org_id='demo-stockroom') AS second_normal_form_items,
          (SELECT count(*)::text FROM public.customers WHERE org_id='demo-stockroom') AS customers,
          (SELECT count(*)::text FROM public.categories WHERE org_id='demo-stockroom') AS categories,
          (SELECT count(*)::text FROM public.products WHERE org_id='demo-stockroom') AS products,
          (SELECT count(*)::text FROM public.orders WHERE org_id='demo-stockroom') AS orders,
          (SELECT count(*)::text FROM public.order_items WHERE org_id='demo-stockroom') AS order_items`,
      );
      await client.query("INSERT INTO public.customers (org_id, name) VALUES ('org-a', 'Market')");
      await client.query("INSERT INTO public.categories (org_id, name) VALUES ('org-a', 'Produce')");
      const product = await client.query<{ product_id: string }>(
        `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
         SELECT 'org-a', category_id, 'Apples', 2.50 FROM public.categories WHERE org_id = 'org-a'
         RETURNING product_id`,
      );
      const order = await client.query<{ order_id: string }>(
        `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
         SELECT 'org-a', customer_id, 'A-100', '2026-01-02', 'paid' FROM public.customers WHERE org_id = 'org-a'
         RETURNING order_id`,
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
         VALUES ('org-a', $1, 1, $2, 4, 2.25)`,
        [order.rows[0]?.order_id, product.rows[0]?.product_id],
      );
      await expect(
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
           VALUES ('org-b', $1, 1, $2, 1, 2.25)`,
          [order.rows[0]?.order_id, product.rows[0]?.product_id],
        ),
      ).rejects.toThrow();
      const totals = await client.query<{ gross_sales: string }>(
        `SELECT sum(quantity * unit_price_at_sale)::numeric(12,2)::text AS gross_sales
         FROM public.order_items WHERE org_id = 'org-a'`,
      );
      const questionComparisons = [];
      for (const question of BUSINESS_QUESTIONS) {
        questionComparisons.push(await compareBusinessQuestion(
          client,
          "demo-stockroom",
          question,
          { year: 2025, limit: 20 },
        ));
      }
      const monthlyAnswer = await answerBusinessQuestion(
        client,
        "demo-stockroom",
        "monthly_revenue",
        { year: 2025, limit: 20 },
      );
      const describedSchema = await describeSalesSchema(client);
      return {
        flatStats,
        normalizedCounts: normalizedCounts.rows[0],
        updateCityCount: updateAnomaly.rows[0]?.city_count,
        insertAnomalyCode,
        deletedRows: deletedBuyer.rowCount,
        buyerAfterDelete: buyerAfterDelete.rows[0]?.count,
        names: tables.rows.map((row) => row.table_name),
        gross: totals.rows[0]?.gross_sales,
        questionComparisons,
        monthlyAnswer,
        describedSchema,
        emptyTenantAnswer: await answerBusinessQuestion(
          client,
          "org-b",
          "top_products",
          { year: 2025, limit: 20 },
        ),
      };
    });

    expect(schema.flatStats).toEqual({
      row_count: "60",
      first_day: "2025-01-03",
      last_day: "2025-12-31",
      multi_product_rows: "3",
      one_off_customer_rows: "1",
    });
    expect(schema.normalizedCounts).toEqual({
      first_normal_form_rows: "63",
      second_normal_form_orders: "21",
      second_normal_form_items: "63",
      customers: "7",
      categories: "7",
      products: "8",
      orders: "21",
      order_items: "63",
    });
    expect(schema.updateCityCount).toBe("2");
    expect(schema.insertAnomalyCode).toBe("23502");
    expect(schema.deletedRows).toBe(1);
    expect(schema.buyerAfterDelete).toBe("0");
    expect(schema.names).toEqual(["categories", "customers", "order_items", "orders", "products"]);
    expect(schema.gross).toBe("9.00");
    expect(schema.questionComparisons).toHaveLength(10);
    expect(schema.questionComparisons.every((comparison) => comparison.matches)).toBe(true);
    expect(schema.questionComparisons[0]?.anomalies).toEqual({
      flatSourceRows: 60,
      flatAtomicLines: 63,
      rowsWithMultipleValues: 3,
      normalizedLines: 63,
    });
    expect(schema.monthlyAnswer).toHaveLength(12);
    expect(schema.emptyTenantAnswer).toEqual([]);
    const orderItemsSchema = schema.describedSchema.find((table) => table.schema === "public" && table.table === "order_items");
    expect(orderItemsSchema?.primaryKey).toEqual(["org_id", "order_id", "line_number"]);
    expect(orderItemsSchema?.foreignKeys).toEqual(expect.arrayContaining([
      { columns: ["org_id", "order_id"], references: "public.orders", referencedColumns: ["org_id", "order_id"] },
    ]));
    await expect(applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"))).resolves.toEqual([]);
  });
});
