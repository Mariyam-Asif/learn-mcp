import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, listAppliedMigrations } from "../../scripts/migrate";
import { assertSameMigrations, migrateAll } from "../../scripts/migrate-all";
import { forTenant, withPostgresClient } from "../../src/database";
import { resolveTenantRoute, withTenantDatabase } from "../../src/tenant-router";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareBusinessQuestion,
  describeSalesSchema,
  SUMMARY_GROUPS,
  SUMMARY_QUESTIONS,
} from "../../src/sales-queries";
import { listOrders } from "../../src/order-queries";
import { createOrder, OrderValidationError } from "../../src/order-commands";
import {
  DEFAULT_COMPANY_SETTINGS,
  readCompanySettings,
  writeCompanySettings,
} from "../../src/company-settings";
import { findUnscopedBusinessQueries, hasExplicitTenantScope } from "../../scripts/tenant-query-check";
import { createTestEmbedder } from "../../src/embeddings";
import {
  embedCompanyPolicies,
  embedCompanyProducts,
  loadPolicyDocuments,
} from "../../scripts/embed-policies";

const execFileAsync = promisify(execFile);
let containerName: string;
let containerId: string | undefined;
let databaseUrl: string;

function withTenantDb<T>(orgId: string, operation: (client: Client) => Promise<T>): Promise<T> {
  return withPostgresClient(databaseUrl, (client) => forTenant(client, { orgId }, operation));
}

function withConnectorTenantDb<T>(orgId: string, operation: (client: Client) => Promise<T>): Promise<T> {
  return withPostgresClient(databaseUrl, async (client) => {
    await client.query("SET ROLE stockroom_connector");
    return forTenant(client, { orgId }, operation);
  });
}

beforeAll(async () => {
  containerName = `step15-postgres-test-${randomUUID().slice(0, 8)}`;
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
        "POSTGRES_PASSWORD=step15-test-only",
        "--env",
        "POSTGRES_DB=step15_test",
        "--publish",
        "127.0.0.1::5432",
        // Postgres 17 with the pgvector extension, so migration 011 can create
        // the `vector` type the same way Neon does.
        "pgvector/pgvector:pg17",
      ],
      { timeout: 120_000 },
    );
    containerId = started.stdout.trim();
    const portResult = await execFileAsync("docker", ["port", containerId, "5432/tcp"]);
    const port = portResult.stdout.trim().split(":").at(-1);
    if (!port || !/^\d+$/.test(port)) throw new Error("Docker did not publish a PostgreSQL port.");
    databaseUrl = `postgresql://postgres:step15-test-only@127.0.0.1:${port}/step15_test`;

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
          "step15_test",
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
  const directory = await mkdtemp(join(tmpdir(), "step15-migrations-"));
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
      "007_connector_role.sql",
      "008_tenant_row_security.sql",
      "009_tenants.sql",
      "010_company_settings.sql",
      "011_pgvector_retrieval.sql",
      "012_vector_indexes.sql",
      "013_company_playbook.sql",
      "014_order_idempotency.sql",
      "015_order_imports.sql",
      "016_order_import_rows.sql",
      "017_sales_reports.sql",
      "018_sales_report_cancellation.sql",
      "019_events_outbox.sql",
      "020_event_subscriptions.sql",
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

describe("the retrieval schema migration", () => {
  const companyA = "policy-company-a";
  const companyB = "policy-company-b";

  /** A deterministic 1,024-number vector; the test never needs a real model. */
  function vectorLiteral(): string {
    return `[${["1", ...Array<string>(1023).fill("0")].join(",")}]`;
  }

  beforeAll(async () => {
    await applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"));
  });

  it("installs pgvector, creates both tables and describes the sample catalog", async () => {
    const state = await withPostgresClient(databaseUrl, async (client) => {
      const extension = await client.query<{ extversion: string }>(
        "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
      );
      const columns = await client.query<{ relation: string; column_name: string; type: string }>(
        `SELECT cls.relname AS relation, attr.attname AS column_name,
                format_type(attr.atttypid, attr.atttypmod) AS type
         FROM pg_attribute attr
         JOIN pg_class cls ON cls.oid = attr.attrelid
         WHERE cls.oid IN ('public.policy_passages'::regclass, 'public.products'::regclass)
           AND attr.attname IN ('embedding', 'description_embedding')
           AND attr.attnum > 0
         ORDER BY relation, column_name`,
      );
      const catalog = await client.query<{ products: string; described: string }>(
        `SELECT count(*)::text AS products,
                count(*) FILTER (WHERE description IS NOT NULL)::text AS described
         FROM public.products WHERE org_id = 'demo-stockroom'`,
      );
      return {
        extensionCount: extension.rowCount,
        columns: columns.rows,
        catalog: catalog.rows[0],
      };
    });

    expect(state.extensionCount).toBe(1);
    expect(state.columns).toEqual([
      { relation: "policy_passages", column_name: "embedding", type: "vector(1024)" },
      { relation: "products", column_name: "description_embedding", type: "vector(1024)" },
    ]);
    expect(state.catalog).toEqual({ products: "8", described: "8" });
  });

  it("forces the step 6 policy on both policy tables", async () => {
    const policies = await withPostgresClient(databaseUrl, (client) =>
      client.query<{ relation: string; enabled: boolean; forced: boolean; using_expression: string; check_expression: string }>(
        `SELECT ns.nspname || '.' || cls.relname AS relation,
                cls.relrowsecurity AS enabled, cls.relforcerowsecurity AS forced,
                pg_get_expr(policy.polqual, policy.polrelid) AS using_expression,
                pg_get_expr(policy.polwithcheck, policy.polrelid) AS check_expression
         FROM pg_class cls
         JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         JOIN pg_policy policy ON policy.polrelid = cls.oid
         WHERE ns.nspname || '.' || cls.relname = ANY($1::text[])
           AND policy.polname = 'tenant_isolation' AND policy.polcmd = '*'
         ORDER BY relation`,
        [["public.policy_documents", "public.policy_passages"]],
      ),
    );

    expect(policies.rows.map((row) => row.relation)).toEqual([
      "public.policy_documents",
      "public.policy_passages",
    ]);
    for (const policy of policies.rows) {
      expect(policy.enabled).toBe(true);
      expect(policy.forced).toBe(true);
      expect(policy.using_expression).toContain("current_setting('app.tenant_id'::text, true)");
      expect(policy.check_expression).toBe(policy.using_expression);
    }
  });

  it("keeps one company's passages out of another company's search", async () => {
    const outcome = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("BEGIN");
      try {
        // The Worker connects as the connector, which has no BYPASSRLS.
        await client.query("SET ROLE stockroom_connector");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [companyA]);
        await client.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title)
           VALUES ($1, 'discounts.md', 'Discounts')`,
          [companyA],
        );
        await client.query(
          `INSERT INTO public.policy_passages
             (org_id, document_id, line, content, embedding, embedding_model)
           VALUES ($1, 'discounts.md', 1, 'New customers may receive up to 10 percent off.',
                   $2::vector, 'test-lexicon-v1')`,
          [companyA, vectorLiteral()],
        );

        const ownPassages = await client.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.policy_passages",
        );

        // The same tables, read for a different company, show nothing.
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [companyB]);
        const otherPassages = await client.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.policy_passages",
        );
        const otherDocuments = await client.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.policy_documents",
        );

        // Company B may write its own document, but not a passage for company A.
        await client.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title)
           VALUES ($1, 'discounts.md', 'Discounts')`,
          [companyB],
        );
        await client.query("SAVEPOINT cross_company_write");
        let crossCompanyError = "";
        try {
          await client.query(
            `INSERT INTO public.policy_passages
               (org_id, document_id, line, content, embedding, embedding_model)
             VALUES ($1, 'discounts.md', 1, 'Written by the wrong company.',
                     $2::vector, 'test-lexicon-v1')`,
            [companyA, vectorLiteral()],
          );
        } catch (error) {
          crossCompanyError = typeof error === "object" && error !== null && "code" in error
            ? String(error.code)
            : "unknown";
        }
        await client.query("ROLLBACK TO SAVEPOINT cross_company_write");

        return {
          ownPassages: ownPassages.rows[0]?.count,
          otherPassages: otherPassages.rows[0]?.count,
          otherDocuments: otherDocuments.rows[0]?.count,
          crossCompanyError,
        };
      } finally {
        await client.query("ROLLBACK");
      }
    });

    expect(outcome).toEqual({
      ownPassages: "1",
      otherPassages: "0",
      otherDocuments: "0",
      crossCompanyError: "42501",
    });
  });

  it("gives the connector the reads and replace writes it needs, and nothing more", async () => {
    const grants = await withPostgresClient(databaseUrl, (client) =>
      client.query<{ relation: string; privilege: string }>(
        `SELECT cls.relname AS relation, privilege
         FROM pg_class cls
         CROSS JOIN (VALUES ('DELETE'), ('INSERT'), ('SELECT'), ('TRUNCATE'), ('UPDATE')) AS p(privilege)
         WHERE cls.oid IN ('public.policy_documents'::regclass, 'public.policy_passages'::regclass)
           AND has_table_privilege('stockroom_connector', cls.oid, privilege)
         ORDER BY relation, privilege`,
      ),
    );

    expect(grants.rows).toEqual([
      { relation: "policy_documents", privilege: "DELETE" },
      { relation: "policy_documents", privilege: "INSERT" },
      { relation: "policy_documents", privilege: "SELECT" },
      { relation: "policy_documents", privilege: "UPDATE" },
      { relation: "policy_passages", privilege: "DELETE" },
      { relation: "policy_passages", privilege: "INSERT" },
      { relation: "policy_passages", privilege: "SELECT" },
    ]);
  });
});

