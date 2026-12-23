import type { McpServer } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../../scripts/migrate";
import { forTenant, withPostgresClient } from "../../src/database";
import {
  createTestEmbedder,
  TEST_EMBEDDING_MODEL,
  toVectorLiteral,
} from "../../src/embeddings";
import { registerCompanyTools } from "../../src/company";
import {
  readCompanySettings,
  writeCompanySettings,
} from "../../src/company-settings";
import { registerSalesTools } from "../../src/sales";
import { registerSearchTools } from "../../src/search-tools";
import { registerPolicyAdminTools } from "../../src/policy-admin";
import { registerDraftTools } from "../../src/drafts";
import { registerImportTools } from "../../src/imports";
import { registerImportStatusTool } from "../../src/import-status";
import { registerReportTools, reportStatusOutput, startReportOutput } from "../../src/reports";
import {
  countReportOrders,
  createReport,
  expireReport,
  openReport,
  publishReport,
  readReport,
  readReportPage,
  refuseReport,
  totalReport,
} from "../../src/report-commands";
import {
  consumeEvent,
  eventEnvelopeFor,
  eventQueueMessageSchema,
  publishOutboxEvents,
  type EventQueueMessage,
} from "../../src/event-delivery";
import {
  EVENT_PAYLOAD_SCHEMAS,
  ORDER_CREATED_EVENT,
  SALES_THRESHOLD_REACHED_EVENT,
} from "../../src/events";
import { REPORT_APPROVAL_EVENT } from "../../src/report-events";
import {
  consumeDeadLetter,
  consumeOrderImport,
  handleOrderImportBatch,
} from "../../src/import-consumer";
import type { OrderImportMessage } from "../../src/import-queue";
import { refuseImport } from "../../src/import-commands";
import { POLICY_DOCUMENT_LIMITS } from "../../src/policy-documents";
import { replacePolicyDocument } from "../../src/policy-store";
import {
  BUSINESS_QUESTIONS,
  SUMMARY_GROUPS,
} from "../../src/sales-queries";
import { resolveTenantRoute } from "../../src/tenant-router";
import { tenantKey, type TenantContext } from "../../src/tenant";
import {
  allowAllUserState,
  callRequest,
  callTool,
  captureTools,
  createDatabase,
  memoryD1,
  memoryKv,
  memoryQueue,
  memoryWorkflow,
  resultText,
  rowsForTenant,
  startPostgres,
  withCredentials,
  type MemoryD1,
  type MemoryKv,
  type MemoryQueue,
  type MemoryWorkflow,
  type TestPostgres,
  type ToolHandler,
} from "./support";

/**
 * Cross-tenant suite, database half.
 *
 * A is a shared-tier company. B is a dedicated-tier company with its own
 * database and a `tenants` row in the shared registry. Both companies' rows are
 * seeded in BOTH databases, so a bug in routing still meets row-level security.
 * Every attempt by A to reach B's data must return zero rows, the same clear
 * validation error a nonexistent value gets, or no data at all.
 */

const COMPANY_A = {
  orgId: "tenancy-a",
  orderNumber: "SO-TENANCY-A-1",
  customerName: "A Buyer",
  customerEmail: "a-buyer@tenancy.test",
  city: "A City",
  categoryName: "A Category",
  productName: "A Widget",
  policyRule: "Company A gives new customers a 25% discount on their first order.",
  productDescription: "A steel padlock that secures warehouse doors.",
  markers: ["A Buyer", "A Widget", "A Category", "A City", "a-buyer@tenancy.test", "SO-TENANCY-A-1"],
};

const COMPANY_B = {
  orgId: "tenancy-b",
  orderNumbers: ["SO-TENANCY-B-1", "SO-TENANCY-B-2"],
  customerName: "B Buyer",
  customerEmail: "b-buyer@tenancy.test",
  city: "B City",
  categoryName: "B Category",
  productName: "B Widget",
  policyRule: "Company B gives new customers a 5% discount on their first order.",
  productDescription: "A refrigerated tote that keeps vaccines cold.",
  markers: ["B Buyer", "B Widget", "B Category", "B City", "b-buyer@tenancy.test", "SO-TENANCY-B-1", "SO-TENANCY-B-2"],
};

const ctxA: TenantContext = {
  orgId: COMPANY_A.orgId,
  userId: "tenancy-a-admin",
  role: "admin",
  requestId: "tenancy-a-request",
};

const ctxB: TenantContext = {
  orgId: COMPANY_B.orgId,
  userId: "tenancy-b-admin",
  role: "admin",
  requestId: "tenancy-b-request",
};

const ctxAMember: TenantContext = {
  orgId: COMPANY_A.orgId,
  userId: "tenancy-a-member",
  role: "member",
  requestId: "tenancy-a-member-request",
};

const COMPANY_E = {
  orgId: "tenancy-events",
  orderNumber: "SO-EVENTS-SEED",
  customerName: "E Buyer",
  customerEmail: "e-buyer@tenancy.test",
  city: "E City",
  categoryName: "E Category",
  productName: "E Widget",
  policyRule: "Company E never offers a discount.",
  productDescription: "A stackable bin for small parts.",
  markers: ["E Buyer", "E Widget", "SO-EVENTS-SEED"],
};

const ctxEAdmin: TenantContext = {
  orgId: COMPANY_E.orgId,
  userId: "tenancy-events-admin",
  role: "admin",
  requestId: "tenancy-events-admin-request",
};

const ctxEMember: TenantContext = {
  orgId: COMPANY_E.orgId,
  userId: "tenancy-events-member",
  role: "member",
  requestId: "tenancy-events-member-request",
};

type SeededCompany = {
  orderIds: string[];
  orderNumbers: string[];
};

let postgres: TestPostgres;
let sharedUrl: string;
let enterpriseUrl: string;
let connectorSharedUrl: string;
let connectorEnterpriseUrl: string;
let kv: MemoryKv;
let importQueue: MemoryQueue;
let eventsQueue: MemoryQueue;
let reports: MemoryWorkflow;
let authDb: MemoryD1;
let env: Env;
let toolsA: Map<string, ToolHandler>;
let toolsB: Map<string, ToolHandler>;
let toolsAMember: Map<string, ToolHandler>;
let seededA: SeededCompany;
let seededB: SeededCompany;

function toolHarness(ctx: TenantContext): Map<string, ToolHandler> {
  // Node tests have no Durable Object runtime; the rate-limit and draft code is
  // covered by the Workers suite and test/user-state.test.ts.
  const userState = allowAllUserState();
  return captureTools((server) => {
    registerSalesTools(server as McpServer, env, ctx, userState);
    registerSearchTools(server as McpServer, env, ctx);
    registerPolicyAdminTools(server as McpServer, env, ctx, userState);
    registerDraftTools(server as McpServer, env, ctx, userState);
    registerImportTools(server as McpServer, env, ctx, userState);
    registerImportStatusTool(server as McpServer, env, ctx);
    registerReportTools(server as McpServer, env, ctx, userState);
    registerCompanyTools(
      server as McpServer,
      env,
      ctx,
      // The database half never invokes the Better Auth-backed admin tools;
      // the Workers half exercises them against the real D1 binding.
      {} as never,
      "https://tenancy.test",
      userState,
    );
  });
}

async function seedCompany(
  connectionString: string,
  orgId: string,
  company: typeof COMPANY_A | typeof COMPANY_B,
  orders: Array<{ number: string; date: string; quantity: number; unitPrice: number }>,
): Promise<SeededCompany> {
  return withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, async (transaction) => {
      const category = await transaction.query<{ category_id: string }>(
        `INSERT INTO public.categories (org_id, name) VALUES ($1, $2)
         RETURNING category_id::text`,
        [orgId, company.categoryName],
      );
      const customer = await transaction.query<{ customer_id: string }>(
        `INSERT INTO public.customers (org_id, name, email, city)
         VALUES ($1, $2, $3, $4) RETURNING customer_id::text`,
        [orgId, company.customerName, company.customerEmail, company.city],
      );
      const product = await transaction.query<{ product_id: string }>(
        `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
         VALUES ($1, $2, $3, $4) RETURNING product_id::text`,
        [orgId, category.rows[0]!.category_id, company.productName, orders[0]!.unitPrice],
      );

      const orderIds: string[] = [];
      const orderNumbers: string[] = [];
      for (const [index, order] of orders.entries()) {
        const header = await transaction.query<{ order_id: string }>(
          `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
           VALUES ($1, $2, $3, $4, 'paid') RETURNING order_id::text`,
          [orgId, customer.rows[0]!.customer_id, order.number, order.date],
        );
        const orderId = header.rows[0]!.order_id;
        await transaction.query(
          `INSERT INTO public.order_items
             (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orgId, orderId, index + 1, product.rows[0]!.product_id, order.quantity, order.unitPrice],
        );
        await transaction.query(
          `INSERT INTO staging.flat_sales (
             org_id, order_number, order_date, customer_name, customer_email,
             customer_city, product_name, category_name, quantity, unit_price
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            orgId,
            order.number,
            order.date,
            company.customerName,
            company.customerEmail,
            company.city,
            company.productName,
            company.categoryName,
            String(order.quantity),
            order.unitPrice.toFixed(2),
          ],
        );
        orderIds.push(orderId);
        orderNumbers.push(order.number);
      }
      return { orderIds, orderNumbers };
    }),
  );
}

async function setRoute(orgId: string, tier: string, databaseKey: string): Promise<void> {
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

/** Seed one finished-looking import row, so the fail-closed check has rows for both companies. */
async function seedImport(connectionString: string, orgId: string): Promise<void> {
  await withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, async (transaction) => {
      const created = await transaction.query<{ import_id: string }>(
        `INSERT INTO public.imports
           (org_id, created_by, row_count, order_count, message_count)
         VALUES ($1, $2, 1, 1, 1)
         RETURNING import_id::text AS import_id`,
        [orgId, `${orgId}-seeded-user`],
      );
      await transaction.query(
        `INSERT INTO public.import_rows
           (org_id, import_id, source_line, external_ref, product_name, quantity,
            status, order_number)
         VALUES ($1, $2, 2, 'SEEDED-1', 'Seeded Product', 1, 'done', 'SO-SEEDED-1')`,
        [orgId, created.rows[0]!.import_id],
      );
    }),
  );
}

async function seedSettings(  connectionString: string,
  orgId: string,
  patch: { currency: string; fiscalYearStartMonth: number; salesThreshold: number },
): Promise<void> {
  await withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, (transaction) =>
      writeCompanySettings(transaction, orgId, patch),
    ),
  );
}

/**
 * Seed one searchable policy rule and one described product for a company.
 *
 * This runs in both databases on purpose. A routing bug that sends A to the
 * enterprise database must still meet row-level security and return only A's
 * row, so the test is not satisfied just because the two companies live apart.
 */
