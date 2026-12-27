import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI } from "./widget-uris";
import { withTenantDatabase } from "./tenant-router";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareBusinessQuestion,
  describeSalesSchema,
  SUMMARY_GROUPS,
  SUMMARY_QUESTIONS,
} from "./sales-queries";
import {
  InvalidOrderCursorError,
  listOrders,
  ORDER_STATUSES,
} from "./order-queries";
import {
  createOrder,
  CREATABLE_ORDER_STATUSES,
  OrderValidationError,
} from "./order-commands";
import type { UserState } from "./user-state";
import { writeLimitError } from "./write-limit";
import { eventEnvelopeFor, publishOutboxEvents, registerEventTools } from "./event-delivery";

const questionSchema = z.enum(BUSINESS_QUESTIONS);
const questionInput = z.object({
  question: questionSchema.describe("Choose one of the named, fixed sales questions. SQL text is not accepted."),
  year: z.number().int().min(2000).max(2100).optional()
    .describe("Optionally restrict date-based results to one calendar year."),
  limit: z.number().int().min(1).max(50).default(20)
    .describe("Maximum result rows for ranked or grouped questions; defaults to 20."),
}).strict();
const businessRowSchema = z.object({
  label: z.string(),
  value: z.string(),
  detail: z.string().nullable(),
});
const answerOutput = z.object({
  question: questionSchema,
  rows: z.array(businessRowSchema),
});
const schemaOutput = z.object({
  tables: z.array(z.object({
    schema: z.string(),
    table: z.string(),
    columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
    primaryKey: z.array(z.string()),
    foreignKeys: z.array(z.object({
      columns: z.array(z.string()),
      references: z.string(),
      referencedColumns: z.array(z.string()),
    })),
  })),
});
const compareOutput = z.object({
  question: questionSchema,
  matches: z.boolean(),
  flatRows: z.array(businessRowSchema),
  normalizedRows: z.array(businessRowSchema),
  differences: z.array(z.object({
    label: z.string(),
    detail: z.string().nullable(),
    flatValue: z.string().nullable(),
    normalizedValue: z.string().nullable(),
  })),
  anomalies: z.object({
    flatSourceRows: z.number().int(),
    flatAtomicLines: z.number().int(),
    rowsWithMultipleValues: z.number().int(),
    normalizedLines: z.number().int(),
  }),
});

const orderStatusSchema = z.enum(ORDER_STATUSES);
const listOrdersInput = z.object({
  from: z.iso.date().optional()
    .describe("Earliest order date to include, inclusive, as YYYY-MM-DD."),
  to: z.iso.date().optional()
    .describe("Latest order date to include, inclusive, as YYYY-MM-DD."),
  customer: z.string().trim().min(1).max(120).optional()
    .describe("Match part of the customer name or email, case-insensitive."),
  product: z.string().trim().min(1).max(120).optional()
    .describe("Match part of a product name, case-insensitive. Returns orders with at least one matching line."),
  status: orderStatusSchema.optional()
    .describe("Only return orders in this status."),
  limit: z.number().int().min(1).max(50).default(20)
    .describe("Page size; defaults to 20 and never exceeds 50."),
  cursor: z.string().max(500).optional()
    .describe("The nextCursor from the previous page. Omit it for the first page and keep the same filters."),
}).strict().refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: "from must be on or before to",
  path: ["to"],
});
const orderRowSchema = z.object({
  orderNumber: z.string(),
  orderedAt: z.string(),
  status: orderStatusSchema,
  customerName: z.string(),
  customerEmail: z.string().nullable(),
  total: z.string(),
  lineCount: z.number().int(),
});
const listOrdersOutput = z.object({
  orders: z.array(orderRowSchema),
  nextCursor: z.string().nullable(),
});
const summaryInput = z.object({
  groupBy: z.enum(SUMMARY_GROUPS)
    .describe("Group totals by calendar month, product, or customer."),
  year: z.number().int().min(2000).max(2100).optional()
    .describe("Optionally restrict totals to one calendar year."),
  limit: z.number().int().min(1).max(50).default(20)
    .describe("Maximum grouped rows to return; defaults to 20."),
}).strict();
const summaryOutput = z.object({
  groupBy: z.enum(SUMMARY_GROUPS),
  rows: z.array(businessRowSchema),
});