describe("the policy loading script", () => {
  const orgId = "policy-embed-company";

  function readPolicyState() {
    return withPostgresClient(databaseUrl, (client) =>
      forTenant(client, { orgId }, async (tenant) => {
        const documents = await tenant.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.policy_documents WHERE org_id = $1",
          [orgId],
        );
        const passages = await tenant.query<{
          count: string;
          models: string;
          smallest: string;
          largest: string;
        }>(
          `SELECT count(*)::text AS count,
                  string_agg(DISTINCT embedding_model, ',') AS models,
                  min(vector_dims(embedding))::text AS smallest,
                  max(vector_dims(embedding))::text AS largest
           FROM public.policy_passages WHERE org_id = $1`,
          [orgId],
        );
        const firstRule = await tenant.query<{ content: string; line: string }>(
          `SELECT content, line::text AS line FROM public.policy_passages
           WHERE org_id = $1 AND document_id = 'discounts.md'
           ORDER BY line LIMIT 1`,
          [orgId],
        );
        return {
          documents: documents.rows[0],
          passages: passages.rows[0],
          firstRule: firstRule.rows[0],
        };
      }),
    );
  }

  it("writes one row per rule and replaces a document on a rerun", async () => {
    const documents = await loadPolicyDocuments("shared");
    const embedder = createTestEmbedder();

    const first = await embedCompanyPolicies({
      orgId,
      connectionString: databaseUrl,
      documents,
      embedder,
    });
    expect(first).toEqual({ documents: 3, passages: 15 });

    const state = await readPolicyState();
    expect(state.documents?.count).toBe("3");
    expect(state.passages?.count).toBe("15");
    expect(state.passages?.models).toBe("test-lexicon-v1");
    expect(state.passages?.smallest).toBe("1024");
    expect(state.passages?.largest).toBe("1024");
    expect(state.firstRule?.line).toBe("3");
    expect(state.firstRule?.content).toContain("up to 15%");

    // Re-running must replace, not duplicate, the company's passages.
    const second = await embedCompanyPolicies({
      orgId,
      connectionString: databaseUrl,
      documents,
      embedder,
    });
    expect(second).toEqual(first);
    expect((await readPolicyState()).passages?.count).toBe("15");

    await withPostgresClient(databaseUrl, (client) =>
      forTenant(client, { orgId }, async (tenant) => {
        await tenant.query(
          "DELETE FROM public.policy_passages WHERE org_id = $1",
          [orgId],
        );
        await tenant.query(
          "DELETE FROM public.policy_documents WHERE org_id = $1",
          [orgId],
        );
      }),
    );
  });
});

describe("the product embedding step", () => {
  it("embeds every demo product description with the current model", async () => {
    const embedder = createTestEmbedder();
    const result = await embedCompanyProducts({
      orgId: "demo-stockroom",
      connectionString: databaseUrl,
      embedder,
    });
    expect(result.products).toBe(8);

    const state = await withTenantDb("demo-stockroom", async (client) => {
      const { rows } = await client.query<{
        count: string;
        smallest: string;
        largest: string;
        models: string;
      }>(
        `SELECT count(*)::text AS count,
                min(public.vector_dims(description_embedding))::text AS smallest,
                max(public.vector_dims(description_embedding))::text AS largest,
                string_agg(DISTINCT description_embedding_model, ',') AS models
           FROM public.products
          WHERE org_id = $1 AND description_embedding IS NOT NULL`,
        ["demo-stockroom"],
      );
      return rows[0];
    });

    expect(state?.count).toBe("8");
    expect(state?.smallest).toBe("1024");
    expect(state?.largest).toBe("1024");
    expect(state?.models).toBe("test-lexicon-v1");

    // A rerun updates the same rows rather than adding products.
    await embedCompanyProducts({
      orgId: "demo-stockroom",
      connectionString: databaseUrl,
      embedder,
    });
    const after = await withTenantDb("demo-stockroom", async (client) => {
      const { rows } = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.products WHERE org_id = $1",
        ["demo-stockroom"],
      );
      return rows[0]?.count;
    });
    expect(after).toBe("8");
  });
});