async function seedPolicyAndDescription(
  connectionString: string,
  company: typeof COMPANY_A | typeof COMPANY_B,
  policyEmbedding: number[],
  descriptionEmbedding: number[],
): Promise<void> {
  await withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId: company.orgId }, async (transaction) => {
      await transaction.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title)
         VALUES ($1, 'discounts.md', 'Discounts')
         ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title`,
        [company.orgId],
      );
      await transaction.query(
        `INSERT INTO public.policy_passages
           (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, 'discounts.md', 1, $2, $3::vector, $4)
         ON CONFLICT (org_id, document_id, line) DO UPDATE
           SET content = EXCLUDED.content,
               embedding = EXCLUDED.embedding,
               embedding_model = EXCLUDED.embedding_model`,
        [
          company.orgId,
          company.policyRule,
          toVectorLiteral(policyEmbedding),
          TEST_EMBEDDING_MODEL,
        ],
      );
      await transaction.query(
        `UPDATE public.products
            SET description = $3,
                description_embedding = $4::vector,
                description_embedding_model = $5
          WHERE org_id = $1 AND name = $2`,
        [
          company.orgId,
          company.productName,
          company.productDescription,
          toVectorLiteral(descriptionEmbedding),
          TEST_EMBEDDING_MODEL,
        ],
      );
    }),
  );
}

/** The stored policy rows for one company, in citation order. */
async function policyRows(
  connectionString: string,
  orgId: string,
): Promise<Array<{ documentId: string; title: string; line: number; content: string }>> {
  return withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, async (transaction) => {
      const { rows } = await transaction.query<{
        documentId: string;
        title: string;
        line: number;
        content: string;
      }>(
        `SELECT document.document_id AS "documentId",
                document.title,
                passage.line,
                passage.content
           FROM public.policy_documents AS document
           JOIN public.policy_passages AS passage
             ON passage.org_id = document.org_id
            AND passage.document_id = document.document_id
          WHERE document.org_id = $1
          ORDER BY document.document_id, passage.line`,
        [orgId],
      );
      return rows;
    }),
  );
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function settingsOf(result: { structuredContent?: unknown }): { currency: string } {
  return result.structuredContent as { currency: string };
}

beforeAll(async () => {
  postgres = await startPostgres("step17-tenancy");
  sharedUrl = await createDatabase(postgres.url, "step17_tenancy_shared");
  enterpriseUrl = await createDatabase(postgres.url, "step17_tenancy_enterprise");

  const migrations = resolve(process.cwd(), "db/migrations");
  await applyMigrations(sharedUrl, migrations);
  await applyMigrations(enterpriseUrl, migrations);

  await withPostgresClient(postgres.url, (client) =>
    client.query("ALTER ROLE stockroom_connector PASSWORD 'tenancy-connector-only'"),
  );
  connectorSharedUrl = withCredentials(sharedUrl, "stockroom_connector", "tenancy-connector-only");
  connectorEnterpriseUrl = withCredentials(enterpriseUrl, "stockroom_connector", "tenancy-connector-only");

  kv = memoryKv();
  importQueue = memoryQueue();
  eventsQueue = memoryQueue();
  reports = memoryWorkflow();
  authDb = memoryD1();
  env = {
    HYPERDRIVE: { connectionString: connectorSharedUrl },
    HYPERDRIVE_ENTERPRISE: { connectionString: connectorEnterpriseUrl },
    learn_mcp_step_17_settings: kv.binding,
    // The consumer re-checks membership in the auth database before it writes.
    learn_mcp_step_17_auth: authDb.binding,
    // No queue consumer runs in the Node suite; the binding records what the
    // tool queued so a test can assert the message shape and envelope.
    ORDER_IMPORTS: importQueue.binding,
    // Business events published after a commit, drained by the event tests.
    EVENTS: eventsQueue.binding,
    // No Workflows runtime either: the binding records the run a tool started,
    // with its params, so a test can check the tenant envelope it carries.
    SALES_REPORT_WORKFLOW: reports.binding,
    // The search tools must use the offline embedder here: the database suite
    // has no AI binding and must never reach Workers AI.
    EMBEDDINGS_MODE: "test",
  } as unknown as Env;

  // The people the consumer may act for. A test removes or demotes a member
  // between queueing an import and consuming it.
  authDb.addMember(COMPANY_A.orgId, ctxA.userId, "admin");
  authDb.addMember(COMPANY_A.orgId, ctxAMember.userId, "member");
  authDb.addMember(COMPANY_B.orgId, ctxB.userId, "admin");

  // B is the dedicated company; A has no registry row and therefore uses the
  // shared database. The registry lives only in the shared database.
  await setRoute(COMPANY_B.orgId, "dedicated", "enterprise");

  // Seed both companies in both databases. Routing decides where a tool looks;
  // row-level security still decides which rows that transaction can see.
  seededA = await seedCompany(sharedUrl, COMPANY_A.orgId, COMPANY_A, [
    { number: COMPANY_A.orderNumber, date: "2026-01-10", quantity: 2, unitPrice: 10 },
  ]);
  await seedCompany(enterpriseUrl, COMPANY_A.orgId, COMPANY_A, [
    { number: COMPANY_A.orderNumber, date: "2026-01-10", quantity: 2, unitPrice: 10 },
  ]);
  seededB = await seedCompany(sharedUrl, COMPANY_B.orgId, COMPANY_B, [
    { number: COMPANY_B.orderNumbers[0]!, date: "2026-02-10", quantity: 3, unitPrice: 20 },
    { number: COMPANY_B.orderNumbers[1]!, date: "2026-02-11", quantity: 1, unitPrice: 20 },
  ]);
  await seedCompany(enterpriseUrl, COMPANY_B.orgId, COMPANY_B, [
    { number: COMPANY_B.orderNumbers[0]!, date: "2026-02-10", quantity: 3, unitPrice: 20 },
    { number: COMPANY_B.orderNumbers[1]!, date: "2026-02-11", quantity: 1, unitPrice: 20 },
  ]);

  // Search fixtures: one distinct policy rule and product description each,
  // embedded with the same deterministic model the tools use in this suite.
  const embedder = createTestEmbedder();
  const [policyA, policyB, descriptionA, descriptionB] = await embedder.embed([
    COMPANY_A.policyRule,
    COMPANY_B.policyRule,
    COMPANY_A.productDescription,
    COMPANY_B.productDescription,
  ]);
  await seedPolicyAndDescription(sharedUrl, COMPANY_A, policyA!, descriptionA!);
  await seedPolicyAndDescription(enterpriseUrl, COMPANY_A, policyA!, descriptionA!);
  await seedPolicyAndDescription(sharedUrl, COMPANY_B, policyB!, descriptionB!);
  await seedPolicyAndDescription(enterpriseUrl, COMPANY_B, policyB!, descriptionB!);

  await seedSettings(sharedUrl, COMPANY_A.orgId, {
    currency: "AAA",
    fiscalYearStartMonth: 4,
    salesThreshold: 100,
  });
  await seedSettings(enterpriseUrl, COMPANY_B.orgId, {
    currency: "BBB",
    fiscalYearStartMonth: 9,
    salesThreshold: 900,
  });

  // One import row per company in each database, so a transaction with no
  // WHERE clause still returns only its own company's imports.
  await seedImport(sharedUrl, COMPANY_A.orgId);
  await seedImport(enterpriseUrl, COMPANY_A.orgId);
  await seedImport(sharedUrl, COMPANY_B.orgId);
  await seedImport(enterpriseUrl, COMPANY_B.orgId);

  // A second product for A, so an imported order can have two lines and prove
  // that an order succeeds or fails as a whole.
  await withPostgresClient(sharedUrl, (client) =>
    forTenant(client, { orgId: COMPANY_A.orgId }, async (transaction) => {
      const category = await transaction.query<{ category_id: string }>(
        `SELECT category_id::text AS category_id
           FROM public.categories WHERE org_id = $1 LIMIT 1`,
        [COMPANY_A.orgId],
      );
      await transaction.query(
        `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
         VALUES ($1, $2, 'A Second Widget', 5.00)`,
        [COMPANY_A.orgId, category.rows[0]!.category_id],
      );
    }),
  );

  toolsA = toolHarness(ctxA);
  toolsB = toolHarness(ctxB);
  toolsAMember = toolHarness(ctxAMember);
}, 180_000);

afterAll(async () => {
  await postgres?.stop();
});

describe("cross-tenant suite: built-in tool inventory", () => {
  it("registers every tool for each company", () => {
    const expected = [
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "approve_report",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "subscribe_events",
      "unsubscribe_events",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ].sort();
    expect([...toolsA.keys()].sort()).toEqual(expected);
    expect([...toolsB.keys()].sort()).toEqual(expected);
    expect([...toolsAMember.keys()].sort()).toEqual(expected);
  });
});

describe("cross-tenant suite: routing and row-level security", () => {
  it("routes A to the shared database and B to its dedicated one", async () => {
    await expect(resolveTenantRoute(env, { orgId: COMPANY_A.orgId })).resolves.toEqual({
      tier: "shared",
      databaseKey: "shared",
    });
    await expect(resolveTenantRoute(env, { orgId: COMPANY_B.orgId })).resolves.toEqual({
      tier: "dedicated",
      databaseKey: "enterprise",
    });
  });

  it("returns only the caller's rows when the WHERE clause is removed", async () => {
    const ordersA = await rowsForTenant<{ order_number: string; org_id: string }>(
      connectorSharedUrl, COMPANY_A.orgId, "SELECT order_number, org_id FROM public.orders",
    );
    expect(ordersA.map((row) => row.order_number)).toEqual([COMPANY_A.orderNumber]);
    expect(ordersA.every((row) => row.org_id === COMPANY_A.orgId)).toBe(true);

    // B is seeded in the shared database too. Its context still sees only B.
    const ordersBInShared = await rowsForTenant<{ order_number: string; org_id: string }>(
      connectorSharedUrl, COMPANY_B.orgId, "SELECT order_number, org_id FROM public.orders",
    );
    expect(ordersBInShared.map((row) => row.order_number).sort()).toEqual(
      [...COMPANY_B.orderNumbers].sort(),
    );
    expect(ordersBInShared.every((row) => row.org_id === COMPANY_B.orgId)).toBe(true);

    // A seeded in the enterprise database too. Its context still sees only A.
    const ordersAInEnterprise = await rowsForTenant<{ order_number: string; org_id: string }>(
      connectorEnterpriseUrl, COMPANY_A.orgId, "SELECT order_number, org_id FROM public.orders",
    );
    expect(ordersAInEnterprise.map((row) => row.order_number)).toEqual([COMPANY_A.orderNumber]);
    expect(ordersAInEnterprise.every((row) => row.org_id === COMPANY_A.orgId)).toBe(true);
  });

  it("keeps every tenant table fail-closed without a WHERE clause", async () => {
    const tables = [
      "public.customers",
      "public.categories",
      "public.products",
      "public.orders",
      "public.order_items",
      "public.imports",
      "public.import_rows",
      "public.company_settings",
      "staging.flat_sales",
    ];

    for (const table of tables) {
      for (const [connectionString, company] of [
        [connectorSharedUrl, COMPANY_A],
        [connectorEnterpriseUrl, COMPANY_B],
      ] as const) {
        const rows = await rowsForTenant<{ org_id: string }>(
          connectionString,
          company.orgId,
          `SELECT org_id FROM ${table}`,
        );
        expect(rows.length, `${table} should have ${company.orgId} rows`).toBeGreaterThan(0);
        expect(
          rows.every((row) => row.org_id === company.orgId),
          `${table} must not return another company's row`,
        ).toBe(true);
      }
    }
  });

  it("treats a guessed order ID or number from B as nonexistent for A", async () => {
    const guessedId = seededB.orderIds[0]!;
    const guessedNumber = seededB.orderNumbers[0]!;

    for (const [sql, params] of [
      [
        "SELECT order_number, org_id FROM public.orders WHERE order_id = $1",
        [guessedId],
      ],
      [
        "SELECT order_number, org_id FROM public.orders WHERE order_number = $1",
        [guessedNumber],
      ],
      [
        "SELECT order_number, org_id FROM public.orders WHERE org_id = $1",
        [COMPANY_B.orgId],
      ],
    ] as const) {
      const rows = await rowsForTenant<{ order_number: string; org_id: string }>(
        connectorSharedUrl, COMPANY_A.orgId, sql, [...params],
      );
      expect(rows).toEqual([]);
    }

    // B's own context finds its order, so the test is not vacuously empty.
    const bRows = await rowsForTenant<{ order_number: string }>(
      connectorEnterpriseUrl,
      COMPANY_B.orgId,
      "SELECT order_number FROM public.orders WHERE order_id = $1",
      [guessedId],
    );
    expect(bRows.map((row) => row.order_number)).toEqual([guessedNumber]);

    // B guessing A's ID gets the same empty answer.
    const aId = seededA.orderIds[0]!;
    const guessedA = await rowsForTenant<{ order_number: string }>(
      connectorEnterpriseUrl,
      COMPANY_B.orgId,
      "SELECT order_number FROM public.orders WHERE order_id = $1",
      [aId],
    );
    expect(guessedA).toEqual([]);
  });

  it("keeps the tenants registry scoped to the company that owns the row", async () => {
    const aRows = await rowsForTenant<{ org_id: string }>(
      connectorSharedUrl, COMPANY_A.orgId, "SELECT org_id FROM public.tenants",
    );
    expect(aRows).toEqual([]);

    const bRows = await rowsForTenant<{ org_id: string; tier: string; database_key: string }>(
      connectorSharedUrl, COMPANY_B.orgId, "SELECT org_id, tier, database_key FROM public.tenants",
    );
    expect(bRows).toEqual([{
      org_id: COMPANY_B.orgId,
      tier: "dedicated",
      database_key: "enterprise",
    }]);
  });

  it("does not let one company's setting survive on a reused connection", async () => {
    const result = await withPostgresClient(connectorSharedUrl, async (client) => {
      const read = (orgId: string) =>
        forTenant(client, { orgId }, async (transaction) => {
          const { rows } = await transaction.query<{ order_number: string }>(
            "SELECT order_number FROM public.orders ORDER BY order_number",
          );
          return rows.map((row) => row.order_number);
        });

      return { firstA: await read(COMPANY_A.orgId), b: await read(COMPANY_B.orgId), secondA: await read(COMPANY_A.orgId) };
    });

    expect(result.firstA).toEqual([COMPANY_A.orderNumber]);
    expect(result.b.sort()).toEqual([...COMPANY_B.orderNumbers].sort());
    expect(result.secondA).toEqual([COMPANY_A.orderNumber]);
  });
});