const createOrderLineInput = z.object({
  productName: z.string().trim().min(1).max(120)
    .describe("Exact product name from this company's catalog."),
  quantity: z.number().int().min(1).max(100_000)
    .describe("Whole units to order; at least 1."),
}).strict();
const createOrderInput = z.object({
  customerEmail: z.email().max(320)
    .describe("Exact email of an existing customer in this company."),
  orderedAt: z.iso.date()
    .default(() => new Date().toISOString().slice(0, 10))
    .describe("Order date as YYYY-MM-DD; defaults to today in UTC."),
  status: z.enum(CREATABLE_ORDER_STATUSES).default("pending")
    .describe("New orders start as pending or paid."),
  lines: z.array(createOrderLineInput).min(1).max(50)
    .describe("One to fifty lines. Each line copies the product's current catalog price."),
}).strict();
const createdOrderLineSchema = z.object({
  lineNumber: z.number().int(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPriceAtSale: z.string(),
  lineTotal: z.string(),
});
const createOrderOutput = z.object({
  orderNumber: z.string(),
  orderedAt: z.string(),
  status: z.enum(CREATABLE_ORDER_STATUSES),
  customerName: z.string(),
  customerEmail: z.string(),
  lines: z.array(createdOrderLineSchema),
  lineCount: z.number().int(),
  total: z.string(),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function describeRows(rows: Array<{ label: string; value: string; detail: string | null }>): string {
  return rows.length === 0
    ? "No matching sales rows were found for this company."
    : rows.map((row) => `${row.label}: ${row.value}${row.detail ? ` (${row.detail})` : ""}`).join("\n");
}

/** Register read-only schema and fixed-question tools for the verified tenant. */
export function registerSalesTools(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
  userState: DurableObjectStub<UserState>,
): void {
  registerEventTools(server, env, ctx);
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description: "Use this when someone asks how Stockroom sales data is organized or how its tables relate. Returns table names, columns, primary keys and foreign keys for the shared schema; it never returns business rows. All companies use this same schema.",
      inputSchema: z.object({}),
      outputSchema: schemaOutput,
      annotations: { title: "Describe sales schema", readOnlyHint: true },
    },
    async () => {
      try {
        const tables = await withTenantDatabase(env, ctx, describeSalesSchema);
        return {
          content: [{ type: "text", text: `The shared sales schema has ${tables.length} tables. Primary and foreign keys are included in the structured result.` }],
          structuredContent: { tables },
        };
      } catch (error) {
        console.error("Could not describe sales schema.");
        return toolError("Could not read the sales schema right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a named sales question",
      description: "Use this for predefined, focused business questions that the named question list supports (for example monthly revenue, top products or order counts). Choose exactly one question enum; each option runs its own fixed, parameterized SQL and returns that question's focused result without a chart. For grouped sales totals shown as a SalesChart, use get_sales_summary instead. Results are filtered to the company from the verified sign-in. Never send SQL or a company ID.",
      inputSchema: questionInput,
      outputSchema: answerOutput,
      annotations: { title: "Answer a sales question", readOnlyHint: true },
    },
    async ({ question, year, limit }) => {
      try {
        const rows = await withTenantDatabase(env, ctx, (tenantClient) =>
          answerBusinessQuestion(tenantClient, ctx.orgId, question, { year, limit }),
        );
        return {
          content: [{ type: "text", text: describeRows(rows) }],
          structuredContent: { question, rows },
        };
      } catch (error) {
        console.error("Could not answer sales question.");
        return toolError("Could not answer that sales question right now. Retry shortly.");
      }
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description: "Opens an interactive OrderForm for human review before anything is submitted. For every request to create or record a single order, call this even when all details were provided; the user reviews and submits the order in the form. For building an order across chat messages in the chat-managed draft instead, use add_to_draft. Never call create_order directly; it is an app-only helper that the form invokes only after the user presses Create order.",
      inputSchema: z.object({}),
      outputSchema: z.object({ ready: z.boolean() }),
      annotations: { title: "Open order form", readOnlyHint: true },
      _meta: { ui: { resourceUri: ORDER_FORM_URI } },
    },
    async () => ({
      content: [{ type: "text", text: "The order form is ready. The user can review and submit the order there." }],
      structuredContent: { ready: true },
    }),
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description: "Returns individual orders newest first in a pageable OrdersTable, with order totals and line counts. Supports inclusive date ranges, customer name or email, product name, and status filters; pages contain at most 50 orders. Results belong to the verified company. Never send SQL or a company ID.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: { title: "List orders", readOnlyHint: true },
      // The host fetches this ui:// resource and renders it beside the result.
      _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
    },
    async ({ from, to, customer, product, status, limit, cursor }) => {
      try {
        const page = await withTenantDatabase(env, ctx, (tenantClient) =>
          listOrders(tenantClient, ctx.orgId, {
            from,
            to,
            customer,
            product,
            status,
            limit,
            cursor,
          }),
        );
        const more = page.nextCursor
          ? ", with more available. Pass nextCursor to continue."
          : ".";
        const summary = page.orders.length === 0
          ? "No orders matched those filters for this company."
          : `Showing ${page.orders.length} order(s)${more}`;
        return {
          content: [{
            type: "text",
            // Some MCP clients show only text content, so include the rows and
            // opaque cursor there as well as in structuredContent.
            text: `${summary}\nPage data (including nextCursor):\n${JSON.stringify(page, null, 2)}`,
          }],
          structuredContent: page,
        };
      } catch (error) {
        if (error instanceof InvalidOrderCursorError) {
          return toolError(error.message);
        }
        console.error("Could not list orders.");
        return toolError("Could not list orders right now. Retry shortly.");
      }
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Chart sales totals",
      description: "Returns grouped sales summaries and chart-oriented results: sales totals grouped by exactly one of calendar month, product, or customer, rendered as a SalesChart with exact values in a data table. Use this when the user wants a chart or grouped sales summary; for one predefined, focused question without a chart, use answer_business_question instead. Optionally restrict to one calendar year and set a row limit. Results belong to the verified company. Never send SQL or a company ID.",
      inputSchema: summaryInput,
      outputSchema: summaryOutput,
      annotations: { title: "Get sales summary", readOnlyHint: true },
      _meta: { ui: { resourceUri: SALES_CHART_URI } },
    },
    async ({ groupBy, year, limit }) => {
      try {
        const rows = await withTenantDatabase(env, ctx, (tenantClient) =>
          answerBusinessQuestion(tenantClient, ctx.orgId, SUMMARY_QUESTIONS[groupBy], { year, limit }),
        );
        const result = { groupBy, rows };
        return {
          content: [{
            type: "text",
            text: `${rows.length === 0
              ? `No sales totals by ${groupBy} were found for this company.`
              : `Sales totals by ${groupBy}: ${rows.length} row(s).`}\nSummary data:\n${JSON.stringify(result, null, 2)}`,
          }],
          structuredContent: result,
        };
      } catch (error) {
        console.error("Could not get sales summary.");
        return toolError("Could not get the sales summary right now. Retry shortly.");
      }
    },
  );

  registerAppTool(
    server,
    "create_order",
    {
      title: "Create an order",
      description: "App-only order submission helper for the OrderForm widget. The widget calls this only after the user reviews the form and presses Create order. Requires an existing customer's exact email and one to fifty exact product names with whole quantities; prices are copied from the catalog and the order header and lines are inserted in one transaction. The company comes from verified sign-in. Never accept a company ID, SQL, or a client-supplied price.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      annotations: {
        title: "Create order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ customerEmail, orderedAt, status, lines }) => {
      const limited = await writeLimitError(userState);
      if (limited) return limited;
      try {
        const created = await withTenantDatabase(env, ctx, (tenantClient) =>
          createOrder(tenantClient, ctx.orgId, {
            customerEmail,
            orderedAt,
            status,
            lines,
          }, eventEnvelopeFor(ctx)),
        );
        const { outboxEventIds, ...order } = created;
        // Queue work begins only after Neon commits. A failed send leaves the
        // outbox untouched and a later publish attempt can retry it.
        await publishOutboxEvents(env, eventEnvelopeFor(ctx), outboxEventIds);
        return {
          content: [{
            type: "text",
            text: `Created order ${order.orderNumber} for ${order.customerName} with ${order.lineCount} line(s), total ${order.total}.\nOrder details:\n${JSON.stringify(order, null, 2)}`,
          }],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof OrderValidationError) {
          return toolError(error.message);
        }
        console.error("Could not create order.");
        return toolError("Could not create the order right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized sales",
      description: "Use this to check whether one named business question gives the same answer from the original spreadsheet table and the normalized tables. Choose a fixed question enum; the tool compares tenant-scoped results and reports source-row, atomic-line and multi-value-cell counts. It accepts no SQL and changes no data.",
      inputSchema: questionInput,
      outputSchema: compareOutput,
      annotations: { title: "Compare sales designs", readOnlyHint: true },
    },
    async ({ question, year, limit }) => {
      try {
        const comparison = await withTenantDatabase(env, ctx, (tenantClient) =>
          compareBusinessQuestion(tenantClient, ctx.orgId, question, { year, limit }),
        );
        const summary = comparison.matches
          ? `The flat and normalized designs agree for ${question}.`
          : `The designs differ for ${question} in ${comparison.differences.length} result row(s).`;
        return {
          content: [{ type: "text", text: `${summary} Flat rows: ${comparison.anomalies.flatSourceRows}; atomic flat lines: ${comparison.anomalies.flatAtomicLines}; rows with multiple values: ${comparison.anomalies.rowsWithMultipleValues}; normalized lines: ${comparison.anomalies.normalizedLines}.` }],
          structuredContent: comparison,
        };
      } catch (error) {
        console.error("Could not compare sales designs.");
        return toolError("Could not compare the sales designs right now. Retry shortly.");
      }
    },
  );
}