describe("tenant isolation checks", () => {
  const businessTables = [
    "public.customers", "public.categories", "public.products", "public.orders",
    "public.order_items", "public.imports", "public.import_rows",
    "public.reports", "public.report_part_totals", "public.event_outbox",
    "public.sales_threshold_crossings",
    "staging.flat_sales", "staging.sales_1nf",
    "staging.sales_2nf_orders", "staging.sales_2nf_order_items",
  ];

  it("runs every sales-data tool query in the signed-in company's transaction", async () => {
    const reads = await withConnectorTenantDb("demo-stockroom", async (client) => {
      const schema = await describeSalesSchema(client);
      const answer = await answerBusinessQuestion(client, "demo-stockroom", "monthly_revenue", { year: 2025, limit: 20 });
      const comparison = await compareBusinessQuestion(client, "demo-stockroom", "monthly_revenue", { year: 2025, limit: 20 });
      const page = await listOrders(client, "demo-stockroom", { limit: 5 });
      const summary = await answerBusinessQuestion(client, "demo-stockroom", SUMMARY_QUESTIONS.month, { year: 2025, limit: 20 });
      return { schema, answer, comparison, page, summary };
    });
    const created = await withConnectorTenantDb("tool-matrix-test", async (client) => {
      const category = await client.query<{ category_id: string }>(
        `INSERT INTO public.categories (org_id, name) VALUES ($1, 'Tool Matrix Category')
         RETURNING category_id::text`, ["tool-matrix-test"],
      );
      const customer = await client.query<{ customer_id: string }>(
        `INSERT INTO public.customers (org_id, name, email)
         VALUES ($1, 'Tool Matrix Buyer', 'buyer@tool-matrix.test') RETURNING customer_id::text`,
        ["tool-matrix-test"],
      );
      const product = await client.query<{ product_id: string }>(
        `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
         VALUES ($1, $2, 'Tool Matrix Product', 3.25) RETURNING product_id::text`,
        ["tool-matrix-test", category.rows[0]?.category_id],
      );
      const order = await createOrder(client, "tool-matrix-test", {
        customerEmail: "buyer@tool-matrix.test",
        orderedAt: "2026-03-10",
        status: "pending",
        lines: [{ productName: "Tool Matrix Product", quantity: 1 }],
      });
      await client.query("DELETE FROM public.order_items WHERE org_id = $1", ["tool-matrix-test"]);
      await client.query("DELETE FROM public.orders WHERE org_id = $1", ["tool-matrix-test"]);
      await client.query("DELETE FROM public.products WHERE org_id = $1", ["tool-matrix-test"]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", ["tool-matrix-test"]);
      await client.query("DELETE FROM public.categories WHERE org_id = $1", ["tool-matrix-test"]);
      expect(product.rows).toHaveLength(1);
      return order;
    });
    const result = { ...reads, created };

    expect(result.schema.some((table) => table.table === "orders")).toBe(true);
    expect(result.answer.length).toBeGreaterThan(0);
    expect(result.comparison.matches).toBe(true);
    expect(result.page.orders.every((order) => order.orderNumber.startsWith("SO-2025-"))).toBe(true);
    expect(result.summary).toEqual(result.answer);
    expect(result.created.customerEmail).toBeTruthy();
  });

  it("forces a fail-closed policy with the same USING and WITH CHECK on every business table", async () => {
    const policies = await withPostgresClient(databaseUrl, (client) =>
      client.query<{ relation: string; enabled: boolean; forced: boolean; using_expression: string; check_expression: string }>(
        `SELECT ns.nspname || '.' || cls.relname AS relation,
                cls.relrowsecurity AS enabled, cls.relforcerowsecurity AS forced,
                pg_get_expr(policy.polqual, policy.polrelid) AS using_expression,
                pg_get_expr(policy.polwithcheck, policy.polrelid) AS check_expression
         FROM pg_class cls
         JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         JOIN pg_policy policy ON policy.polrelid = cls.oid
         WHERE ns.nspname || '.' || cls.relname = ANY($1::text[])
           AND policy.polname = 'tenant_isolation' AND policy.polcmd = '*'
         ORDER BY relation`,
        [businessTables],
      ),
    );

    expect(policies.rows).toHaveLength(businessTables.length);
    for (const policy of policies.rows) {
      expect(policy.enabled).toBe(true);
      expect(policy.forced).toBe(true);
      expect(policy.using_expression).toContain("current_setting('app.tenant_id'::text, true)");
      expect(policy.check_expression).toBe(policy.using_expression);
    }
  });

  it("stores each company's settings behind forced RLS and the connector's own grants", async () => {
    const first = await withConnectorTenantDb("settings-company-a", async (client) => {
      const defaults = await readCompanySettings(client, "settings-company-a");
      const partial = await writeCompanySettings(client, "settings-company-a", { currency: "PKR" });
      const final = await writeCompanySettings(client, "settings-company-a", {
        fiscalYearStartMonth: 7,
        salesThreshold: 25_000,
      });
      return {
        defaults,
        partial,
        final,
        reread: await readCompanySettings(client, "settings-company-a"),
      };
    });

    expect(first.defaults).toEqual(DEFAULT_COMPANY_SETTINGS);
    expect(first.partial).toMatchObject({
      currency: "PKR",
      fiscalYearStartMonth: 1,
      salesThreshold: "0.00",
    });
    expect(first.final).toMatchObject({
      currency: "PKR",
      fiscalYearStartMonth: 7,
      salesThreshold: "25000.00",
    });
    expect(first.reread).toEqual(first.final);

    const other = await withConnectorTenantDb("settings-company-b", async (client) => {
      const own = await readCompanySettings(client, "settings-company-b");
      const updateOther = await client.query(
        "UPDATE public.company_settings SET currency = 'EUR' WHERE org_id = 'settings-company-a'",
      );
      const visible = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.company_settings",
      );
      return { own, updatedRows: updateOther.rowCount, visible: visible.rows[0]?.count };
    });

    expect(other.own).toEqual(DEFAULT_COMPANY_SETTINGS);
    expect(other.updatedRows).toBe(0);
    expect(other.visible).toBe("0");

    await expect(
      withConnectorTenantDb("settings-company-a", (client) =>
        client.query(
          "INSERT INTO public.company_settings (org_id) VALUES ('settings-company-b')",
        ),
      ),
    ).rejects.toThrow();

    const policy = await withPostgresClient(databaseUrl, (client) =>
      client.query<{ enabled: boolean; forced: boolean; using_expression: string; check_expression: string }>(
        `SELECT cls.relrowsecurity AS enabled, cls.relforcerowsecurity AS forced,
                pg_get_expr(policy.polqual, policy.polrelid) AS using_expression,
                pg_get_expr(policy.polwithcheck, policy.polrelid) AS check_expression
         FROM pg_class cls
         JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         JOIN pg_policy policy ON policy.polrelid = cls.oid
         WHERE ns.nspname = 'public' AND cls.relname = 'company_settings'
           AND policy.polname = 'tenant_isolation' AND policy.polcmd = '*'`,
      ),
    );
    expect(policy.rows[0]).toMatchObject({ enabled: true, forced: true });
    expect(policy.rows[0]?.using_expression).toContain("current_setting('app.tenant_id'::text, true)");
    expect(policy.rows[0]?.check_expression).toBe(policy.rows[0]?.using_expression);
  });

  it("gives the connector insert and update on imports, and no delete", async () => {
    const grants = await withPostgresClient(databaseUrl, (client) =>
      client.query<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>(
        `SELECT has_table_privilege('stockroom_connector', 'public.imports', 'SELECT') AS can_select,
                has_table_privilege('stockroom_connector', 'public.imports', 'INSERT') AS can_insert,
                has_table_privilege('stockroom_connector', 'public.imports', 'UPDATE') AS can_update,
                has_table_privilege('stockroom_connector', 'public.imports', 'DELETE') AS can_delete`,
      ),
    );

    expect(grants.rows[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_update: true,
      can_delete: false,
    });
  });

  it("gives the connector select and insert on import rows, and no update or delete", async () => {
    const grants = await withPostgresClient(databaseUrl, (client) =>
      client.query<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>(
        `SELECT has_table_privilege('stockroom_connector', 'public.import_rows', 'SELECT') AS can_select,
                has_table_privilege('stockroom_connector', 'public.import_rows', 'INSERT') AS can_insert,
                has_table_privilege('stockroom_connector', 'public.import_rows', 'UPDATE') AS can_update,
                has_table_privilege('stockroom_connector', 'public.import_rows', 'DELETE') AS can_delete`,
      ),
    );

    // A line is reported once and never rewritten, so the consumer must not be
    // able to change a result a person has already read.
    expect(grants.rows[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_update: false,
      can_delete: false,
    });
  });

  it("clears the tenant setting at transaction end and exposes no unsafe connector object grants", async () => {    const outcome = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("SELECT set_config('app.tenant_id', 'prior-session-value', false)");
      await forTenant(client, { orgId: "demo-stockroom" }, async (tenant) => {
        const setting = await tenant.query<{ value: string }>(
          "SELECT current_setting('app.tenant_id', true) AS value",
        );
        expect(setting.rows[0]?.value).toBe("demo-stockroom");
      });
      const restored = await client.query<{ value: string }>(
        "SELECT current_setting('app.tenant_id', true) AS value",
      );
      const objects = await client.query<{ unsafe_views: string; executable_definers: string }>(
        `SELECT
           (SELECT count(*)::text FROM pg_class relation
            JOIN pg_namespace ns ON ns.oid = relation.relnamespace
            WHERE ns.nspname IN ('public', 'staging')
              AND relation.relkind IN ('v', 'm')
              AND (relation.relkind = 'm' OR NOT ('security_invoker=true' = ANY(coalesce(relation.reloptions, ARRAY[]::text[]))))
              AND has_table_privilege('stockroom_connector', relation.oid, 'SELECT')) AS unsafe_views,
           (SELECT count(*)::text FROM pg_proc proc
            JOIN pg_namespace ns ON ns.oid = proc.pronamespace
            WHERE ns.nspname IN ('public', 'staging') AND proc.prosecdef
              AND has_function_privilege('stockroom_connector', proc.oid, 'EXECUTE')) AS executable_definers`,
      );
      return { restored: restored.rows[0]?.value, objects: objects.rows[0] };
    });

    expect(outcome.restored).toBe("prior-session-value");
    expect(outcome.objects).toEqual({ unsafe_views: "0", executable_definers: "0" });
  });

  it("runs a tenant matrix as a forced table owner and rejects missing tenant context", async () => {
    const visible = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("BEGIN");
      try {
        const company = "rls-matrix-b";
        const customer = await client.query<{ customer_id: string }>(
          `INSERT INTO public.customers (org_id, name, email)
           VALUES ($1, 'Matrix B Buyer', 'buyer@rls-matrix-b.test') RETURNING customer_id::text`, [company],
        );
        const category = await client.query<{ category_id: string }>(
          `INSERT INTO public.categories (org_id, name)
           VALUES ($1, 'Matrix B Category') RETURNING category_id::text`, [company],
        );
        const product = await client.query<{ product_id: string }>(
          `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
           VALUES ($1, $2, 'Matrix B Product', 2.00) RETURNING product_id::text`,
          [company, category.rows[0]?.category_id],
        );
        const order = await client.query<{ order_id: string }>(
          `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
           VALUES ($1, $2, 'RLS-B-1', '2026-01-01', 'paid') RETURNING order_id::text`,
          [company, customer.rows[0]?.customer_id],
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
           VALUES ($1, $2, 1, $3, 1, 2.00)`,
          [company, order.rows[0]?.order_id, product.rows[0]?.product_id],
        );
        // Imports are business rows too: one for the matrix company, and one for
        // the seeded demo company the matrix already reads. Each import gets one
        // report row, so the matrix can check that table's policy as well.
        for (const importOrg of [company, "demo-stockroom"]) {
          const created = await client.query<{ import_id: string }>(
            `INSERT INTO public.imports
               (org_id, created_by, row_count, order_count, message_count)
             VALUES ($1, $2, 1, 1, 1)
             RETURNING import_id::text AS import_id`,
            [importOrg, `${importOrg}-matrix-user`],
          );
          await client.query(
            `INSERT INTO public.import_rows
               (org_id, import_id, source_line, external_ref, product_name, quantity,
                status, order_number)
             VALUES ($1, $2, 2, 'MATRIX-1', 'Matrix Product', 1, 'done', 'SO-MATRIX-1')`,
            [importOrg, created.rows[0]?.import_id],
          );
        }
        // Reports, their page totals, events and threshold crossings are
        // business rows too. Seed one of each for both matrix companies so the
        // forced-RLS matrix checks their policies along with the older tables.
        for (const reportOrg of [company, "demo-stockroom"]) {
          const reportId = "00000000-0000-0000-0000-000000000019";
          await client.query(
            `INSERT INTO public.reports (org_id, report_id, requested_by, report_year)
             VALUES ($1, $2, $3, 2026)`,
            [reportOrg, reportId, `${reportOrg}-matrix-user`],
          );
          await client.query(
            `INSERT INTO public.report_part_totals
               (org_id, report_id, page_no, kind, label, revenue, units, orders)
             VALUES ($1, $2, 1, 'product', 'Matrix Product', 1.00, 1, 1)`,
            [reportOrg, reportId],
          );
          const event = await client.query<{ event_id: string }>(
            `INSERT INTO public.event_outbox
               (org_id, event_id, event_name, payload, created_by, request_id)
             VALUES ($1, gen_random_uuid(), 'order.created', '{}'::jsonb, $2, 'matrix-request')
             RETURNING event_id::text AS event_id`,
            [reportOrg, `${reportOrg}-matrix-user`],
          );
          await client.query(
            `INSERT INTO public.sales_threshold_crossings
               (org_id, month, threshold, event_id)
             VALUES ($1, '2026-01', 100.00, $2)`,
            [reportOrg, event.rows[0]?.event_id],
          );
        }
        await client.query(
          `INSERT INTO staging.flat_sales (
             org_id, order_number, order_date, customer_name, customer_email, customer_city,
             product_name, category_name, quantity, unit_price
           ) SELECT $1, order_number, order_date, customer_name, customer_email, customer_city,
                    product_name, category_name, quantity, unit_price
             FROM staging.flat_sales WHERE org_id = 'demo-stockroom' LIMIT 1`, [company],
        );
        await client.query(
          `INSERT INTO staging.sales_1nf (
             org_id, source_row_id, split_line_number, order_number, order_date, customer_name,
             customer_email, customer_city, product_name, category_name, quantity, unit_price
           ) SELECT f.org_id, f.source_row_id, item.line_number::integer, f.order_number,
                    f.order_date, f.customer_name, f.customer_email, f.customer_city,
                    btrim(item.product_name), btrim(item.category_name),
                    btrim(item.quantity)::integer, btrim(item.unit_price)::numeric(12,2)
             FROM staging.flat_sales f CROSS JOIN LATERAL unnest(
               string_to_array(f.product_name, ';'), string_to_array(f.category_name, ';'),
               string_to_array(f.quantity, ';'), string_to_array(f.unit_price, ';')
             ) WITH ORDINALITY AS item(product_name, category_name, quantity, unit_price, line_number)
             WHERE f.org_id = $1`, [company],
        );
        await client.query(
          `INSERT INTO staging.sales_2nf_orders
           SELECT DISTINCT ON (org_id, order_number)
             org_id, order_number, order_date, customer_name, customer_email, customer_city
           FROM staging.sales_1nf WHERE org_id = $1
           ORDER BY org_id, order_number, source_row_id, split_line_number`, [company],
        );
        await client.query(
          `INSERT INTO staging.sales_2nf_order_items
           SELECT org_id, order_number,
                  row_number() OVER (PARTITION BY org_id, order_number
                                     ORDER BY source_row_id, split_line_number)::integer,
                  product_name, category_name, quantity, unit_price
           FROM staging.sales_1nf WHERE org_id = $1`, [company],
        );
        await client.query("CREATE ROLE step15_rls_matrix_owner NOLOGIN NOSUPERUSER NOBYPASSRLS");
        await client.query("GRANT USAGE, CREATE ON SCHEMA public, staging TO step15_rls_matrix_owner");
        for (const table of businessTables) {
          await client.query(`ALTER TABLE ${table} OWNER TO step15_rls_matrix_owner`);
        }
        await client.query("SET ROLE step15_rls_matrix_owner");

        const countsByCompany: Record<string, Record<string, string>> = {};
        for (const orgId of ["demo-stockroom", company]) {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
          const counts: Record<string, string> = {};
          for (const table of businessTables) {
            const result = await client.query<{ count: string }>(
              `SELECT count(*)::text AS count FROM ${table} WHERE org_id = $1`, [orgId],
            );
            counts[table] = result.rows[0]?.count ?? "0";
          }
          countsByCompany[orgId] = counts;
        }

        await client.query("SELECT set_config('app.tenant_id', '', true)");
        const unscoped: Record<string, string> = {};
        for (const table of businessTables) {
          const result = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM ${table}`,
          );
          unscoped[table] = result.rows[0]?.count ?? "0";
        }
        return { countsByCompany, unscoped };
      } finally {
        await client.query("ROLLBACK");
      }
    });

    for (const table of businessTables) {
      expect(Number(visible.countsByCompany["demo-stockroom"]?.[table])).toBeGreaterThan(0);
      expect(Number(visible.countsByCompany["rls-matrix-b"]?.[table])).toBeGreaterThan(0);
      expect(visible.unscoped[table]).toBe("0");
    }
  });

  it("shows the matrix catches a true WITH CHECK policy and a write outside forTenant", async () => {
    const caught = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org-a"]);
        await client.query(
          `INSERT INTO public.customers (org_id, name, email)
           VALUES ('org-a', 'RLS fixture', 'rls-fixture@matrix.test') ON CONFLICT DO NOTHING`,
        );
        const otherCustomer = await client.query<{ customer_id: string }>(
          "SELECT customer_id::text FROM public.customers WHERE org_id = 'org-a' AND email = 'rls-fixture@matrix.test' LIMIT 1",
        );
        // Plant the first bug temporarily. The surrounding transaction rolls
        // the bad policy and its test row back after the matrix detects it.
        await client.query("DROP POLICY tenant_isolation ON public.orders");
        await client.query(
          `CREATE POLICY tenant_isolation ON public.orders FOR ALL TO PUBLIC
           USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true)`,
        );
        await client.query("SET ROLE stockroom_connector");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", ["demo-stockroom"]);
        const plantedWrite = await client.query(
          `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
           VALUES ('org-a', $1, 'PLANTED-RLS-CHECK-1', '2026-01-01', 'paid')`,
          [otherCustomer.rows[0]?.customer_id],
        );
        const matrixDetectedWithCheckBug = (plantedWrite.rowCount ?? 0) > 0;
        expect(matrixDetectedWithCheckBug).toBe(true);

        // A tool write that omits forTenant has no transaction-local company
        // and must fail closed instead of creating even its own company's row.
        await client.query("SELECT set_config('app.tenant_id', '', true)");
        await client.query("SAVEPOINT missing_tenant_context");
        let outsideError = "";
        try {
          await client.query(
            `INSERT INTO public.customers (org_id, name, email)
             VALUES ('demo-stockroom', 'Outside Tenant', 'outside@matrix.test')`,
          );
        } catch (error) {
          outsideError = typeof error === "object" && error !== null && "code" in error
            ? String(error.code)
            : "unknown";
        }
        await client.query("ROLLBACK TO SAVEPOINT missing_tenant_context");
        return { outsideError, matrixDetectedWithCheckBug };
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(caught.matrixDetectedWithCheckBug).toBe(true);
    expect(caught.outsideError).toBe("42501");
  });

  it("documents the matrix blind spot and catches missing explicit org_id filters", async () => {
    const plantedQuery = "SELECT * FROM public.orders WHERE order_number = $1";
    expect(hasExplicitTenantScope(plantedQuery)).toBe(false);

    const rlsStillHidesOtherCompany = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("SET ROLE stockroom_connector");
      return forTenant(client, { orgId: "demo-stockroom" }, async (tenant) => {
        const result = await tenant.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.orders",
        );
        return result.rows[0]?.count;
      });
    });
    expect(rlsStillHidesOtherCompany).toBe("21");

    await expect(findUnscopedBusinessQueries(resolve(process.cwd(), "src"))).resolves.toEqual([]);
  });
});