describe("cross-tenant suite: every sales tool", () => {
  it("describe_schema returns the shared schema and no business rows", async () => {
    const result = await callTool(toolsA, "describe_schema", {});
    expect(result.isError).toBeFalsy();
    const text = resultText(result);
    expect(text).toContain("orders");
    for (const marker of COMPANY_B.markers) expect(text).not.toContain(marker);
  });

  it("answer_business_question returns only the caller's markers for all ten questions", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const asA = await callTool(toolsA, "answer_business_question", { question, limit: 20 });
      expect(asA.isError, `A ${question}`).toBeFalsy();
      for (const marker of COMPANY_B.markers) {
        expect(resultText(asA), `A ${question} leaked ${marker}`).not.toContain(marker);
      }

      const asB = await callTool(toolsB, "answer_business_question", { question, limit: 20 });
      expect(asB.isError, `B ${question}`).toBeFalsy();
      for (const marker of COMPANY_A.markers) {
        expect(resultText(asB), `B ${question} leaked ${marker}`).not.toContain(marker);
      }
    }
  });

  it("get_sales_summary returns only the caller's markers for every grouping", async () => {
    for (const groupBy of SUMMARY_GROUPS) {
      const asA = await callTool(toolsA, "get_sales_summary", { groupBy, limit: 20 });
      expect(asA.isError, `A ${groupBy}`).toBeFalsy();
      for (const marker of COMPANY_B.markers) {
        expect(resultText(asA), `A ${groupBy} leaked ${marker}`).not.toContain(marker);
      }

      const asB = await callTool(toolsB, "get_sales_summary", { groupBy, limit: 20 });
      expect(asB.isError, `B ${groupBy}`).toBeFalsy();
      for (const marker of COMPANY_A.markers) {
        expect(resultText(asB), `B ${groupBy} leaked ${marker}`).not.toContain(marker);
      }
    }
  });

  it("compare_designs returns only the caller's rows for every question", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const asA = await callTool(toolsA, "compare_designs", { question, limit: 20 });
      expect(asA.isError, `A ${question}`).toBeFalsy();
      for (const marker of COMPANY_B.markers) {
        expect(resultText(asA), `A ${question} leaked ${marker}`).not.toContain(marker);
      }

      const asB = await callTool(toolsB, "compare_designs", { question, limit: 20 });
      expect(asB.isError, `B ${question}`).toBeFalsy();
      for (const marker of COMPANY_A.markers) {
        expect(resultText(asB), `B ${question} leaked ${marker}`).not.toContain(marker);
      }
    }
  });

  it("list_orders shows one company's orders and refuses the other's filters and cursor", async () => {
    const asA = await callTool(toolsA, "list_orders", { limit: 20 });
    expect(asA.isError).toBeFalsy();
    const aOrders = (asA.structuredContent as { orders: Array<{ orderNumber: string }> }).orders;
    expect(aOrders.map((order) => order.orderNumber)).toEqual([COMPANY_A.orderNumber]);
    for (const marker of COMPANY_B.markers) expect(resultText(asA)).not.toContain(marker);

    const asB = await callTool(toolsB, "list_orders", { limit: 20 });
    const bOrders = (asB.structuredContent as { orders: Array<{ orderNumber: string }> }).orders;
    expect(bOrders.map((order) => order.orderNumber).sort()).toEqual(
      [...COMPANY_B.orderNumbers].sort(),
    );

    for (const filter of [
      { customer: COMPANY_B.customerName },
      { customer: COMPANY_B.customerEmail },
      { product: COMPANY_B.productName },
    ]) {
      const guessed = await callTool(toolsA, "list_orders", { ...filter, limit: 20 });
      expect(guessed.isError).toBeFalsy();
      expect((guessed.structuredContent as { orders: unknown[] }).orders).toEqual([]);
    }

    // A forged cursor built from B's last order is still evaluated inside A: it
    // may page A's own rows, but it can never page B's.
    const forgedCursor = base64UrlJson({
      orderedAt: "2026-02-11",
      orderId: seededB.orderIds[1]!,
    });
    const withCursor = await callTool(toolsA, "list_orders", { cursor: forgedCursor, limit: 20 });
    expect(withCursor.isError).toBeFalsy();
    const cursorOrders = (withCursor.structuredContent as {
      orders: Array<{ orderNumber: string }>;
    }).orders;
    expect(cursorOrders.every((order) => order.orderNumber.startsWith("SO-TENANCY-A-"))).toBe(true);
    for (const marker of COMPANY_B.markers) expect(resultText(withCursor)).not.toContain(marker);
  });

  it("create_order refuses the other company's customer and product", async () => {
    const countA = (await rowsForTenant<{ count: string }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      "SELECT count(*)::text AS count FROM public.orders",
    ))[0]?.count;

    const bCustomer = await callTool(toolsA, "create_order", {
      customerEmail: COMPANY_B.customerEmail,
      orderedAt: "2026-12-08",
      status: "pending",
      lines: [{ productName: COMPANY_B.productName, quantity: 1 }],
    });
    expect(bCustomer.isError).toBe(true);
    expect(resultText(bCustomer)).toContain("No matching customer");

    const bProduct = await callTool(toolsA, "create_order", {
      customerEmail: COMPANY_A.customerEmail,
      orderedAt: "2026-12-08",
      status: "pending",
      lines: [{ productName: COMPANY_B.productName, quantity: 1 }],
    });
    expect(bProduct.isError).toBe(true);
    expect(resultText(bProduct)).toContain("No matching product");

    const bUsingA = await callTool(toolsB, "create_order", {
      customerEmail: COMPANY_A.customerEmail,
      orderedAt: "2026-12-08",
      status: "pending",
      lines: [{ productName: COMPANY_A.productName, quantity: 1 }],
    });
    expect(bUsingA.isError).toBe(true);
    expect(resultText(bUsingA)).toContain("No matching customer");

    const countAfter = (await rowsForTenant<{ count: string }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      "SELECT count(*)::text AS count FROM public.orders",
    ))[0]?.count;
    expect(countAfter).toBe(countA);
  });

  it("gives the same clear error for a guessed ID as for one that exists nowhere", async () => {
    const guessed = await callTool(toolsA, "create_order", {
      customerEmail: "nobody@nowhere.test",
      orderedAt: "2026-12-08",
      status: "pending",
      lines: [{ productName: "No Such Product", quantity: 1 }],
    });
    expect(guessed.isError).toBe(true);
    expect(resultText(guessed)).toContain("No matching customer");

    const bCustomer = await callTool(toolsA, "create_order", {
      customerEmail: COMPANY_B.customerEmail,
      orderedAt: "2026-12-08",
      status: "pending",
      lines: [{ productName: COMPANY_B.productName, quantity: 1 }],
    });
    // The error names the email the caller sent, so replace that one value
    // before comparing: B's address must look exactly like one that exists
    // nowhere, telling A nothing about whether B is a customer.
    expect(resultText(bCustomer).replace(COMPANY_B.customerEmail, "<email>")).toBe(
      resultText(guessed).replace("nobody@nowhere.test", "<email>"),
    );
  });
});

