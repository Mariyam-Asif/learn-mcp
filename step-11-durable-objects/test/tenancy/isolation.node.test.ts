import type { McpServer } from "@modelcontextprotocol/server";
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
  callTool,
  captureTools,
  createDatabase,
  memoryKv,
  resultText,
  rowsForTenant,
  startPostgres,
  withCredentials,
  type MemoryKv,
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

async function seedSettings(
  connectionString: string,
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
  postgres = await startPostgres("step11-tenancy");
  sharedUrl = await createDatabase(postgres.url, "step11_tenancy_shared");
  enterpriseUrl = await createDatabase(postgres.url, "step11_tenancy_enterprise");

  const migrations = resolve(process.cwd(), "db/migrations");
  await applyMigrations(sharedUrl, migrations);
  await applyMigrations(enterpriseUrl, migrations);

  await withPostgresClient(postgres.url, (client) =>
    client.query("ALTER ROLE stockroom_connector PASSWORD 'tenancy-connector-only'"),
  );
  connectorSharedUrl = withCredentials(sharedUrl, "stockroom_connector", "tenancy-connector-only");
  connectorEnterpriseUrl = withCredentials(enterpriseUrl, "stockroom_connector", "tenancy-connector-only");

  kv = memoryKv();
  env = {
    HYPERDRIVE: { connectionString: connectorSharedUrl },
    HYPERDRIVE_ENTERPRISE: { connectionString: connectorEnterpriseUrl },
    learn_mcp_step_11_settings: kv.binding,
    // The search tools must use the offline embedder here: the database suite
    // has no AI binding and must never reach Workers AI.
    EMBEDDINGS_MODE: "test",
  } as unknown as Env;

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
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_playbook",
      "get_company_settings",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "submit_draft",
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
    expect(resultText(bCustomer)).toBe(resultText(guessed));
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
    expect(resultText(tooLarge)).toContain(
      `limit is ${POLICY_DOCUMENT_LIMITS.maxCharacters}`,
    );
    expect(resultText(tooLarge)).toContain("Split it");

    const tooManyRules = `# Too many\n\n${Array.from(
      { length: POLICY_DOCUMENT_LIMITS.maxRules + 1 },
      (_, index) => `${index + 1}. Rule ${index + 1}.`,
    ).join("\n")}`;
    const tooMany = await callTool(toolsA, "add_policy_document", {
      documentId: "too-many.md",
      content: tooManyRules,
    });
    expect(tooMany.isError).toBe(true);
    expect(resultText(tooMany)).toContain(
      `more than ${POLICY_DOCUMENT_LIMITS.maxRules} rules`,
    );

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

describe("cross-tenant suite: interleaved calls", () => {
  it("keeps two companies' concurrent answers apart", async () => {
    const [aOrders, bOrders, aSettings, bSettings] = await Promise.all([
      callTool(toolsA, "list_orders", { limit: 20 }),
      callTool(toolsB, "list_orders", { limit: 20 }),
      callTool(toolsA, "get_company_settings", {}),
      callTool(toolsB, "get_company_settings", {}),
    ]);

    expect((aOrders.structuredContent as { orders: Array<{ orderNumber: string }> }).orders
      .map((order) => order.orderNumber)).toEqual([COMPANY_A.orderNumber]);
    expect((bOrders.structuredContent as { orders: Array<{ orderNumber: string }> }).orders
      .map((order) => order.orderNumber).sort()).toEqual([...COMPANY_B.orderNumbers].sort());
    expect(settingsOf(aSettings).currency).not.toBe(settingsOf(bSettings).currency);
  });
});