describe("order list and summary queries", () => {
  it("pages through every order once, newest first", async () => {
    const result = await withPostgresClient(databaseUrl, async (client) => {
      const orderNumbers: string[] = [];
      const dates: string[] = [];
      let cursor: string | undefined;
      let pages = 0;

      do {
        const page = await listOrders(client, "demo-stockroom", { limit: 7, cursor });
        orderNumbers.push(...page.orders.map((order) => order.orderNumber));
        dates.push(...page.orders.map((order) => order.orderedAt));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 10);

      return { orderNumbers, dates, pages };
    });

    expect(result.orderNumbers).toHaveLength(21);
    expect(new Set(result.orderNumbers).size).toBe(21);
    expect(result.pages).toBe(3);
    expect([...result.dates].sort().reverse()).toEqual(result.dates);
  });

  it("filters by date range, customer, product and status", async () => {
    const result = await withPostgresClient(databaseUrl, async (client) => {
      const december = await listOrders(client, "demo-stockroom", {
        from: "2025-12-01",
        to: "2025-12-31",
        limit: 50,
      });
      const harborview = await listOrders(client, "demo-stockroom", {
        customer: "harborview",
        limit: 50,
      });
      const oliveOil = await listOrders(client, "demo-stockroom", {
        product: "Olive Oil",
        limit: 50,
      });
      const paid = await listOrders(client, "demo-stockroom", {
        status: "paid",
        limit: 50,
      });
      const oliveOilOrders = await client.query<{ order_number: string }>(
        `SELECT DISTINCT o.order_number
         FROM public.orders o
         JOIN public.order_items oi
           ON (oi.org_id, oi.order_id) = (o.org_id, o.order_id)
         JOIN public.products p
           ON (p.org_id, p.product_id) = (oi.org_id, oi.product_id)
         WHERE o.org_id = 'demo-stockroom' AND p.name ILIKE '%Olive Oil%'`,
      );

      return {
        december: december.orders.map((order) => order.orderedAt),
        harborview: harborview.orders.map((order) => order.customerName),
        oliveOil: oliveOil.orders.map((order) => order.orderNumber),
        oliveOilExpected: oliveOilOrders.rows.map((row) => row.order_number),
        paid: paid.orders.map((order) => order.status),
      };
    });

    expect(result.december).toEqual(["2025-12-31", "2025-12-11"]);
    expect(result.harborview).toEqual(["Harborview Deli"]);
    expect(new Set(result.oliveOil)).toEqual(new Set(result.oliveOilExpected));
    expect(result.oliveOil.length).toBeGreaterThan(0);
    expect(result.paid).toHaveLength(21);
    expect(result.paid.every((status) => status === "paid")).toBe(true);
  });

  it("rejects a cursor it did not issue", async () => {
    await expect(
      withPostgresClient(databaseUrl, (client) =>
        listOrders(client, "demo-stockroom", { limit: 5, cursor: "not-a-cursor" }),
      ),
    ).rejects.toThrow(/cursor/i);
  });

  it("keeps another company's orders out of the page", async () => {
    const result = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(
          "INSERT INTO public.customers (org_id, name) VALUES ('other-org', 'Other Market')",
        );
        await client.query(
          "INSERT INTO public.categories (org_id, name) VALUES ('other-org', 'Other Category')",
        );
        const product = await client.query<{ product_id: string }>(
          `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
           SELECT 'other-org', category_id, 'Other Product', 1.00
           FROM public.categories WHERE org_id = 'other-org'
           RETURNING product_id::text`,
        );
        const customer = await client.query<{ customer_id: string }>(
          "SELECT customer_id::text FROM public.customers WHERE org_id = 'other-org'",
        );
        const order = await client.query<{ order_id: string }>(
          `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
           VALUES ('other-org', $1, 'OTHER-1', '2025-06-01', 'paid')
           RETURNING order_id::text`,
          [customer.rows[0]?.customer_id],
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
           VALUES ('other-org', $1, 1, $2, 1, 1.00)`,
          [order.rows[0]?.order_id, product.rows[0]?.product_id],
        );

        const demo = await listOrders(client, "demo-stockroom", { limit: 50 });
        const other = await listOrders(client, "other-org", { limit: 50 });
        return {
          demo: demo.orders.map((order) => order.orderNumber),
          other: other.orders.map((order) => order.orderNumber),
        };
      } finally {
        await client.query("ROLLBACK");
      }
    });

    expect(result.demo).not.toContain("OTHER-1");
    expect(result.other).toEqual(["OTHER-1"]);
  });

  it("maps each summary grouping to its named question", async () => {
    expect(SUMMARY_QUESTIONS).toEqual({
      month: "monthly_revenue",
      product: "top_products",
      customer: "top_customers",
    });

    const counts = await withPostgresClient(databaseUrl, async (client) => {
      const result: Record<string, number> = {};
      for (const group of SUMMARY_GROUPS) {
        const rows = await answerBusinessQuestion(
          client,
          "demo-stockroom",
          SUMMARY_QUESTIONS[group],
          { year: 2025, limit: 50 },
        );
        result[group] = rows.length;
      }
      return result;
    });

    expect(counts.month).toBe(12);
    expect(counts.product).toBeGreaterThan(0);
    expect(counts.customer).toBeGreaterThan(0);
  });
});

describe("create_order", () => {
  const orgId = "create-order-test";
  const otherOrgId = "other-create-org";

  beforeAll(async () => {
    await applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"));
    await withPostgresClient(databaseUrl, async (client) => {
      for (const [companyId, customerName, customerEmail] of [
        [orgId, "Test Buyer", "buyer@create-order.test"],
        [otherOrgId, "Other Buyer", "other@create-order.test"],
      ] as const) {
        await client.query(
          `INSERT INTO public.customers (org_id, name, email)
           VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING`,
          [companyId, customerName, customerEmail],
        );
        await client.query(
          `INSERT INTO public.categories (org_id, name)
           VALUES ($1, 'Test Category')
           ON CONFLICT DO NOTHING`,
          [companyId],
        );
      }

      await client.query(
        `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
         SELECT $1, categories.category_id, product.name, product.price
         FROM public.categories
         CROSS JOIN (VALUES ('Test Widget', 10.00), ('Test Gadget', 12.50)) AS product(name, price)
         WHERE categories.org_id = $1 AND categories.name = 'Test Category'
         ON CONFLICT DO NOTHING`,
        [orgId],
      );
      await client.query(
        `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
         SELECT $1, categories.category_id, 'Other Widget', 5.00
         FROM public.categories
         WHERE categories.org_id = $1 AND categories.name = 'Test Category'
         ON CONFLICT DO NOTHING`,
        [otherOrgId],
      );
    });
  });

  it("writes the header and lines atomically and freezes the catalog price", async () => {
    const created = await withTenantDb(orgId, (client) =>
      createOrder(client, orgId, {
        customerEmail: "BUYER@CREATE-ORDER.TEST",
        orderedAt: "2026-02-14",
        status: "pending",
        lines: [
          { productName: "Test Widget", quantity: 2 },
          { productName: "Test Gadget", quantity: 3 },
        ],
      }),
    );

    expect(created.orderNumber).toMatch(/^SO-2026-\d{4,}$/);
    expect(created.customerName).toBe("Test Buyer");
    expect(created.customerEmail).toBe("buyer@create-order.test");
    expect(created.lineCount).toBe(2);
    expect(created.total).toBe("57.50");
    expect(created.lines).toEqual([
      { lineNumber: 1, productName: "Test Widget", quantity: 2, unitPriceAtSale: "10.00", lineTotal: "20.00" },
      { lineNumber: 2, productName: "Test Gadget", quantity: 3, unitPriceAtSale: "12.50", lineTotal: "37.50" },
    ]);

    const state = await withTenantDb(orgId, async (client) => {
      // A later catalog change must not rewrite the price the buyer paid.
      await client.query(
        `UPDATE public.products SET current_unit_price = 99.00
         WHERE org_id = $1 AND name = 'Test Widget'`,
        [orgId],
      );
      const stored = await client.query<{ unit_price_at_sale: string }>(
        `SELECT unit_price_at_sale::numeric(12, 2)::text AS unit_price_at_sale
         FROM public.order_items
         WHERE org_id = $1
           AND order_id = (
             SELECT order_id FROM public.orders WHERE org_id = $1 AND order_number = $2
           )
         ORDER BY line_number`,
        [orgId, created.orderNumber],
      );
      const page = await listOrders(client, orgId, { limit: 5 });
      return { storedPrices: stored.rows.map((row) => row.unit_price_at_sale), page };
    });

    expect(state.storedPrices).toEqual(["10.00", "12.50"]);
    expect(state.page.orders).toHaveLength(1);
    expect(state.page.orders[0]?.orderNumber).toBe(created.orderNumber);
    expect(state.page.orders[0]?.total).toBe("57.50");
    expect(created.outboxEventIds).toHaveLength(1);
    const event = await withTenantDb(orgId, (client) => client.query<{
      event_name: string; created_by: string; request_id: string; payload: { orderId: string };
    }>(`SELECT event_name, created_by, request_id, payload FROM public.event_outbox
        WHERE org_id = $1 AND event_id = $2`, [orgId, created.outboxEventIds[0]]));
    expect(event.rows[0]).toMatchObject({
      event_name: "order.created", created_by: "test-or-system",
      payload: { orderId: created.orderId },
    });
  });

  it("returns the order a draft already created instead of making a second one", async () => {
    const draftId = randomUUID();
    const submit = (companyId: string) => withTenantDb(companyId, (client) =>
      createOrder(client, companyId, {
        customerEmail: companyId === orgId
          ? "buyer@create-order.test"
          : "other@create-order.test",
        orderedAt: "2026-02-18",
        status: "pending",
        lines: [{
          productName: companyId === orgId ? "Test Widget" : "Other Widget",
          quantity: 4,
        }],
        draftId,
      }),
    );

    const first = await submit(orgId);
    const retry = await submit(orgId);

    // A retried submit returns the order that already exists, unchanged.
    expect(retry.orderNumber).toBe(first.orderNumber);
    expect(retry.total).toBe(first.total);

    const counts = await withPostgresClient(databaseUrl, async (client) => {
      const forOrg = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.orders WHERE org_id = $1 AND draft_id = $2",
        [orgId, draftId],
      );
      return forOrg.rows[0]?.count;
    });
    expect(counts).toBe("1");

    // The unique index is per company, so the same draft id in another company
    // is a different order: a leak would show up here as a returned order from
    // the wrong company.
    const otherCompany = await submit(otherOrgId);
    expect(otherCompany.orderNumber).not.toBe(first.orderNumber);
    expect(otherCompany.customerName).toBe("Other Buyer");
  });

  it("lets the connector role insert the draft id it must read back", async () => {
    const draftId = randomUUID();
    const created = await withConnectorTenantDb(orgId, (client) =>
      createOrder(client, orgId, {
        customerEmail: "buyer@create-order.test",
        orderedAt: "2026-02-19",
        status: "pending",
        lines: [{ productName: "Test Gadget", quantity: 2 }],
        draftId,
      }),
    );

    // The connector role's grants are table-wide, so the new column is usable
    // without another migration; a column grant would fail right here.
    expect(created.total).toBe("25.00");
  });

  it("rolls the whole order back when a line names a missing product", async () => {
    const before = await withPostgresClient(databaseUrl, (client) =>
      client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.orders WHERE org_id = $1`,
        [orgId],
      ),
    );

    await expect(
      withTenantDb(orgId, (client) =>
        createOrder(client, orgId, {
          customerEmail: "buyer@create-order.test",
          orderedAt: "2026-02-15",
          status: "pending",
          lines: [
            { productName: "Test Widget", quantity: 1 },
            { productName: "Missing Product", quantity: 1 },
          ],
        }),
      ),
    ).rejects.toThrow(OrderValidationError);

    const after = await withPostgresClient(databaseUrl, async (client) => {
      const count = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.orders WHERE org_id = $1`,
        [orgId],
      );
      const orphan = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.orders
         WHERE org_id = $1 AND ordered_at = '2026-02-15'`,
        [orgId],
      );
      const events = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.event_outbox
         WHERE org_id = $1 AND event_name = 'order.created'
           AND payload->>'orderedAt' = '2026-02-15'`, [orgId]);
      return { count: count.rows[0]?.count, orphan: orphan.rows[0]?.count, events: events.rows[0]?.count };
    });

    expect(after.count).toBe(before.rows[0]?.count);
    expect(after.orphan).toBe("0");
    expect(after.events).toBe("0");
  });

  it("announces one threshold crossing and keeps deliveries tenant-scoped and idempotent", async () => {
    await withTenantDb(orgId, async (client) => {
      await client.query(
        `INSERT INTO public.company_settings (org_id, sales_threshold)
         VALUES ($1, 300.00) ON CONFLICT (org_id) DO UPDATE SET sales_threshold = 300.00`, [orgId]);
    });
    const envelope = { orgId, userId: "event-owner", requestId: "request-events-test" };
    const create = (date: string, quantity: number) => withTenantDb(orgId, (client) =>
      createOrder(client, orgId, {
        customerEmail: "buyer@create-order.test", orderedAt: date, status: "paid",
        lines: [{ productName: "Test Widget", quantity }],
      }, envelope));
    await create("2098-02-01", 2);
    const crossing = await create("2098-02-02", 2);
    await create("2098-02-03", 1);
    const rows = await withTenantDb(orgId, (client) => client.query<{ event_name: string; count: string }>(
      `SELECT event_name, count(*)::text AS count FROM public.event_outbox
       WHERE org_id = $1 AND event_name = 'sales.threshold_reached'
         AND payload->>'month' = '2098-02' GROUP BY event_name`, [orgId]));
    expect(rows.rows).toEqual([{ event_name: "sales.threshold_reached", count: "1" }]);
    expect(crossing.outboxEventIds).toHaveLength(2);

    const createdEvent = await withTenantDb(orgId, (client) => client.query<{ event_id: string }>(
      `SELECT event_id FROM public.event_outbox WHERE org_id = $1 AND event_name = 'order.created'
       ORDER BY cursor_position DESC LIMIT 1`, [orgId]));
    const eventId = createdEvent.rows[0]!.event_id;
    await withTenantDb(otherOrgId, (client) => client.query(
      `INSERT INTO public.event_subscriptions (org_id, user_id, event_name)
       VALUES ($1, 'member-b', 'order.created') ON CONFLICT DO NOTHING`, [otherOrgId]));
    await withTenantDb(orgId, async (client) => {
      await client.query(`INSERT INTO public.event_subscriptions (org_id, user_id, event_name)
        VALUES ($1, 'member-a', 'order.created') ON CONFLICT DO NOTHING`, [orgId]);
      await client.query(`INSERT INTO public.event_deliveries (org_id, event_id, user_id)
        VALUES ($1, $2, 'member-a') ON CONFLICT DO NOTHING`, [orgId, eventId]);
      await client.query(`INSERT INTO public.event_deliveries (org_id, event_id, user_id)
        VALUES ($1, $2, 'member-a') ON CONFLICT DO NOTHING`, [orgId, eventId]);
      const own = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.event_deliveries
        WHERE org_id = $1 AND event_id = $2 AND user_id = 'member-a'`, [orgId, eventId]);
      expect(own.rows[0]?.count).toBe("1");
    });
    const otherCompanyRead = await withConnectorTenantDb(otherOrgId, (client) => client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.event_outbox WHERE event_id = $1`, [eventId]));
    expect(otherCompanyRead.rows[0]?.count).toBe("0");
  });

  it("refuses a customer or product owned by another company", async () => {
    const createFor = (customerEmail: string) => withTenantDb(orgId, (client) =>
      createOrder(client, orgId, {
        customerEmail,
        orderedAt: "2026-02-16",
        status: "pending",
        lines: [{ productName: "Test Widget", quantity: 1 }],
      }),
    );
    const externalCustomer = await createFor("other@create-order.test").catch((error: unknown) => error);
    const missingCustomer = await createFor("missing@create-order.test").catch((error: unknown) => error);
    expect(externalCustomer).toBeInstanceOf(OrderValidationError);
    expect(missingCustomer).toBeInstanceOf(OrderValidationError);
    // The message echoes the email the caller sent, so normalise that one value
    // before comparing: B's customer must look exactly like one that never existed.
    expect((externalCustomer as Error).message.replace("other@create-order.test", "<email>"))
      .toBe((missingCustomer as Error).message.replace("missing@create-order.test", "<email>"));

    await expect(
      withTenantDb(orgId, (client) =>
        createOrder(client, orgId, {
          customerEmail: "other@create-order.test",
          orderedAt: "2026-02-16",
          status: "pending",
          lines: [{ productName: "Test Widget", quantity: 1 }],
        }),
      ),
    ).rejects.toThrow(/matching customer/);

    await expect(
      withTenantDb(orgId, (client) =>
        createOrder(client, orgId, {
          customerEmail: "buyer@create-order.test",
          orderedAt: "2026-02-16",
          status: "pending",
          lines: [{ productName: "Other Widget", quantity: 1 }],
        }),
      ),
    ).rejects.toThrow(/matching product/);

    const createWithProduct = (productName: string) => withTenantDb(orgId, (client) =>
      createOrder(client, orgId, {
        customerEmail: "buyer@create-order.test",
        orderedAt: "2026-02-17",
        status: "pending",
        lines: [{ productName, quantity: 1 }],
      }),
    );
    const externalProduct = await createWithProduct("Other Widget").catch((error: unknown) => error);
    const missingProduct = await createWithProduct("Missing Widget").catch((error: unknown) => error);
    expect((externalProduct as Error).message.replace("Other Widget", "<product>"))
      .toBe((missingProduct as Error).message.replace("Missing Widget", "<product>"));

    const orders = await withPostgresClient(databaseUrl, (client) =>
      client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.orders
         WHERE org_id = $1 AND ordered_at = '2026-02-16'`,
        [orgId],
      ),
    );
    expect(orders.rows[0]?.count).toBe("0");
  });
});