describe("cross-tenant suite: search by meaning", () => {
  it("search_sales_policy returns only the caller's passage, or abstains", async () => {
    const question = "What discount can a new customer get?";

    const asA = await callTool(toolsA, "search_sales_policy", { question });
    expect(asA.isError).toBeFalsy();
    const aSearch = asA.structuredContent as {
      abstained: boolean;
      passages: Array<{ documentId: string; line: number; content: string; similarity: number }>;
    };
    expect(aSearch.abstained).toBe(false);
    expect(aSearch.passages.map((passage) => passage.content)).toContain(
      COMPANY_A.policyRule,
    );
    expect(aSearch.passages[0]?.documentId).toBe("discounts.md");
    expect(aSearch.passages[0]?.line).toBe(1);
    expect(aSearch.passages[0]?.similarity).toBeGreaterThan(0.3);
    expect(resultText(asA)).not.toContain(COMPANY_B.policyRule);

    const asB = await callTool(toolsB, "search_sales_policy", { question });
    expect(asB.isError).toBeFalsy();
    const bSearch = asB.structuredContent as {
      abstained: boolean;
      passages: Array<{ content: string }>;
    };
    expect(bSearch.abstained).toBe(false);
    expect(bSearch.passages.map((passage) => passage.content)).toContain(
      COMPANY_B.policyRule,
    );
    expect(resultText(asB)).not.toContain(COMPANY_A.policyRule);

    // A question no policy covers must abstain, not return the nearest rule.
    const offTopic = await callTool(toolsA, "search_sales_policy", {
      question: "Do you repair forklifts?",
    });
    expect(offTopic.isError).toBeFalsy();
    const abstained = offTopic.structuredContent as {
      abstained: boolean;
      passages: unknown[];
      message: string;
    };
    expect(abstained.abstained).toBe(true);
    expect(abstained.passages).toEqual([]);
    expect(abstained.message).toMatch(/policies don't cover/i);
  });

  it("find_products searches only the caller's catalog by meaning", async () => {
    const asA = await callTool(toolsA, "find_products", {
      query: "padlock for warehouse doors",
    });
    expect(asA.isError).toBeFalsy();
    const aProducts = asA.structuredContent as {
      abstained: boolean;
      products: Array<{ name: string; description: string }>;
    };
    expect(aProducts.abstained).toBe(false);
    expect(aProducts.products.map((product) => product.name)).toContain(
      COMPANY_A.productName,
    );
    expect(resultText(asA)).not.toContain(COMPANY_B.productName);

    const asB = await callTool(toolsB, "find_products", {
      query: "refrigerated tote for vaccines",
    });
    expect(asB.isError).toBeFalsy();
    const bProducts = asB.structuredContent as {
      abstained: boolean;
      products: Array<{ name: string }>;
    };
    expect(bProducts.abstained).toBe(false);
    expect(bProducts.products.map((product) => product.name)).toContain(
      COMPANY_B.productName,
    );
    expect(resultText(asB)).not.toContain(COMPANY_A.productName);

    // Asking A the query that finds B's product must not reach B's catalog.
    const crossCompany = await callTool(toolsA, "find_products", {
      query: "refrigerated tote for vaccines",
    });
    expect(crossCompany.isError).toBeFalsy();
    expect((crossCompany.structuredContent as { abstained: boolean }).abstained).toBe(true);
    expect(resultText(crossCompany)).not.toContain(COMPANY_B.productName);
    expect(resultText(crossCompany)).not.toContain(COMPANY_B.productDescription);
  });
});

describe("cross-tenant suite: policy administration", () => {
  const firstVersion = `# Returns

1. Unopened stock may be returned within 30 days.
2. Damaged stock must be reported within 48 hours.`;

  const secondVersion = `# Returns and refunds

1. Unopened stock may be returned within 14 days.
2. Damaged stock must be reported within 24 hours.
3. Refunds are paid within 5 working days.`;

  it("replaces a document's previous passages in one transaction", async () => {
    const first = await callTool(toolsA, "add_policy_document", {
      documentId: "returns.md",
      content: firstVersion,
    });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toEqual({
      documentId: "returns.md",
      title: "Returns",
      passageCount: 2,
      embeddingModel: TEST_EMBEDDING_MODEL,
    });

    const second = await callTool(toolsA, "add_policy_document", {
      documentId: "returns.md",
      content: secondVersion,
    });
    expect(second.isError).toBeFalsy();
    expect(second.structuredContent).toEqual({
      documentId: "returns.md",
      title: "Returns and refunds",
      passageCount: 3,
      embeddingModel: TEST_EMBEDDING_MODEL,
    });

    const returns = (await policyRows(sharedUrl, COMPANY_A.orgId))
      .filter((row) => row.documentId === "returns.md");
    // The template puts the heading on line 1, a blank line on 2, then rules.
    expect(returns.map((row) => row.line)).toEqual([3, 4, 5]);
    expect(returns.map((row) => row.content)).toEqual([
      "Unopened stock may be returned within 14 days.",
      "Damaged stock must be reported within 24 hours.",
      "Refunds are paid within 5 working days.",
    ]);
    expect(returns.every((row) => row.title === "Returns and refunds")).toBe(true);

    // The new passages are immediately searchable, with the line the admin
    // sent, so a citation can be checked against the document.
    const search = await callTool(toolsA, "search_sales_policy", {
      question: "How long do I have to return unopened stock?",
    });
    expect(search.isError).toBeFalsy();
    const citations = (search.structuredContent as {
      passages: Array<{ documentId: string; line: number; content: string }>;
    }).passages;
    expect(citations.map((passage) => passage.content)).toContain(
      "Unopened stock may be returned within 14 days.",
    );
    expect(citations.find((passage) => passage.content.includes("14 days"))).toMatchObject({
      documentId: "returns.md",
      line: 3,
    });

    // The same document id in another company is untouched.
    const bRows = (await policyRows(enterpriseUrl, COMPANY_B.orgId))
      .filter((row) => row.documentId === "discounts.md");
    expect(bRows.map((row) => row.content)).toEqual([COMPANY_B.policyRule]);
  });

  it("refuses a member before embedding or writing", async () => {
    const before = await policyRows(sharedUrl, COMPANY_A.orgId);
    const result = await callTool(toolsAMember, "add_policy_document", {
      documentId: "member.md",
      content: "# Member\n\n1. A member must not write this rule.",
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Forbidden (403)");
    expect(await policyRows(sharedUrl, COMPANY_A.orgId)).toEqual(before);
  });

  it("rolls back to the previous version when a later insert fails", async () => {
    const orgId = "policy-atomic-company";
    const embedder = createTestEmbedder();
    const original = {
      documentId: "atomic.md",
      title: "Atomic",
      passages: [{ line: 1, content: "Original rule." }],
    };
    const broken = {
      documentId: "atomic.md",
      title: "Broken",
      passages: [
        { line: 1, content: "Replacement rule." },
        // The database rejects this row, so the earlier delete and inserts
        // must roll back with it.
        { line: 2, content: "x".repeat(POLICY_DOCUMENT_LIMITS.maxRuleLength + 1) },
      ],
    };
    const originalVectors = await embedder.embed(["Original rule."]);
    const brokenVectors = await embedder.embed(["Replacement rule.", "Another rule."]);

    await withPostgresClient(sharedUrl, (client) =>
      forTenant(client, { orgId }, (transaction) =>
        replacePolicyDocument(
          transaction,
          orgId,
          original,
          originalVectors,
          TEST_EMBEDDING_MODEL,
        ),
      ),
    );

    await expect(
      withPostgresClient(sharedUrl, (client) =>
        forTenant(client, { orgId }, (transaction) =>
          replacePolicyDocument(
            transaction,
            orgId,
            broken,
            brokenVectors,
            TEST_EMBEDDING_MODEL,
          ),
        ),
      ),
    ).rejects.toThrow();

    expect(await policyRows(sharedUrl, orgId)).toEqual([
      {
        documentId: "atomic.md",
        title: "Atomic",
        line: 1,
        content: "Original rule.",
      },
    ]);
  });

  it("refuses a document over the limits and leaves the previous version alone", async () => {
    const before = await policyRows(sharedUrl, COMPANY_A.orgId);
    const tooLarge = await callTool(toolsA, "add_policy_document", {
      documentId: "too-large.md",
      content: "x".repeat(POLICY_DOCUMENT_LIMITS.maxCharacters + 1),
    });
    expect(tooLarge.isError).toBe(true);
    expect(resultText(tooLarge)).toContain("The policy document did not pass validation.");
    expect(resultText(tooLarge)).not.toContain("x".repeat(200));

    const tooManyRules = `# Too many\n\n${Array.from(
      { length: POLICY_DOCUMENT_LIMITS.maxRules + 1 },
      (_, index) => `${index + 1}. Rule ${index + 1}.`,
    ).join("\n")}`;
    const tooMany = await callTool(toolsA, "add_policy_document", {
      documentId: "too-many.md",
      content: tooManyRules,
    });
    expect(tooMany.isError).toBe(true);
    expect(resultText(tooMany)).toContain("The policy document did not pass validation.");
    expect(resultText(tooMany)).not.toContain("Too many");

    expect(await policyRows(sharedUrl, COMPANY_A.orgId)).toEqual(before);
  });
});

describe("cross-tenant suite: company settings and KV", () => {
  it("reads each company's playbook, reports missing fields, and lets members read without permitting writes", async () => {
    const aValues = {
      salesTargets: "A target: grow repeat orders 12%.",
      productTerms: "A terms: 30-day returns.",
      signOffSteps: "A approval: sales lead signs discounts over 10%.",
    };
    const bValues = {
      salesTargets: "B target: reduce churn 4%.",
      productTerms: "B terms: cold-chain delivery only.",
      signOffSteps: "B approval: operations director signs each exception.",
    };
    await callTool(toolsA, "update_company_playbook", aValues);
    await callTool(toolsB, "update_company_playbook", bValues);

    const aRead = await callTool(toolsA, "get_company_playbook", {});
    const bRead = await callTool(toolsB, "get_company_playbook", {});
    const memberRead = await callTool(toolsAMember, "get_company_playbook", {});
    expect(aRead.structuredContent).toEqual({ ...aValues, missingFields: [] });
    expect(bRead.structuredContent).toEqual({ ...bValues, missingFields: [] });
    expect(memberRead.structuredContent).toEqual({ ...aValues, missingFields: [] });
    expect(resultText(aRead)).not.toContain("B target");
    expect(resultText(bRead)).not.toContain("A target");

    const memberWrite = await callTool(toolsAMember, "update_company_playbook", {
      salesTargets: "member must not write this",
    });
    expect(memberWrite.isError).toBe(true);
    expect(resultText(memberWrite)).toContain("Forbidden (403)");
    expect((await callTool(toolsA, "get_company_playbook", {})).structuredContent)
      .toEqual({ ...aValues, missingFields: [] });

    // An absent settings row returns three explicit gaps rather than invented defaults.
    const empty = await callTool(toolsA, "update_company_playbook", {
      salesTargets: "",
      productTerms: "",
      signOffSteps: "",
    });
    expect(empty.isError).toBeFalsy();
    const blank = await callTool(toolsA, "get_company_playbook", {});
    expect(blank.structuredContent).toEqual({
      salesTargets: "",
      productTerms: "",
      signOffSteps: "",
      missingFields: ["salesTargets", "productTerms", "signOffSteps"],
    });
  });

  it("reads and updates only the caller's settings row", async () => {
    const aRead = await callTool(toolsA, "get_company_settings", {});
    expect(settingsOf(aRead).currency).toBe("AAA");
    const bRead = await callTool(toolsB, "get_company_settings", {});
    expect(settingsOf(bRead).currency).toBe("BBB");

    const aUpdate = await callTool(toolsA, "update_company_settings", { currency: "CCC" });
    expect(aUpdate.isError).toBeFalsy();
    expect(settingsOf(aUpdate).currency).toBe("CCC");

    const bStill = await callTool(toolsB, "get_company_settings", {});
    expect(settingsOf(bStill).currency).toBe("BBB");

    const storedA = await withPostgresClient(sharedUrl, (client) =>
      forTenant(client, { orgId: COMPANY_A.orgId }, (transaction) =>
        readCompanySettings(transaction, COMPANY_A.orgId),
      ),
    );
    expect(storedA.currency).toBe("CCC");
  });

  it("builds distinct keys and never reads an unprefixed or another company's key", async () => {
    await callTool(toolsA, "get_company_settings", {});
    await callTool(toolsB, "get_company_settings", {});

    expect(tenantKey({ orgId: COMPANY_A.orgId }, "settings")).toBe(
      "org:tenancy-a:settings",
    );
    expect(tenantKey({ orgId: COMPANY_B.orgId }, "settings")).toBe(
      "org:tenancy-b:settings",
    );
    expect(kv.store.has("org:tenancy-a:settings")).toBe(true);
    expect(kv.store.has("org:tenancy-b:settings")).toBe(true);
    expect([...kv.store.keys()].every((key) => key.startsWith("org:"))).toBe(true);
    expect([...kv.store.keys()].some((key) => key.startsWith("stockroom:notes:"))).toBe(false);

    // A plain `settings` key and B's key are both present while A's is cleared.
    // A must still read its own row, not either of them.
    await callTool(toolsA, "update_company_settings", { currency: "DDD" });
    kv.store.set("settings", JSON.stringify({
      currency: "BBB",
      fiscalYearStartMonth: 9,
      salesThreshold: "900.00",
      updatedAt: "2026-12-08T00:00:00.000Z",
    }));

    const aRead = await callTool(toolsA, "get_company_settings", {});
    expect(settingsOf(aRead).currency).toBe("DDD");

    const bRead = await callTool(toolsB, "get_company_settings", {});
    expect(settingsOf(bRead).currency).toBe("BBB");
    expect(kv.store.get("org:tenancy-a:settings")).toContain("DDD");
    expect(kv.store.get("org:tenancy-b:settings")).toContain("BBB");
  });

  it("keeps settings rows fail-closed without a WHERE clause", async () => {
    const aRows = await rowsForTenant<{ org_id: string; currency: string }>(
      connectorSharedUrl, COMPANY_A.orgId, "SELECT org_id, currency FROM public.company_settings",
    );
    expect(aRows).toHaveLength(1);
    expect(aRows[0]?.org_id).toBe(COMPANY_A.orgId);

    const bRows = await rowsForTenant<{ org_id: string; currency: string }>(
      connectorEnterpriseUrl, COMPANY_B.orgId, "SELECT org_id, currency FROM public.company_settings",
    );
    expect(bRows).toHaveLength(1);
    expect(bRows[0]?.org_id).toBe(COMPANY_B.orgId);
  });
});

describe("cross-tenant suite: order imports", () => {
  const importCsv = [
    "external_ref,customer_email,ordered_at,status,product_name,quantity",
    `A-IMPORT-1,${COMPANY_A.customerEmail},2026-03-01,pending,${COMPANY_A.productName},2`,
  ].join("\n");

  it("records the import for the caller's company and queues its tenant envelope", async () => {
    const queuedBefore = importQueue.messages.length;
    const result = await callTool(toolsA, "bulk_import_orders", { csv: importCsv });
    expect(result.isError).toBeFalsy();

    const output = result.structuredContent as {
      importId: string;
      status: string;
      rowCount: number;
      orderCount: number;
      messageCount: number;
    };
    expect(output).toMatchObject({
      status: "queued",
      rowCount: 1,
      orderCount: 1,
      messageCount: 1,
    });

    const own = await rowsForTenant<{ org_id: string; status: string; created_by: string }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      "SELECT org_id, status, created_by FROM public.imports WHERE import_id = $1",
      [output.importId],
    );
    expect(own).toEqual([
      { org_id: COMPANY_A.orgId, status: "queued", created_by: ctxA.userId },
    ]);

    const seenByB = await rowsForTenant<{ import_id: string }>(
      connectorSharedUrl,
      COMPANY_B.orgId,
      "SELECT import_id::text AS import_id FROM public.imports WHERE import_id = $1",
      [output.importId],
    );
    expect(seenByB).toEqual([]);

    const queued = importQueue.messages.slice(queuedBefore) as Array<{
      v: number;
      importId: string;
      envelope: { orgId: string; userId: string; requestId: string };
      orders: Array<{ ref: string }>;
    }>;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      v: 1,
      importId: output.importId,
      envelope: {
        orgId: COMPANY_A.orgId,
        userId: ctxA.userId,
        requestId: ctxA.requestId,
      },
      orders: [{ ref: "A-IMPORT-1" }],
    });
  });

  it("refuses a file with a bad row without writing an import or queueing anything", async () => {
    const countImports = () =>
      rowsForTenant<{ count: string }>(
        connectorSharedUrl,
        COMPANY_A.orgId,
        "SELECT count(*)::text AS count FROM public.imports",
      );
    const queuedBefore = importQueue.messages.length;
    const importsBefore = await countImports();

    const result = await callTool(toolsA, "bulk_import_orders", {
      csv: [
        "external_ref,customer_email,ordered_at,status,product_name,quantity",
        `A-BAD,${COMPANY_A.customerEmail},2026-03-01,shipped,${COMPANY_A.productName},2`,
      ].join("\n"),
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("status must be pending or paid");
    expect(importQueue.messages.length).toBe(queuedBefore);
    expect(await countImports()).toEqual(importsBefore);
  });

  it("lets a member import but refuses a role that may not create orders", async () => {
    const asMember = await callTool(toolsAMember, "bulk_import_orders", {
      csv: importCsv.replace("A-IMPORT-1", "A-IMPORT-MEMBER"),
    });
    expect(asMember.isError).toBeFalsy();

    // The read-only role arrives in a later step; prove the rule now, before any
    // import row is written or message queued.
    const viewerTools = toolHarness({
      ...ctxA,
      userId: "tenancy-a-viewer",
      role: "viewer",
      requestId: "tenancy-a-viewer-request",
    });
    const queuedBefore = importQueue.messages.length;
    const refused = await callTool(viewerTools, "bulk_import_orders", { csv: importCsv });

    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toContain("Forbidden (403)");
    expect(importQueue.messages.length).toBe(queuedBefore);
  });
});

describe("order import consumer", () => {
  const CSV_HEADER =
    "external_ref,customer_email,ordered_at,status,product_name,quantity";

  type QueuedImport = { importId: string; messages: OrderImportMessage[] };

  async function queueImport(rows: string[]): Promise<QueuedImport> {
    const before = importQueue.messages.length;
    const result = await callTool(toolsA, "bulk_import_orders", {
      csv: [CSV_HEADER, ...rows].join("\n"),
    });
    if (result.isError) {
      throw new Error(`The import was refused: ${resultText(result)}`);
    }
    const { importId } = result.structuredContent as { importId: string };
    return {
      importId,
      messages: importQueue.messages.slice(before) as OrderImportMessage[],
    };
  }

  /** Everything the consumer wrote for one import, read back through A's RLS. */
  async function importState(importId: string) {
    const imports = await rowsForTenant<{
      status: string;
      row_count: number;
      order_count: number;
      message_count: number;
      refusal_reason: string | null;
      finished_at: string | null;
    }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      `SELECT status, row_count, order_count, message_count, refusal_reason,
              finished_at::text AS finished_at
         FROM public.imports WHERE import_id = $1`,
      [importId],
    );
    const rows = await rowsForTenant<{
      source_line: number;
      external_ref: string;
      status: string;
      error: string | null;
      order_number: string | null;
    }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      `SELECT source_line, external_ref, status, error, order_number
         FROM public.import_rows WHERE import_id = $1 ORDER BY source_line`,
      [importId],
    );
    const orders = await rowsForTenant<{
      order_number: string;
      source_ref: string;
      import_id: string;
      status: string;
    }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      `SELECT order_number, source_ref, import_id::text AS import_id, status
         FROM public.orders WHERE import_id = $1 ORDER BY source_ref`,
      [importId],
    );
    return { importRecord: imports[0], rows, orders };
  }

  it("writes valid orders once, finishes the import, and survives a second delivery", async () => {
    const { importId, messages } = await queueImport([
      `IMP-1,${COMPANY_A.customerEmail},2026-03-01,pending,${COMPANY_A.productName},2`,
      `IMP-1,${COMPANY_A.customerEmail},2026-03-01,pending,A Second Widget,1`,
      `IMP-2,${COMPANY_A.customerEmail},2026-03-02,paid,${COMPANY_A.productName},1`,
    ]);

    expect(messages).toHaveLength(1);
    expect(await consumeOrderImport(env, messages[0])).toBe("ack");

    const first = await importState(importId);
    expect(first.importRecord).toMatchObject({
      status: "done",
      row_count: 3,
      order_count: 2,
      message_count: 1,
      refusal_reason: null,
    });
    expect(first.importRecord?.finished_at).not.toBeNull();
    expect(first.orders.map((order) => order.source_ref)).toEqual(["IMP-1", "IMP-2"]);
    expect(first.orders.every((order) => /^SO-2026-\d+$/.test(order.order_number))).toBe(true);
    expect(first.rows.map((row) => row.status)).toEqual(["done", "done", "done"]);
    expect(first.rows.every((row) => row.order_number !== null)).toBe(true);

    // At-least-once delivery: the same message again creates no order and no
    // second report row.
    expect(await consumeOrderImport(env, messages[0])).toBe("ack");
    const second = await importState(importId);
    expect(second.orders).toEqual(first.orders);
    expect(second.rows).toEqual(first.rows);
    expect(second.importRecord).toEqual(first.importRecord);

    // Another company cannot see the imported order, even with its import id.
    const seenByB = await rowsForTenant<{ order_number: string }>(
      connectorSharedUrl,
      COMPANY_B.orgId,
      "SELECT order_number FROM public.orders WHERE import_id = $1",
      [importId],
    );
    expect(seenByB).toEqual([]);
  });

  it("records a row that cannot be written and still writes the rest", async () => {
    const { importId, messages } = await queueImport([
      `BAD-PRODUCT,${COMPANY_A.customerEmail},2026-03-03,pending,Nonexistent Widget,2`,
      `NO-CUSTOMER,nobody@tenancy.test,2026-03-03,pending,${COMPANY_A.productName},1`,
      `MIXED-1,${COMPANY_A.customerEmail},2026-03-04,pending,${COMPANY_A.productName},1`,
      `MIXED-1,${COMPANY_A.customerEmail},2026-03-04,pending,Missing Widget,1`,
      `GOOD-REF,${COMPANY_A.customerEmail},2026-03-03,pending,${COMPANY_A.productName},4`,
    ]);

    expect(await consumeOrderImport(env, messages[0])).toBe("ack");

    const state = await importState(importId);
    expect(state.importRecord?.status).toBe("done_with_errors");
    expect(state.orders.map((order) => order.source_ref)).toEqual(["GOOD-REF"]);

    const byRef = new Map(state.rows.map((row) => [row.external_ref, row]));
    expect(byRef.get("BAD-PRODUCT")?.status).toBe("failed");
    expect(byRef.get("BAD-PRODUCT")?.error).toContain(
      "The order data did not pass server validation.",
    );
    expect(byRef.get("NO-CUSTOMER")?.error).toContain(
      "The order data did not pass server validation.",
    );
    // An order and its lines succeed or fail together: one unknown product
    // fails both lines of MIXED-1 and writes no order for it.
    expect(byRef.get("MIXED-1")?.status).toBe("failed");
    expect(state.rows.filter((row) => row.external_ref === "MIXED-1")).toHaveLength(2);
    expect(byRef.get("GOOD-REF")?.status).toBe("done");
  });

  it("refuses an import when the person who started it has left the company", async () => {
    const { importId, messages } = await queueImport([
      `LEFT-1,${COMPANY_A.customerEmail},2026-03-05,pending,${COMPANY_A.productName},1`,
    ]);

    authDb.removeMember(COMPANY_A.orgId, ctxA.userId);
    try {
      expect(await consumeOrderImport(env, messages[0])).toBe("ack");
    } finally {
      authDb.addMember(COMPANY_A.orgId, ctxA.userId, "admin");
    }

    const state = await importState(importId);
    expect(state.importRecord?.status).toBe("refused");
    expect(state.importRecord?.refusal_reason).toContain("no longer a member");
    expect(state.importRecord?.finished_at).not.toBeNull();
    expect(state.orders).toEqual([]);
    expect(state.rows).toEqual([]);
  });

  it("refuses an import when the person's role may no longer import orders", async () => {
    const { importId, messages } = await queueImport([
      `DEMOTED-1,${COMPANY_A.customerEmail},2026-03-05,pending,${COMPANY_A.productName},1`,
    ]);

    authDb.setRole(COMPANY_A.orgId, ctxA.userId, "viewer");
    try {
      expect(await consumeOrderImport(env, messages[0])).toBe("ack");
    } finally {
      authDb.setRole(COMPANY_A.orgId, ctxA.userId, "admin");
    }

    const state = await importState(importId);
    expect(state.importRecord?.status).toBe("refused");
    expect(state.importRecord?.refusal_reason).toContain('role "viewer"');
    expect(state.orders).toEqual([]);
  });

  it("writes nothing for an import the company cannot see", async () => {
    const bImportId = (
      await rowsForTenant<{ import_id: string }>(
        connectorSharedUrl,
        COMPANY_B.orgId,
        "SELECT import_id::text AS import_id FROM public.imports LIMIT 1",
      )
    )[0]!.import_id;

    const message: OrderImportMessage = {
      v: 1,
      envelope: {
        orgId: COMPANY_A.orgId,
        userId: ctxA.userId,
        requestId: ctxA.requestId,
      },
      // B's import id in A's envelope: row-level security hides the row, so the
      // consumer must treat it as nonexistent rather than writing for A.
      importId: bImportId,
      orders: [
        {
          ref: "CROSS-1",
          customerEmail: COMPANY_A.customerEmail,
          orderedAt: "2026-03-06",
          status: "pending",
          lines: [
            { productName: COMPANY_A.productName, quantity: 1, sourceLine: 2 },
          ],
        },
      ],
    };

    expect(await consumeOrderImport(env, message)).toBe("ack");

    const written = await rowsForTenant<{ order_number: string }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      "SELECT order_number FROM public.orders WHERE source_ref = $1 AND org_id = $2",
      ["CROSS-1", COMPANY_A.orgId],
    );
    expect(written).toEqual([]);

    const untouched = await rowsForTenant<{ status: string }>(
      connectorSharedUrl,
      COMPANY_B.orgId,
      "SELECT status FROM public.imports WHERE import_id = $1",
      [bImportId],
    );
    expect(untouched).toEqual([{ status: "queued" }]);
  });

  it("acknowledges a malformed message and retries one when the database is unreachable", async () => {
    // A body the producer could never have written is acknowledged: retrying
    // it can never make it readable.
    expect(await consumeOrderImport(env, { v: 99 })).toBe("ack");

    const { messages } = await queueImport([
      `BATCH-1,${COMPANY_A.customerEmail},2026-03-09,pending,${COMPANY_A.productName},1`,
    ]);
    const acks: string[] = [];
    const retries: string[] = [];
    const batch = {
      queue: "learn-mcp-step-17-order-imports",
      messages: [
        { id: "ok", body: messages[0], ack: () => acks.push("ok"), retry: () => retries.push("ok") },
        { id: "bad", body: { hello: "world" }, ack: () => acks.push("bad"), retry: () => retries.push("bad") },
      ],
    };
    await handleOrderImportBatch(env, batch as unknown as MessageBatch<unknown>);
    expect(acks.sort()).toEqual(["bad", "ok"]);
    expect(retries).toEqual([]);

    // A database that cannot be reached is a transient failure, so the same
    // message is handed back to Queues instead of being acknowledged.
    const brokenEnv = {
      ...env,
      HYPERDRIVE: { connectionString: "postgresql://test:test@127.0.0.1:1/test" },
    } as unknown as Env;
    const retryBatch = {
      queue: "learn-mcp-step-17-order-imports",
      messages: [
        {
          id: "unreachable",
          body: messages[0],
          ack: () => acks.push("unreachable"),
          retry: () => retries.push("unreachable"),
        },
      ],
    };
    await handleOrderImportBatch(brokenEnv, retryBatch as unknown as MessageBatch<unknown>);
    expect(retries).toEqual(["unreachable"]);
    expect(acks.sort()).toEqual(["bad", "ok"]);
  });

  it("turns a message that exhausted its retries into failed rows so the import finishes", async () => {
    const { importId, messages } = await queueImport([
      `DLQ-1,${COMPANY_A.customerEmail},2026-03-07,pending,${COMPANY_A.productName},2`,
      `DLQ-2,${COMPANY_A.customerEmail},2026-03-07,pending,${COMPANY_A.productName},1`,
    ]);

    for (const message of messages) {
      expect(await consumeDeadLetter(env, message)).toBe("ack");
    }

    const first = await importState(importId);
    expect(first.importRecord?.status).toBe("done_with_errors");
    expect(first.importRecord?.finished_at).not.toBeNull();
    expect(first.orders).toEqual([]);
    expect(first.rows.map((row) => row.status)).toEqual(["failed", "failed"]);
    expect(
      first.rows.every((row) => row.error?.includes("after all of its retries")),
    ).toBe(true);

    // A redelivered dead-letter message changes nothing.
    expect(await consumeDeadLetter(env, messages[0])).toBe("ack");
    expect(await importState(importId)).toEqual(first);
  });

  it("leaves a line that already succeeded alone in the dead-letter queue", async () => {
    const { importId, messages } = await queueImport([
      `DLQ-OK,${COMPANY_A.customerEmail},2026-03-08,pending,${COMPANY_A.productName},1`,
    ]);

    expect(await consumeOrderImport(env, messages[0])).toBe("ack");
    // The import is already done, but the message could still be redelivered
    // to the dead-letter queue. Its row must stay a success.
    expect(await consumeDeadLetter(env, messages[0])).toBe("ack");

    const state = await importState(importId);
    expect(state.importRecord?.status).toBe("done");
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ status: "done", error: null });
  });

  it("ignores a dead-letter message for an import that was already stopped", async () => {
    const { importId, messages } = await queueImport([
      `DLQ-REFUSED,${COMPANY_A.customerEmail},2026-03-08,pending,${COMPANY_A.productName},1`,
    ]);

    await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId: COMPANY_A.orgId }, (transaction) =>
        refuseImport(transaction, COMPANY_A.orgId, importId, "Stopped by a test."),
      ),
    );

    expect(await consumeDeadLetter(env, messages[0])).toBe("ack");

    const state = await importState(importId);
    expect(state.importRecord?.status).toBe("refused");
    expect(state.rows).toEqual([]);
  });
});

describe("import status report", () => {
  const CSV_HEADER =
    "external_ref,customer_email,ordered_at,status,product_name,quantity";

  /** Start an import as the given person's tool set and return its ID. */
  async function startImport(
    tools: Map<string, ToolHandler>,
    rows: string[],
  ): Promise<string> {
    const result = await callTool(tools, "bulk_import_orders", {
      csv: [CSV_HEADER, ...rows].join("\n"),
    });
    if (result.isError) throw new Error(`The import was refused: ${resultText(result)}`);
    return (result.structuredContent as { importId: string }).importId;
  }

  type Report = {
    importId: string;
    status: string;
    finished: boolean;
    rowCount: number;
    orderCount: number;
    rowsDone: number;
    rowsFailed: number;
    rowsPending: number;
    refusalReason: string | null;
    failures: Array<{
      line: number;
      externalRef: string;
      productName: string;
      reason: string;
    }>;
    failuresOmitted: number;
  };

  async function report(tools: Map<string, ToolHandler>, importId: string) {
    const result = await callTool(tools, "get_import_status", { importId });
    return { result, report: result.structuredContent as Report | undefined };
  }

  it("reports a queued import, then the finished one with its rows", async () => {
    const importId = await startImport(toolsA, [
      `STATUS-1,${COMPANY_A.customerEmail},2026-04-01,pending,${COMPANY_A.productName},2`,
      `STATUS-2,${COMPANY_A.customerEmail},2026-04-02,pending,${COMPANY_A.productName},1`,
    ]);

    // Nothing has consumed the message yet: the report must not pretend a
    // queued import has succeeded.
    const queued = await report(toolsA, importId);
    expect(queued.result.isError).not.toBe(true);
    expect(queued.report).toMatchObject({
      importId,
      status: "queued",
      finished: false,
      rowCount: 2,
      rowsDone: 0,
      rowsFailed: 0,
      rowsPending: 2,
      failures: [],
      failuresOmitted: 0,
    });

    // Consume the queued message, then read the report again.
    const queuedMessages = (importQueue.messages as OrderImportMessage[]).filter(
      (message) => message.importId === importId,
    );
    for (const message of queuedMessages) {
      expect(await consumeOrderImport(env, message)).toBe("ack");
    }

    const finished = await report(toolsA, importId);
    expect(finished.report).toMatchObject({
      status: "done",
      finished: true,
      rowCount: 2,
      orderCount: 2,
      rowsDone: 2,
      rowsFailed: 0,
      rowsPending: 0,
      refusalReason: null,
      failures: [],
    });
    expect(resultText(finished.result)).toContain("is finished");
  });

  it("lists failed rows with their line and reason, and counts the rest", async () => {
    // Twelve rows, one good and eleven unknown products, so the response has to
    // summarise rather than paste every reason.
    const rows = [
      `OK-1,${COMPANY_A.customerEmail},2026-04-03,pending,${COMPANY_A.productName},1`,
      ...Array.from({ length: 11 }, (_, index) =>
        `BAD-${index + 1},${COMPANY_A.customerEmail},2026-04-03,pending,No Such Product ${index + 1},1`,
      ),
    ];
    const importId = await startImport(toolsA, rows);

    const queuedMessages = (importQueue.messages as OrderImportMessage[]).filter(
      (message) => message.importId === importId,
    );
    for (const message of queuedMessages) {
      expect(await consumeOrderImport(env, message)).toBe("ack");
    }

    const { result, report: state } = await report(toolsA, importId);
    expect(result.isError).not.toBe(true);
    expect(state).toMatchObject({
      status: "done_with_errors",
      finished: true,
      rowCount: 12,
      orderCount: 1,
      rowsDone: 1,
      rowsFailed: 11,
      rowsPending: 0,
      failuresOmitted: 1,
    });
    // Ten failures are listed, in file order, each naming its line and product.
    expect(state?.failures).toHaveLength(10);
    expect(state?.failures[0]).toMatchObject({
      line: 3,
      externalRef: "BAD-1",
      productName: "No Such Product 1",
    });
    expect(state?.failures[0]?.reason).toContain(
      "The order data did not pass server validation.",
    );
    expect(state?.failures.map((failure) => failure.line)).toEqual(
      [3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
    // The text form says how many are missing instead of dumping all eleven.
    const text = resultText(result);
    expect(text).toContain("and 1 more failed row(s)");
    expect(text).not.toContain("No Such Product 11");
  });

  it("shows one person's imports only, and nothing from another company", async () => {
    const importId = await startImport(toolsA, [
      `PRIVATE-1,${COMPANY_A.customerEmail},2026-04-04,pending,${COMPANY_A.productName},1`,
    ]);

    // A colleague in the same company started no import with this ID, so the
    // report looks exactly like one that does not exist.
    const colleague = await report(toolsAMember, importId);
    expect(colleague.result.isError).toBe(true);
    expect(colleague.report).toBeUndefined();

    // Another company cannot read A's import either, even with its ID.
    const otherCompany = await report(toolsB, importId);
    expect(otherCompany.result.isError).toBe(true);

    // A guessed ID is refused the same way as one that exists nowhere: the only
    // difference in the message is the ID it echoes back.
    const guessedId = "00000000-0000-4000-8000-000000000000";
    const guessed = await report(toolsA, guessedId);
    expect(guessed.result.isError).toBe(true);
    expect(resultText(colleague.result).replace(importId, "<id>")).toBe(
      resultText(guessed.result).replace(guessedId, "<id>"),
    );
  });

  it("reports a refused import as finished, with the reason it stopped", async () => {
    const importId = await startImport(toolsA, [
      `REFUSE-1,${COMPANY_A.customerEmail},2026-04-05,pending,${COMPANY_A.productName},1`,
    ]);

    // Stop the import the way the consumer does when a member has left.
    await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId: COMPANY_A.orgId }, (transaction) =>
        refuseImport(transaction, COMPANY_A.orgId, importId, "Removed by a test."),
      ),
    );

    const { report: state } = await report(toolsA, importId);
    expect(state).toMatchObject({
      status: "refused",
      finished: true,
      refusalReason: "Removed by a test.",
      rowsDone: 0,
      rowsFailed: 0,
      rowsPending: 1,
    });
  });
});