describe("the connector role", () => {
  beforeAll(async () => {
    await applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"));
  });

  it("exists without BYPASSRLS, superuser rights or role memberships", async () => {
    const role = await withPostgresClient(databaseUrl, async (client) => {
      const attributes = await client.query<{
        rolcanlogin: boolean;
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
      }>(
        `SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
         FROM pg_roles
         WHERE rolname = 'stockroom_connector'`,
      );
      const memberships = await client.query<{ role: string }>(
        `SELECT granted.rolname AS role
         FROM pg_auth_members membership
         JOIN pg_roles granted ON granted.oid = membership.roleid
         JOIN pg_roles member ON member.oid = membership.member
         WHERE member.rolname = 'stockroom_connector'
         ORDER BY granted.rolname`,
      );
      return {
        attributes: attributes.rows[0],
        memberships: memberships.rows.map((row) => row.role),
      };
    });

    expect(role.attributes).toEqual({
      rolcanlogin: true,
      rolbypassrls: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
    expect(role.memberships).toEqual([]);
  });

  it("reads and writes business rows but cannot change the schema or read migration bookkeeping", async () => {
    const outcome = await withPostgresClient(databaseUrl, async (client) => {
      await client.query("BEGIN");
      await client.query("SET ROLE stockroom_connector");
      try {
        const noTenantOrders = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM public.orders
           WHERE org_id = 'demo-stockroom'`,
        );
        const noTenantFlatSales = await client.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM staging.flat_sales",
        );
        await client.query("SELECT set_config('app.tenant_id', $1, true)", ["demo-stockroom"]);
        const visibleOrders = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM public.orders WHERE org_id = 'demo-stockroom'`,
        );
        const visibleFlatSales = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM staging.flat_sales WHERE org_id = 'demo-stockroom'`,
        );

        const denial = async (statement: string): Promise<string> => {
          await client.query("SAVEPOINT expected_denial");
          try {
            await client.query(statement);
            return "allowed";
          } catch (error) {
            return typeof error === "object" && error !== null && "code" in error
              ? String(error.code)
              : "unknown";
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT expected_denial");
          }
        };

        const truncate = await denial("TRUNCATE public.orders");
        const create = await denial(
          "CREATE TABLE public.connector_should_not_create (id integer)",
        );
        const drop = await denial("DROP TABLE public.orders");
        const migrations = await denial("SELECT * FROM public.schema_migrations");
        const otherStaging = await denial("SELECT * FROM staging.sales_2nf_orders");

        await client.query("SAVEPOINT connector_write");
        const category = await client.query<{ category_id: string }>(
          `INSERT INTO public.categories (org_id, name)
           VALUES ('demo-stockroom', 'Connector Test category')
           RETURNING category_id::text`,
        );
        const product = await client.query<{ product_id: string }>(
          `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
           VALUES ('demo-stockroom', $1, 'Connector Test product', 1.25)
           RETURNING product_id::text`,
          [category.rows[0]?.category_id],
        );
        const customer = await client.query<{ customer_id: string }>(
          `INSERT INTO public.customers (org_id, name, email, city)
           VALUES ('demo-stockroom', 'Connector Test customer', 'test@connector.example', 'Test city')
           RETURNING customer_id::text`,
        );
        const order = await client.query<{ order_id: string }>(
          `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
           VALUES ('demo-stockroom', $1, 'CT-1', CURRENT_DATE, 'pending')
           RETURNING order_id::text`,
          [customer.rows[0]?.customer_id],
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
           VALUES ('demo-stockroom', $1, 1, $2, 2, 1.25)`,
          [order.rows[0]?.order_id, product.rows[0]?.product_id],
        );
        const total = await client.query<{ total: string }>(
          `SELECT sum(item.quantity * item.unit_price_at_sale)::numeric(12,2)::text AS total
           FROM public.order_items item
           JOIN public.orders order_header
             ON (order_header.org_id, order_header.order_id) = (item.org_id, item.order_id)
           WHERE item.org_id = 'demo-stockroom' AND order_header.order_number = 'CT-1'`,
        );
        await client.query("ROLLBACK TO SAVEPOINT connector_write");

        return {
          noTenantOrders: noTenantOrders.rows[0]?.count,
          noTenantFlatSales: noTenantFlatSales.rows[0]?.count,
          visibleOrders: visibleOrders.rows[0]?.count,
          visibleFlatSales: visibleFlatSales.rows[0]?.count,
          truncate,
          create,
          drop,
          migrations,
          otherStaging,
          total: total.rows[0]?.total,
        };
      } finally {
        await client.query("ROLLBACK");
      }
    });

    expect(outcome.noTenantOrders).toBe("0");
    expect(outcome.noTenantFlatSales).toBe("0");
    expect(outcome.visibleOrders).toBe("21");
    expect(Number(outcome.visibleFlatSales)).toBeGreaterThan(0);
    expect(outcome.truncate).toBe("42501");
    expect(outcome.create).toBe("42501");
    expect(outcome.drop).toBe("42501");
    expect(outcome.migrations).toBe("42501");
    expect(outcome.otherStaging).toBe("42501");
    expect(outcome.total).toBe("2.50");
  });
});