describe("cross-tenant suite: sales reports", () => {
  /**
   * A company of its own for the report tests.
   *
   * A and B already have orders from the import tests, and a report must total
   * exactly what it read, so this company has one 2026 order of 2 x 10.00 and
   * nothing else. It has no `tenants` row, so it uses the shared database.
   */
  const COMPANY_C = {
    orgId: "tenancy-reports",
    orderNumber: "SO-REPORTS-1",
    customerName: "C Buyer",
    customerEmail: "c-buyer@tenancy.test",
    city: "C City",
    categoryName: "C Category",
    productName: "C Widget",
    policyRule: "Company C never offers a discount.",
    productDescription: "A folding crate that stacks six high.",
    markers: ["C Buyer", "C Widget", "SO-REPORTS-1"],
  };

  const ctxC: TenantContext = {
    orgId: COMPANY_C.orgId,
    userId: "tenancy-reports-admin",
    role: "admin",
    requestId: "tenancy-reports-request",
  };

  let toolsC: Map<string, ToolHandler>;

  type ReportState = {
    reportId: string;
    year: number;
    status: string;
    finished: boolean;
    currentStep: string;
    runStatus: string | null;
    orderCount: number;
    pageCount: number;
    pagesDone: number;
    summary: null | {
      year: number;
      pages: number;
      totals: { revenue: string; units: string; orders: number };
      months: Array<{ month: string; revenue: string; units: string; orders: number }>;
      products: Array<{ name: string; revenue: string; units: string; orders: number }>;
      customers: Array<{ name: string; revenue: string; units: string; orders: number }>;
    };
    error: string | null;
    refusalReason: string | null;
    publishedAt: string | null;
  };

  async function startReport(
    tools: Map<string, ToolHandler>,
    year: number,
  ): Promise<string> {
    const result = await callTool(tools, "start_sales_report", { year });
    if (result.isError) throw new Error(`The report was refused: ${resultText(result)}`);
    // The payload must match the schema the client is promised.
    const parsed = startReportOutput.safeParse(result.structuredContent);
    if (!parsed.success) throw new Error(`Bad start payload: ${parsed.error.message}`);
    return parsed.data.reportId;
  }

  async function report(tools: Map<string, ToolHandler>, reportId: string) {
    const result = await callTool(tools, "get_report_status", { reportId });
    if (!result.isError) {
      const parsed = reportStatusOutput.safeParse(result.structuredContent);
      if (!parsed.success) throw new Error(`Bad status payload: ${parsed.error.message}`);
    }
    return { result, report: result.structuredContent as ReportState | undefined };
  }

  beforeAll(async () => {
    await seedCompany(sharedUrl, COMPANY_C.orgId, COMPANY_C, [
      { number: COMPANY_C.orderNumber, date: "2026-01-10", quantity: 2, unitPrice: 10 },
    ]);
    authDb.addMember(COMPANY_C.orgId, ctxC.userId, "admin");
    toolsC = toolHarness(ctxC);
  });

  it("starts a run for the caller's company and answers at once", async () => {
    const before = reports.created.length;
    const reportId = await startReport(toolsC, 2026);

    // One run, created with the verified tenant envelope rather than anything
    // the caller typed, and the year that was asked for.
    const runs = reports.created.slice(before);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual({
      id: reportId,
      params: {
        orgId: COMPANY_C.orgId,
        userId: ctxC.userId,
        requestId: ctxC.requestId,
        year: 2026,
      },
    });

    // The row exists before the run has done any work, so a status call made
    // straight away finds a queued report instead of "not found".
    const queued = await report(toolsC, reportId);
    expect(queued.result.isError).not.toBe(true);
    expect(queued.report).toMatchObject({
      reportId,
      year: 2026,
      status: "queued",
      finished: false,
      runStatus: "queued",
      orderCount: 0,
      pageCount: 0,
      pagesDone: 0,
      summary: null,
      error: null,
    });
  });

  it("keeps a report to its own company", async () => {
    const reportId = await startReport(toolsC, 2026);

    const seenByOwner = await report(toolsC, reportId);
    expect(seenByOwner.result.isError).not.toBe(true);

    // Another company's call is refused, and never reaches the run: the row
    // check fails first, so the Workflow binding is not asked about it.
    const looksBefore = reports.read.filter((id) => id === reportId).length;
    const seenByOther = await report(toolsA, reportId);
    expect(seenByOther.result.isError).toBe(true);
    expect(seenByOther.result.structuredContent).toBeUndefined();
    expect(reports.read.filter((id) => id === reportId)).toHaveLength(looksBefore);

    // A guessed ID reads exactly like a real ID from another company: the only
    // difference in the message is the ID it echoes back.
    const guessedId = "00000000-0000-4000-8000-000000000000";
    const guessed = await report(toolsA, guessedId);
    expect(guessed.result.isError).toBe(true);
    expect(resultText(seenByOther.result).replace(reportId, "<id>")).toBe(
      resultText(guessed.result).replace(guessedId, "<id>"),
    );
  });

  it("refuses a task ID from another company", async () => {
    const reportId = await startReport(toolsA, 2026);
    const tasksContext = {
      mcpReq: {
        envelope: {
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      },
    };
    const readsBefore = reports.read.filter((id) => id === reportId).length;

    await expect(callRequest(toolsB, "tasks/get", { taskId: reportId }, tasksContext))
      .rejects.toThrow("Task not found.");
    expect(reports.read.filter((id) => id === reportId)).toHaveLength(readsBefore);

    const terminationsBefore = reports.terminated.filter((id) => id === reportId).length;
    await expect(callRequest(toolsB, "tasks/cancel", { taskId: reportId }, tasksContext))
      .rejects.toThrow("Task not found.");
    expect(reports.terminated.filter((id) => id === reportId)).toHaveLength(terminationsBefore);
  });

  it("terminates the Workflow instance when its task is cancelled", async () => {
    const tasksContext = {
      mcpReq: {
        envelope: {
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      },
    };
    const result = await callTool(toolsA, "generate_sales_report", { year: 2026 }, tasksContext);
    const taskId = (result as typeof result & { taskId?: string }).taskId;
    expect(taskId).toBeTruthy();

    const acknowledgement = await callRequest(
      toolsA,
      "tasks/cancel",
      { taskId },
      tasksContext,
    );
    expect(acknowledgement).toEqual({ resultType: "complete" });
    expect(reports.terminated).toContain(taskId);

    const row = await rowsForTenant<{ status: string; current_step: string }>(
      connectorSharedUrl,
      COMPANY_A.orgId,
      `SELECT status, current_step FROM public.reports WHERE org_id = $1 AND report_id = $2`,
      [COMPANY_A.orgId, taskId],
    );
    expect(row[0]).toEqual({ status: "cancelled", current_step: "cancelled" });
  });

  it("shows the figures once the run has totalled them", async () => {
    const reportId = await startReport(toolsC, 2026);

    // Run the Workflow's steps against the database, the way a run does.
    await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId: COMPANY_C.orgId }, async (transaction) => {
        await openReport(transaction, COMPANY_C.orgId, reportId, 2026);
        const counted = await countReportOrders(transaction, COMPANY_C.orgId, 2026);
        await readReportPage(transaction, {
          orgId: COMPANY_C.orgId,
          reportId,
          year: 2026,
          page: 1,
          totalPages: counted.pages,
          afterOrderId: null,
        });
        await totalReport(transaction, COMPANY_C.orgId, reportId, 2026);
      }),
    );
    // The totals are ready, so the run is waiting for a person to approve them.
    reports.setStatus(reportId, { status: "waiting" });

    const built = await report(toolsC, reportId);
    expect(built.result.isError).not.toBe(true);
    expect(built.report).toMatchObject({
      status: "awaiting_approval",
      finished: false,
      currentStep: "ready for approval",
      runStatus: "waiting",
      orderCount: 1,
      pageCount: 1,
      pagesDone: 1,
    });

    // The one 2026 order: 2 x 10.00 in January.
    expect(built.report?.summary?.totals).toEqual({
      revenue: "20.00",
      units: "2",
      orders: 1,
    });
    expect(built.report?.summary?.months).toEqual([
      { month: "2026-01", revenue: "20.00", units: "2", orders: 1 },
    ]);

    // The text carries the figures a person asked for, and nothing of another
    // company's.
    expect(resultText(built.result)).toContain("20.00");
    expect(resultText(built.result)).toContain(COMPANY_C.productName);
    expect(resultText(built.result)).not.toContain(COMPANY_B.productName);
  });

  it("marks the report failed when the run cannot be created", async () => {
    reports.failNextCreate("Cloudflare refused the run.");

    const result = await callTool(toolsC, "start_sales_report", { year: 2026 });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Workflows refused");

    // The row exists and says why, so the report does not stay "queued" forever
    // waiting for a run that will never arrive.
    const rows = await rowsForTenant<{ status: string; error: string | null }>(
      connectorSharedUrl,
      COMPANY_C.orgId,
      `SELECT status, error FROM public.reports
        WHERE org_id = $1 AND status = 'failed'
        ORDER BY created_at DESC
        LIMIT 1`,
      [COMPANY_C.orgId],
    );
    expect(rows[0]?.error).toContain(
      "The Workflow run could not be started: The report could not be recorded because an internal operation failed.",
    );
    expect(rows[0]?.error).not.toContain("Cloudflare refused the run.");
  });
});

describe("cross-tenant suite: business events and report approval", () => {
  let toolsE: Map<string, ToolHandler>;
  let toolsEMember: Map<string, ToolHandler>;

  type OutboxRow = {
    event_id: string;
    event_name: string;
    payload: unknown;
    published_at: string | null;
    publish_attempts: number;
    last_publish_error: string | null;
    cursor_position: string;
  };

  async function outboxRows(): Promise<OutboxRow[]> {
    return rowsForTenant<OutboxRow>(
      connectorSharedUrl,
      COMPANY_E.orgId,
      `SELECT event_id::text AS event_id,
              event_name,
              payload,
              published_at::text AS published_at,
              publish_attempts,
              last_publish_error,
              cursor_position::text AS cursor_position
         FROM public.event_outbox
        WHERE org_id = $1
        ORDER BY public.event_outbox.cursor_position`,
      [COMPANY_E.orgId],
    );
  }

  async function deliveryRows(): Promise<Array<{ event_id: string; user_id: string }>> {
    return rowsForTenant<{ event_id: string; user_id: string }>(
      connectorSharedUrl,
      COMPANY_E.orgId,
      `SELECT event_id::text AS event_id, user_id
         FROM public.event_deliveries
        WHERE org_id = $1
        ORDER BY event_id, user_id`,
      [COMPANY_E.orgId],
    );
  }

  function eventMessagesFrom(startIndex: number): EventQueueMessage[] {
    return (eventsQueue.messages.slice(startIndex) as unknown[])
      .map((message) => eventQueueMessageSchema.parse(message))
      .filter((message) => message.envelope.orgId === COMPANY_E.orgId);
  }

  async function createEOrder(
    orderedAt: string,
    quantity: number,
  ): Promise<{ orderId: string; orderNumber: string }> {
    const result = await callTool(toolsE, "create_order", {
      customerEmail: COMPANY_E.customerEmail,
      orderedAt,
      status: "pending",
      lines: [{ productName: COMPANY_E.productName, quantity }],
    });
    expect(result.isError).toBeFalsy();
    return result.structuredContent as { orderId: string; orderNumber: string };
  }

  async function inbox(tools: Map<string, ToolHandler>): Promise<{
    events: Array<{
      eventId: string;
      eventName: string;
      occurredAt: string;
      payload: Record<string, unknown>;
    }>;
    nextCursor: string | null;
  }> {
    const result = await callTool(tools, "list_recent_events", { limit: 50 });
    expect(result.isError).toBeFalsy();
    return result.structuredContent as {
      events: Array<{
        eventId: string;
        eventName: string;
        occurredAt: string;
        payload: Record<string, unknown>;
      }>;
      nextCursor: string | null;
    };
  }

  async function seedReportFor(
    orgId: string,
    requestedBy: string,
    status: string,
  ): Promise<string> {
    const reportId = randomUUID();
    await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId }, async (transaction) => {
        await createReport(transaction, orgId, { reportId, requestedBy, year: 2026 });
        if (status !== "queued") {
          await transaction.query(
            `UPDATE public.reports
                SET status = $3,
                    current_step = $4
              WHERE org_id = $1 AND report_id = $2`,
            [
              orgId,
              reportId,
              status,
              status === "awaiting_approval" ? "ready for approval" : status,
            ],
          );
        }
      }),
    );
    return reportId;
  }

  beforeAll(async () => {
    await seedCompany(sharedUrl, COMPANY_E.orgId, COMPANY_E, [
      { number: COMPANY_E.orderNumber, date: "2025-05-01", quantity: 1, unitPrice: 20 },
    ]);
    await seedSettings(sharedUrl, COMPANY_E.orgId, {
      currency: "EUR",
      fiscalYearStartMonth: 1,
      salesThreshold: 100,
    });
    authDb.addMember(COMPANY_E.orgId, ctxEAdmin.userId, "admin");
    authDb.addMember(COMPANY_E.orgId, ctxEMember.userId, "member");
    toolsE = toolHarness(ctxEAdmin);
    toolsEMember = toolHarness(ctxEMember);
  });

  it("writes both events in the order transaction and queues them with the tenant envelope", async () => {
    const queueBefore = eventsQueue.messages.length;
    const created = await createEOrder("2026-06-15", 10);

    const rows = await outboxRows();
    expect(rows).toHaveLength(2);
    const [orderEvent, thresholdEvent] = rows as [OutboxRow, OutboxRow];
    expect(orderEvent.event_name).toBe(ORDER_CREATED_EVENT);
    expect(thresholdEvent.event_name).toBe(SALES_THRESHOLD_REACHED_EVENT);
    expect(EVENT_PAYLOAD_SCHEMAS[ORDER_CREATED_EVENT].parse(orderEvent.payload)).toEqual({
      orderId: created.orderId,
      orderNumber: created.orderNumber,
      orderedAt: "2026-06-15",
      total: "200.00",
      currency: "EUR",
      customerName: COMPANY_E.customerName,
    });
    expect(
      EVENT_PAYLOAD_SCHEMAS[SALES_THRESHOLD_REACHED_EVENT].parse(thresholdEvent.payload),
    ).toEqual({
      month: "2026-06",
      total: "200.00",
      threshold: "100.00",
      currency: "EUR",
    });

    const queued = eventMessagesFrom(queueBefore);
    expect(queued.map((message) => message.eventId).sort()).toEqual(
      [orderEvent.event_id, thresholdEvent.event_id].sort(),
    );
    for (const message of queued) {
      expect(message.v).toBe(1);
      expect(message.envelope).toEqual({
        orgId: COMPANY_E.orgId,
        userId: ctxEAdmin.userId,
        requestId: ctxEAdmin.requestId,
      });
    }
    const serialized = JSON.stringify(queued);
    expect(serialized).not.toContain(COMPANY_E.customerEmail);
    expect(serialized).not.toContain(COMPANY_E.productName);

    // Publishing again finds no pending rows and sends nothing more.
    await publishOutboxEvents(env, eventEnvelopeFor(ctxEAdmin));
    expect(eventsQueue.messages.length).toBe(queueBefore + 2);
    expect((await outboxRows()).map((row) => row.publish_attempts)).toEqual([1, 1]);
  });

  it("leaves an event pending when the queue send fails and publishes it on the next attempt", async () => {
    const queueBefore = eventsQueue.messages.length;
    const rowsBefore = await outboxRows();
    eventsQueue.failNextSend("queue unavailable");

    await createEOrder("2026-06-20", 1);

    const rowsAfter = await outboxRows();
    expect(rowsAfter).toHaveLength(rowsBefore.length + 1);
    const known = new Set(rowsBefore.map((row) => row.event_id));
    const pending = rowsAfter.find((row) => !known.has(row.event_id))!;
    expect(pending.event_name).toBe(ORDER_CREATED_EVENT);
    expect(pending.published_at).toBeNull();
    expect(pending.publish_attempts).toBe(1);
    expect(pending.last_publish_error).toBe("The event queue send failed.");
    expect(eventsQueue.messages.length).toBe(queueBefore);

    await publishOutboxEvents(env, eventEnvelopeFor(ctxEAdmin));
    const retried = eventMessagesFrom(queueBefore);
    expect(retried).toHaveLength(1);
    expect(retried[0]!.eventId).toBe(pending.event_id);
    const published = (await outboxRows()).find((row) => row.event_id === pending.event_id)!;
    expect(published.published_at).not.toBeNull();
    expect(published.publish_attempts).toBe(2);
    expect(published.last_publish_error).toBeNull();
  });

  it("delivers subscribed events only to each current member of the company", async () => {
    for (const [tools, eventName] of [
      [toolsE, ORDER_CREATED_EVENT],
      [toolsE, SALES_THRESHOLD_REACHED_EVENT],
      [toolsEMember, ORDER_CREATED_EVENT],
    ] as const) {
      const subscribed = await callTool(tools, "subscribe_events", { eventName });
      expect(subscribed.isError).toBeFalsy();
      expect(subscribed.structuredContent).toEqual({ subscribed: true, eventName });
    }

    const queueBefore = eventsQueue.messages.length;
    await createEOrder("2026-07-10", 5);
    const newMessages = eventMessagesFrom(queueBefore);
    expect(newMessages).toHaveLength(2);
    const newIds = new Set(newMessages.map((message) => message.eventId));

    // Consuming each message twice must not duplicate inbox rows.
    for (const message of newMessages) {
      expect(await consumeEvent(env, message)).toBe("ack");
      expect(await consumeEvent(env, message)).toBe("ack");
    }
    const deliveries = (await deliveryRows()).filter((row) => newIds.has(row.event_id));
    expect(deliveries).toHaveLength(3);

    const adminInbox = await inbox(toolsE);
    const memberInbox = await inbox(toolsEMember);
    const adminNew = adminInbox.events.filter((event) => newIds.has(event.eventId));
    expect(adminNew.map((event) => event.eventName).sort()).toEqual(
      [ORDER_CREATED_EVENT, SALES_THRESHOLD_REACHED_EVENT].sort(),
    );
    const orderEventId = adminNew.find(
      (event) => event.eventName === ORDER_CREATED_EVENT,
    )!.eventId;
    const thresholdEventId = adminNew.find(
      (event) => event.eventName === SALES_THRESHOLD_REACHED_EVENT,
    )!.eventId;
    expect(memberInbox.events.map((event) => event.eventId)).toContain(orderEventId);
    expect(memberInbox.events.map((event) => event.eventId)).not.toContain(thresholdEventId);

    // Another company's inbox never contains this company's event IDs, and
    // its database session cannot see the rows.
    const otherInbox = await inbox(toolsA);
    for (const eventId of newIds) {
      expect(otherInbox.events.map((event) => event.eventId)).not.toContain(eventId);
    }
    expect(
      await rowsForTenant<{ event_id: string }>(
        connectorSharedUrl,
        COMPANY_B.orgId,
        `SELECT event_id::text AS event_id
           FROM public.event_deliveries
          WHERE org_id = $1`,
        [COMPANY_E.orgId],
      ),
    ).toEqual([]);
    expect(
      await rowsForTenant<{ user_id: string }>(
        connectorSharedUrl,
        COMPANY_B.orgId,
        `SELECT user_id
           FROM public.event_subscriptions
          WHERE org_id = $1`,
        [COMPANY_E.orgId],
      ),
    ).toEqual([]);

    // Paging with the returned cursor visits every delivered event once.
    const paged: string[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const result = await callTool(
        toolsE,
        "list_recent_events",
        after === undefined ? { limit: 1 } : { limit: 1, after },
      );
      expect(result.isError).toBeFalsy();
      const page = result.structuredContent as {
        events: Array<{ eventId: string }>;
        nextCursor: string | null;
      };
      paged.push(...page.events.map((event) => event.eventId));
      if (page.nextCursor === null) break;
      after = page.nextCursor;
    }
    expect(paged).toEqual(adminInbox.events.map((event) => event.eventId));
    expect(new Set(paged).size).toBe(paged.length);
  });

  it("stops deliveries after unsubscribe and skips a removed member until redelivery", async () => {
    const unsubscribed = await callTool(toolsEMember, "unsubscribe_events", {
      eventName: ORDER_CREATED_EVENT,
    });
    expect(unsubscribed.isError).toBeFalsy();
    expect(unsubscribed.structuredContent).toEqual({
      subscribed: false,
      eventName: ORDER_CREATED_EVENT,
    });
    // The member stays subscribed to threshold alerts for the removal check.
    const subscribed = await callTool(toolsEMember, "subscribe_events", {
      eventName: SALES_THRESHOLD_REACHED_EVENT,
    });
    expect(subscribed.isError).toBeFalsy();

    // August's order is below the threshold, so only order.created exists.
    const augustBefore = eventsQueue.messages.length;
    await createEOrder("2026-08-05", 2);
    const augustMessages = eventMessagesFrom(augustBefore);
    expect(augustMessages).toHaveLength(1);
    expect(await consumeEvent(env, augustMessages[0]!)).toBe("ack");
    const augustEventId = augustMessages[0]!.eventId;
    expect((await inbox(toolsE)).events.map((event) => event.eventId)).toContain(augustEventId);
    expect((await inbox(toolsEMember)).events.map((event) => event.eventId)).not.toContain(
      augustEventId,
    );

    // The member leaves before a September threshold crossing is delivered.
    authDb.removeMember(COMPANY_E.orgId, ctxEMember.userId);
    let septemberThresholdId: string;
    try {
      const septemberBefore = eventsQueue.messages.length;
      await createEOrder("2026-09-10", 10);
      const septemberMessages = eventMessagesFrom(septemberBefore);
      expect(septemberMessages).toHaveLength(2);
      const septemberRows = (await outboxRows()).filter((row) =>
        septemberMessages.some((message) => message.eventId === row.event_id),
      );
      septemberThresholdId = septemberRows.find(
        (row) => row.event_name === SALES_THRESHOLD_REACHED_EVENT,
      )!.event_id;
      for (const message of septemberMessages) {
        expect(await consumeEvent(env, message)).toBe("ack");
      }
      expect((await inbox(toolsEMember)).events.map((event) => event.eventId)).not.toContain(
        septemberThresholdId,
      );
      expect((await inbox(toolsE)).events.map((event) => event.eventId)).toContain(
        septemberThresholdId,
      );
    } finally {
      authDb.addMember(COMPANY_E.orgId, ctxEMember.userId, "member");
    }

    // Redelivery after the member is restored delivers once and is idempotent.
    const thresholdMessage = (eventsQueue.messages as unknown[])
      .map((message) => eventQueueMessageSchema.parse(message))
      .filter(
        (message) =>
          message.envelope.orgId === COMPANY_E.orgId &&
          message.eventId === septemberThresholdId,
      )
      .at(-1)!;
    expect(await consumeEvent(env, thresholdMessage)).toBe("ack");
    expect((await inbox(toolsEMember)).events.map((event) => event.eventId)).toContain(
      septemberThresholdId,
    );
    expect(
      (await deliveryRows())
        .filter((row) => row.event_id === septemberThresholdId)
        .map((row) => row.user_id)
        .sort(),
    ).toEqual([ctxEAdmin.userId, ctxEMember.userId].sort());
  });

  it("refuses approval from a member, an unknown ID, a non-waiting report or another company", async () => {
    const awaitingId = await seedReportFor(
      COMPANY_E.orgId,
      ctxEAdmin.userId,
      "awaiting_approval",
    );
    const queuedId = await seedReportFor(COMPANY_E.orgId, ctxEAdmin.userId, "queued");
    const otherAwaitingId = await seedReportFor(
      COMPANY_A.orgId,
      ctxA.userId,
      "awaiting_approval",
    );
    const eventsBefore = reports.events.length;

    const asMember = await callTool(toolsEMember, "approve_report", { reportId: awaitingId });
    expect(asMember.isError).toBe(true);
    expect(resultText(asMember)).toContain("Only a current admin");

    const unknown = await callTool(toolsE, "approve_report", { reportId: randomUUID() });
    expect(unknown.isError).toBe(true);
    expect(resultText(unknown)).toContain("not found in this company");

    const queued = await callTool(toolsE, "approve_report", { reportId: queuedId });
    expect(queued.isError).toBe(true);
    expect(resultText(queued)).toContain("only a report awaiting approval can be approved");

    const otherCompany = await callTool(toolsA, "approve_report", { reportId: awaitingId });
    expect(otherCompany.isError).toBe(true);
    expect(resultText(otherCompany)).toContain("not found in this company");

    const reverse = await callTool(toolsE, "approve_report", { reportId: otherAwaitingId });
    expect(reverse.isError).toBe(true);
    expect(resultText(reverse)).toContain("not found in this company");

    const touched = reports.events
      .slice(eventsBefore)
      .filter((event) => event.id === awaitingId || event.id === otherAwaitingId);
    expect(touched).toEqual([]);
    expect(
      await rowsForTenant<{ status: string }>(
        connectorSharedUrl,
        COMPANY_E.orgId,
        `SELECT status FROM public.reports WHERE org_id = $1 AND report_id = $2`,
        [COMPANY_E.orgId, awaitingId],
      ),
    ).toEqual([{ status: "awaiting_approval" }]);
  });

  it("sends the approval event for the company's own awaiting report and reports a send failure", async () => {
    const reportId = await seedReportFor(
      COMPANY_E.orgId,
      ctxEAdmin.userId,
      "awaiting_approval",
    );
    reports.failNextSendEvent("Workflow unavailable.");
    const failed = await callTool(toolsE, "approve_report", { reportId });
    expect(failed.isError).toBe(true);
    expect(resultText(failed)).toContain("could not be sent");
    expect(reports.events.filter((event) => event.id === reportId)).toEqual([]);

    const approved = await callTool(toolsE, "approve_report", { reportId });
    expect(approved.isError).toBeFalsy();
    expect(approved.structuredContent).toEqual({
      reportId,
      status: "approval_received",
    });
    expect(
      reports.events.filter((event) => event.id === reportId),
    ).toEqual([
      {
        id: reportId,
        type: REPORT_APPROVAL_EVENT,
        payload: { approverId: ctxEAdmin.userId },
      },
    ]);

    // A retry sends the same event again so the Workflow's wait can still see it.
    const retried = await callTool(toolsE, "approve_report", { reportId });
    expect(retried.isError).toBeFalsy();
    expect(reports.events.filter((event) => event.id === reportId)).toHaveLength(2);
    expect(
      await rowsForTenant<{ status: string }>(
        connectorSharedUrl,
        COMPANY_E.orgId,
        `SELECT status FROM public.reports WHERE org_id = $1 AND report_id = $2`,
        [COMPANY_E.orgId, reportId],
      ),
    ).toEqual([{ status: "awaiting_approval" }]);
  });

  it("publishes, refuses and expires only an awaiting report of the caller's company", async () => {
    const publishId = await seedReportFor(
      COMPANY_E.orgId,
      ctxEAdmin.userId,
      "awaiting_approval",
    );
    const refuseId = await seedReportFor(
      COMPANY_E.orgId,
      ctxEAdmin.userId,
      "awaiting_approval",
    );
    const expireId = await seedReportFor(
      COMPANY_E.orgId,
      ctxEAdmin.userId,
      "awaiting_approval",
    );
    const finishedId = await seedReportFor(COMPANY_E.orgId, ctxEAdmin.userId, "published");
    const otherId = await seedReportFor(
      COMPANY_A.orgId,
      ctxA.userId,
      "awaiting_approval",
    );

    // Another company's transaction matches none of this company's rows.
    await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId: COMPANY_A.orgId }, async (transaction) => {
        await publishReport(transaction, COMPANY_A.orgId, publishId, ctxA.userId);
        await refuseReport(transaction, COMPANY_A.orgId, refuseId, "Wrong company.");
        await expireReport(transaction, COMPANY_A.orgId, expireId);
      }),
    );

    await withPostgresClient(connectorSharedUrl, (client) =>
      forTenant(client, { orgId: COMPANY_E.orgId }, async (transaction) => {
        await publishReport(transaction, COMPANY_E.orgId, publishId, ctxEAdmin.userId);
        // A second publish with another approver changes nothing.
        await publishReport(transaction, COMPANY_E.orgId, publishId, ctxEMember.userId);
        await publishReport(transaction, COMPANY_E.orgId, finishedId, ctxEAdmin.userId);
        await publishReport(transaction, COMPANY_E.orgId, otherId, ctxEAdmin.userId);
        await refuseReport(
          transaction,
          COMPANY_E.orgId,
          refuseId,
          "The approver is no longer an admin.",
        );
        await refuseReport(transaction, COMPANY_E.orgId, publishId, "Too late to refuse.");
        await expireReport(transaction, COMPANY_E.orgId, expireId);
        await expireReport(transaction, COMPANY_E.orgId, publishId);
      }),
    );

    const rows = await rowsForTenant<{
      report_id: string;
      status: string;
      current_step: string;
      approved_by: string | null;
      published_at: string | null;
      refusal_reason: string | null;
    }>(
      connectorSharedUrl,
      COMPANY_E.orgId,
      `SELECT report_id::text AS report_id, status, current_step, approved_by,
              published_at::text AS published_at, refusal_reason
         FROM public.reports
        WHERE org_id = $1 AND report_id = ANY($2::uuid[])`,
      [COMPANY_E.orgId, [publishId, refuseId, expireId, finishedId]],
    );
    const byId = new Map(rows.map((row) => [row.report_id, row]));
    expect(byId.get(publishId)).toMatchObject({
      status: "published",
      current_step: "published",
      approved_by: ctxEAdmin.userId,
      refusal_reason: null,
    });
    expect(byId.get(publishId)?.published_at).not.toBeNull();
    expect(byId.get(refuseId)).toMatchObject({
      status: "refused",
      current_step: "approval refused",
      refusal_reason: "The approver is no longer an admin.",
    });
    expect(byId.get(expireId)).toMatchObject({
      status: "expired",
      current_step: "approval expired",
      refusal_reason: "No company admin approved this report within 7 days.",
    });
    expect(byId.get(finishedId)).toMatchObject({ status: "published" });

    expect(
      await rowsForTenant<{ status: string }>(
        connectorSharedUrl,
        COMPANY_A.orgId,
        `SELECT status FROM public.reports WHERE org_id = $1 AND report_id = $2`,
        [COMPANY_A.orgId, otherId],
      ),
    ).toEqual([{ status: "awaiting_approval" }]);
  });
});

describe("cross-tenant suite: interleaved calls", () => {
  it("keeps two companies' concurrent answers apart", async () => {
    const [aOrders, bOrders, aSettings, bSettings] = await Promise.all([
      callTool(toolsA, "list_orders", { limit: 20 }),
      callTool(toolsB, "list_orders", { limit: 20 }),
      callTool(toolsA, "get_company_settings", {}),
      callTool(toolsB, "get_company_settings", {}),
    ]);

    // A also has orders created by the earlier import tests, so check that its
    // own order is present and that no order of B's leaks into its list.
    const aNumbers = (
      aOrders.structuredContent as { orders: Array<{ orderNumber: string }> }
    ).orders.map((order) => order.orderNumber);
    expect(aNumbers).toContain(COMPANY_A.orderNumber);
    expect(aNumbers.some((number) => COMPANY_B.orderNumbers.includes(number))).toBe(false);
    expect((bOrders.structuredContent as { orders: Array<{ orderNumber: string }> }).orders
      .map((order) => order.orderNumber).sort()).toEqual([...COMPANY_B.orderNumbers].sort());
    expect(settingsOf(aSettings).currency).not.toBe(settingsOf(bSettings).currency);
  });
});