describe("the tenant router", () => {
  // Clean databases of their own: the migration-runner tests above record
  // fixture migrations in `step15_test`, and the ledger comparison must see
  // only the committed files.
  const sharedDatabaseName = "step15_router_shared";
  const enterpriseDatabaseName = "step15_router_enterprise";
  const connectorPassword = "step15-connector-only";
  let sharedUrl: string;
  let enterpriseUrl: string;
  let connectorSharedUrl: string;
  let connectorEnterpriseUrl: string;
  let routerEnv: Env;

  function withCredentials(
    connectionString: string,
    user: string,
    password: string,
  ): string {
    const url = new URL(connectionString);
    url.username = user;
    url.password = password;
    return url.toString();
  }

  function databaseUrlFor(name: string): string {
    const url = new URL(databaseUrl);
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function seedCustomer(
    url: string,
    orgId: string,
    name: string,
  ): Promise<void> {
    await withPostgresClient(url, (client) =>
      forTenant(client, { orgId }, async (transaction) => {
        await transaction.query(
          "INSERT INTO public.customers (org_id, name) VALUES ($1, $2)",
          [orgId, name],
        );
      }),
    );
  }

  async function setRoute(
    orgId: string,
    tier: string,
    databaseKey: string,
  ): Promise<void> {
    await withPostgresClient(sharedUrl, (client) =>
      forTenant(client, { orgId }, async (transaction) => {
        await transaction.query(
          `INSERT INTO public.tenants (org_id, tier, database_key)
           VALUES ($1, $2, $3)
           ON CONFLICT (org_id) DO UPDATE
             SET tier = EXCLUDED.tier,
                 database_key = EXCLUDED.database_key,
                 updated_at = now()`,
          [orgId, tier, databaseKey],
        );
      }),
    );
  }

  async function firstCustomerName(orgId: string): Promise<string | undefined> {
    return withTenantDatabase(routerEnv, { orgId }, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        "SELECT name FROM public.customers ORDER BY customer_id LIMIT 1",
      );
      return rows[0]?.name;
    });
  }

  beforeAll(async () => {
    await withPostgresClient(databaseUrl, async (client) => {
      // The Worker connects as the connector, so the router test does too; a
      // superuser would bypass every row-level security policy.
      await client.query(
        `ALTER ROLE stockroom_connector PASSWORD '${connectorPassword}'`,
      );
      await client.query(`CREATE DATABASE ${sharedDatabaseName}`);
      await client.query(`CREATE DATABASE ${enterpriseDatabaseName}`);
    });

    sharedUrl = databaseUrlFor(sharedDatabaseName);
    enterpriseUrl = databaseUrlFor(enterpriseDatabaseName);
    await applyMigrations(sharedUrl, resolve(process.cwd(), "db/migrations"));
    await applyMigrations(enterpriseUrl, resolve(process.cwd(), "db/migrations"));

    connectorSharedUrl = withCredentials(
      sharedUrl,
      "stockroom_connector",
      connectorPassword,
    );
    connectorEnterpriseUrl = withCredentials(
      enterpriseUrl,
      "stockroom_connector",
      connectorPassword,
    );
    routerEnv = {
      HYPERDRIVE: { connectionString: connectorSharedUrl },
      HYPERDRIVE_ENTERPRISE: { connectionString: connectorEnterpriseUrl },
    } as unknown as Env;
  });

  it("sends a shared-tier company to the shared database", async () => {
    const orgId = "router-shared";
    await seedCustomer(sharedUrl, orgId, "Shared database customer");

    await expect(resolveTenantRoute(routerEnv, { orgId })).resolves.toEqual({
      tier: "shared",
      databaseKey: "shared",
    });
    await expect(firstCustomerName(orgId)).resolves.toBe(
      "Shared database customer",
    );
  });

  it("sends a dedicated company to its own database", async () => {
    const orgId = "router-dedicated";
    await setRoute(orgId, "dedicated", "enterprise");
    await seedCustomer(enterpriseUrl, orgId, "Enterprise database customer");

    // The shared database has no rows for this company; the dedicated one does.
    const sharedCount = await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId }, async (transaction) => {
        const { rows } = await transaction.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM public.customers",
        );
        return rows[0]?.count;
      }),
    );
    expect(sharedCount).toBe("0");
    await expect(firstCustomerName(orgId)).resolves.toBe(
      "Enterprise database customer",
    );
  });

  it("uses the shared database when a company has no registry row", async () => {
    const orgId = "router-unregistered";
    await seedCustomer(sharedUrl, orgId, "Default tier customer");

    await expect(firstCustomerName(orgId)).resolves.toBe(
      "Default tier customer",
    );
  });

  it("stops when a registry row names an unknown database", async () => {
    const orgId = "router-unknown-database";
    await setRoute(orgId, "dedicated", "missing_database");

    await expect(
      withTenantDatabase(routerEnv, { orgId }, async () => "never"),
    ).rejects.toThrow(/Unknown tenant database key/);
  });

  it("rejects a shared-tier row that names a dedicated database", async () => {
    await expect(
      setRoute("router-contradiction", "shared", "enterprise"),
    ).rejects.toThrow();
  });

  it("applies the same migrations to every tenant database", async () => {
    const applied = await migrateAll(
      [
        { name: "shared", connectionString: sharedUrl },
        { name: "enterprise", connectionString: enterpriseUrl },
      ],
      "router-migrations",
    );

    expect(applied.get("shared")).toEqual([]);
    expect(applied.get("enterprise")).toEqual([]);
    const sharedLedger = await listAppliedMigrations(sharedUrl);
    const enterpriseLedger = await listAppliedMigrations(enterpriseUrl);
    expect(enterpriseLedger).toEqual(sharedLedger);
    expect(sharedLedger).toContain("009_tenants.sql");
  });

  it("fails when two migration ledgers differ", () => {
    expect(() =>
      assertSameMigrations([
        { name: "shared", versions: ["001_a.sql", "002_b.sql"] },
        { name: "enterprise", versions: ["001_a.sql"] },
      ]),
    ).toThrow(/Missing: 002_b.sql/);
  });
});
