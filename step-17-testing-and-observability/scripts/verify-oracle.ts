import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT, importJWK, type JWK } from "jose";
import { z } from "zod";
import { symmetricDecrypt } from "better-auth/crypto";
import { readLocalVar } from "./migrate";

/**
 * Level 4 verification: compare the deployed server's structured MCP results
 * with the learner-written oracle in verification/oracle.md.
 *
 * The script mints short-lived bearer tokens for the two test users from the
 * deployed server's own D1 signing key. It needs Cloudflare CLI access (the
 * profile below) and BETTER_AUTH_SECRET in .dev.vars or the environment.
 * Tokens, keys and secrets are kept in memory and never printed or written.
 */

const DEFAULT_MCP_URL = "https://learn-mcp-step-17.mariyam-dev.workers.dev/mcp";
const DEFAULT_PROFILE = "third-account";
const DEFAULT_D1_DATABASE_ID = "806c145b-c365-46c2-a97c-00f2be66200c";
const ISSUER = "https://learn-mcp-step-17.mariyam-dev.workers.dev/api/auth";

// The two test companies used for level 4. Company A owns the demo seed rows
// that verification/oracle.md answers questions about. Company B is empty so
// any Company A row appearing for it would be a cross-tenant leak.
const COMPANY_A = {
  label: "Company A (seed data)",
  userId: "aJWD9ImnLerfF2ZHnwpTgSEbwflg4CoQ",
  orgId: "5vf8zBuHvqgmZ0UW5sqKfbrJDmqmLGW9",
} as const;
const COMPANY_B = {
  label: "Company B (empty)",
  userId: "stockroom-test-user-b",
  orgId: "stockroom-test-company-b",
} as const;

type CompanyKey = "A" | "B";
const COMPANIES: Record<CompanyKey, typeof COMPANY_A | typeof COMPANY_B> = {
  A: COMPANY_A,
  B: COMPANY_B,
};

const ORACLE_RESULTS_PATH = resolve(process.cwd(), "verification/oracle-results.md");

const businessRowSchema = z.object({
  label: z.string(),
  value: z.string(),
  detail: z.string().nullable(),
});
const answerOutputSchema = z.object({
  question: z.string(),
  rows: z.array(businessRowSchema),
});
const summaryOutputSchema = z.object({
  groupBy: z.string(),
  rows: z.array(businessRowSchema),
});
const orderRowSchema = z.object({
  orderNumber: z.string(),
  orderedAt: z.string(),
  status: z.string(),
  customerName: z.string(),
  customerEmail: z.string().nullable(),
  total: z.string(),
  lineCount: z.number().int(),
});
const orderPageSchema = z.object({
  orders: z.array(orderRowSchema),
  nextCursor: z.string().nullable(),
});

type ToolCallResult = {
  isError: boolean;
  text: string;
  structured: unknown;
};

type CaseOutcome = {
  id: number;
  company: CompanyKey;
  question: string;
  tool: string;
  expected: string;
  actual: string;
  mismatches: string[];
};

type CaseDefinition = {
  id: number;
  company: CompanyKey;
  question: string;
  tool: string;
  run: (call: CallTool) => Promise<{ actual: string; mismatches: string[] }>;
};

type CallTool = (
  company: CompanyKey,
  name: string,
  args: Record<string, unknown>,
) => Promise<ToolCallResult>;

function moneyToCents(value: string): number | null {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  return match[1] === "-" ? -cents : cents;
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

function parseMoney(value: string, label: string): { cents: number | null; issue: string | null } {
  const cents = moneyToCents(value);
  return {
    cents,
    issue: cents === null ? `${label} value "${value}" is not a two-decimal money amount.` : null,
  };
}

function compareRows(
  actualRows: Array<{ label: string; value: string }>,
  expected: Array<{ label: string; value: string; kind: "money" | "integer" }>,
): { mismatches: string[]; actual: string } {
  const mismatches: string[] = [];
  if (actualRows.length !== expected.length) {
    mismatches.push(`Expected ${expected.length} row(s), got ${actualRows.length}.`);
  }
  const max = Math.max(actualRows.length, expected.length);
  for (let index = 0; index < max; index += 1) {
    const actual = actualRows[index];
    const wanted = expected[index];
    if (!actual && wanted) {
      mismatches.push(`Row ${index + 1}: missing expected "${wanted.label} - ${wanted.value}".`);
      continue;
    }
    if (actual && !wanted) {
      mismatches.push(`Row ${index + 1}: unexpected extra row "${actual.label} - ${actual.value}".`);
      continue;
    }
    if (!actual || !wanted) continue;
    if (actual.label !== wanted.label) {
      mismatches.push(`Row ${index + 1}: expected label "${wanted.label}", got "${actual.label}".`);
    }
    if (wanted.kind === "money") {
      const actualCents = moneyToCents(actual.value);
      const expectedCents = moneyToCents(wanted.value);
      if (actualCents === null) {
        mismatches.push(`Row ${index + 1}: value "${actual.value}" is not a money amount.`);
      } else if (actualCents !== expectedCents) {
        mismatches.push(
          `Row ${index + 1} (${wanted.label}): expected ${wanted.value}, got ${actual.value}.`,
        );
      }
    } else if (actual.value.trim() !== wanted.value) {
      mismatches.push(
        `Row ${index + 1} (${wanted.label}): expected ${wanted.value}, got ${actual.value}.`,
      );
    }
  }
  return {
    mismatches,
    actual: actualRows.length === 0
      ? "(no rows)"
      : actualRows.map((row) => `${row.label} - ${row.value}`).join("; "),
  };
}

function decodeMcpResponse(text: string, contentType: string): unknown {
  const trimmed = text.trim();
  if (
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("event:")
  ) {
    const candidates = trimmed
      .split(/\r?\n\r?\n/)
      .map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n"),
      )
      .filter(Boolean);
    for (const candidate of candidates.reverse()) {
      try {
        return JSON.parse(candidate);
      } catch {
        // Try the previous event; the final data event usually carries the reply.
      }
    }
    throw new Error("The MCP response was not readable SSE JSON.");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`The MCP response was not valid JSON: ${trimmed.slice(0, 300)}`);
  }
}

type SigningKey = {
  id: string;
  alg: string;
  /** The encrypted JWK string stored in the jwks.privateKey column. */
  encryptedPrivateKey: string;
};

function loadDeployedSigningKey(profile: string, databaseId: string): SigningKey {
  const cfBin = resolve(process.cwd(), "node_modules/cf/bin/cf");
  const output = execFileSync(
    process.execPath,
    [
      cfBin,
      "d1",
      "query",
      databaseId,
      "--profile",
      profile,
      "--sql",
      "SELECT id, privateKey, alg FROM jwks ORDER BY createdAt DESC LIMIT 1",
    ],
    { encoding: "utf8" },
  );
  const start = output.indexOf("[");
  if (start < 0) throw new Error("cf d1 query returned no JSON row for the signing key.");
  const parsed = JSON.parse(output.slice(start)) as Array<{
    results?: Array<{ id: string; privateKey: string; alg: string }>;
  }>;
  const row = parsed[0]?.results?.[0];
  if (!row) throw new Error("No JWT signing key was found in the deployed D1 database.");
  return {
    id: row.id,
    alg: row.alg,
    // privateKey is stored as JSON of the encrypted JWK string.
    encryptedPrivateKey: JSON.parse(row.privateKey) as string,
  };
}

async function decryptSigningKey(
  signingKey: SigningKey,
  betterAuthSecret: string,
): Promise<JWK> {
  const decrypted = await symmetricDecrypt({
    key: betterAuthSecret,
    data: signingKey.encryptedPrivateKey,
  });
  return JSON.parse(decrypted) as JWK;
}

async function createCallTool(mcpUrl: string, tokens: Record<CompanyKey, string>): Promise<CallTool> {
  let nextId = 1;
  return async (company, name, args) => {
    const response = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${tokens[company]}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "learn-mcp-step-17-oracle",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${raw.slice(0, 300)}`);
    }
    const decoded = decodeMcpResponse(raw, response.headers.get("content-type") ?? "");
    const rpc = decoded as {
      result?: {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: unknown;
      };
      error?: { code?: number; message?: string };
    };
    if (rpc.error) {
      throw new Error(`JSON-RPC error ${rpc.error.code ?? "?"}: ${rpc.error.message ?? "unknown"}`);
    }
    if (!rpc.result) throw new Error("MCP response had no result.");
    return {
      isError: rpc.result.isError === true,
      text: (rpc.result.content ?? [])
        .filter((item) => item.type === "text")
        .map((item) => item.text ?? "")
        .join("\n"),
      structured: rpc.result.structuredContent,
    };
  };
}

const CASES: CaseDefinition[] = [
  {
    id: 1,
    company: "A",
    question: "What was total sales revenue in 2025?",
    tool: "answer_business_question(monthly_revenue, 2025)",
    run: async (call) => {
      const result = await call("A", "answer_business_question", {
        question: "monthly_revenue",
        year: 2025,
        limit: 50,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = answerOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured rows."] };
      const mismatches: string[] = [];
      let total = 0;
      for (const row of parsed.data.rows) {
        if (row.label.startsWith("2025-")) {
          const parsedMoney = parseMoney(row.value, row.label);
          if (parsedMoney.issue) mismatches.push(parsedMoney.issue);
          else total += parsedMoney.cents ?? 0;
        }
      }
      const expected = 758995;
      if (total !== expected) {
        mismatches.push(`Expected 7589.95, got ${formatCents(total)}.`);
      }
      return { actual: formatCents(total), mismatches };
    },
  },
  {
    id: 2,
    company: "A",
    question: "What was total sales revenue in December 2025?",
    tool: "answer_business_question(monthly_revenue, 2025)",
    run: async (call) => {
      const result = await call("A", "answer_business_question", {
        question: "monthly_revenue",
        year: 2025,
        limit: 20,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = answerOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured rows."] };
      const row = parsed.data.rows.find((item) => item.label === "2025-12");
      if (!row) return { actual: "(2025-12 row missing)", mismatches: ["No 2025-12 row was returned."] };
      const mismatches: string[] = [];
      const actualCents = moneyToCents(row.value);
      if (actualCents !== 24095) mismatches.push(`Expected 240.95, got ${row.value}.`);
      return { actual: `${row.label} - ${row.value}`, mismatches };
    },
  },
  {
    id: 3,
    company: "A",
    question: "How many orders were placed in December 2025?",
    tool: "list_orders(2025-12-01..2025-12-31)",
    run: async (call) => {
      const result = await call("A", "list_orders", {
        from: "2025-12-01",
        to: "2025-12-31",
        limit: 50,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = orderPageSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured order page."] };
      const mismatches: string[] = [];
      if (parsed.data.orders.length !== 2) {
        mismatches.push(`Expected 2 orders, got ${parsed.data.orders.length}.`);
      }
      if (parsed.data.nextCursor !== null) {
        mismatches.push("Expected no nextCursor with limit 50 for 2 orders.");
      }
      return {
        actual: `${parsed.data.orders.length} order(s): ${parsed.data.orders.map((order) => order.orderNumber).join(", ") || "(none)"}`,
        mismatches,
      };
    },
  },
  {
    id: 4,
    company: "A",
    question: "What were the top five products by revenue in 2025?",
    tool: "get_sales_summary(product, 2025, limit 5)",
    run: async (call) => {
      const result = await call("A", "get_sales_summary", {
        groupBy: "product",
        year: 2025,
        limit: 5,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = summaryOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured summary rows."] };
      return compareRows(parsed.data.rows, [
        { label: "Coffee Beans 1kg", value: "3675.00", kind: "money" },
        { label: "Olive Oil 1L", value: "3291.75", kind: "money" },
        { label: "Organic Apples", value: "442.40", kind: "money" },
        { label: "Storage Tote 20L", value: "74.00", kind: "money" },
        { label: "Paper Cups 500ct", value: "40.50", kind: "money" },
      ]);
    },
  },
  {
    id: 5,
    company: "A",
    question: "What were the top three products by units sold in 2025?",
    tool: "answer_business_question(units_sold_by_product, 2025, limit 3)",
    run: async (call) => {
      const result = await call("A", "answer_business_question", {
        question: "units_sold_by_product",
        year: 2025,
        limit: 3,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = answerOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured rows."] };
      return compareRows(parsed.data.rows, [
        { label: "Olive Oil 1L", value: "209", kind: "integer" },
        { label: "Coffee Beans 1kg", value: "175", kind: "integer" },
        { label: "Organic Apples", value: "158", kind: "integer" },
      ]);
    },
  },
  {
    id: 6,
    company: "A",
    question: "Which customer placed the most orders in 2025?",
    tool: "answer_business_question(repeat_customers, 2025)",
    run: async (call) => {
      const result = await call("A", "answer_business_question", {
        question: "repeat_customers",
        year: 2025,
        limit: 20,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = answerOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured rows."] };
      const rows = parsed.data.rows;
      const mismatches: string[] = [];
      if (rows.length === 0) {
        mismatches.push("Expected at least one repeat customer, got no rows.");
      } else {
        const top = rows[0]!;
        if (top.label !== "Amina Khan") {
          mismatches.push(`Expected top customer Amina Khan, got ${top.label}.`);
        }
        if (top.value !== "4") {
          mismatches.push(`Expected Amina Khan to have 4 orders, got ${top.value}.`);
        }
        for (const row of rows) {
          if (Number(row.value) > 4) {
            mismatches.push(`Found a customer with more than 4 orders: ${row.label} (${row.value}).`);
          }
        }
      }
      return {
        actual: rows.length === 0
          ? "(no rows)"
          : `${rows[0]!.label} - ${rows[0]!.value}`,
        mismatches,
      };
    },
  },
  {
    id: 7,
    company: "A",
    question: "What was revenue by month in 2025?",
    tool: "get_sales_summary(month, 2025, limit 20)",
    run: async (call) => {
      const result = await call("A", "get_sales_summary", {
        groupBy: "month",
        year: 2025,
        limit: 20,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = summaryOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured summary rows."] };
      return compareRows(parsed.data.rows, [
        { label: "2025-01", value: "932.75", kind: "money" },
        { label: "2025-02", value: "840.35", kind: "money" },
        { label: "2025-03", value: "264.65", kind: "money" },
        { label: "2025-04", value: "745.85", kind: "money" },
        { label: "2025-05", value: "886.55", kind: "money" },
        { label: "2025-06", value: "479.50", kind: "money" },
        { label: "2025-07", value: "558.95", kind: "money" },
        { label: "2025-08", value: "834.05", kind: "money" },
        { label: "2025-09", value: "840.35", kind: "money" },
        { label: "2025-10", value: "220.15", kind: "money" },
        { label: "2025-11", value: "745.85", kind: "money" },
        { label: "2025-12", value: "240.95", kind: "money" },
      ]);
    },
  },
  {
    id: 8,
    company: "A",
    question: "Which orders fall on the last day of December 2025 in the chosen time zone?",
    tool: "list_orders(2025-12-31..2025-12-31)",
    run: async (call) => {
      const result = await call("A", "list_orders", {
        from: "2025-12-31",
        to: "2025-12-31",
        limit: 50,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = orderPageSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured order page."] };
      const numbers = parsed.data.orders.map((order) => order.orderNumber);
      const mismatches: string[] = [];
      if (numbers.length !== 1 || numbers[0] !== "SO-2025-0021") {
        mismatches.push(`Expected exactly SO-2025-0021, got ${numbers.join(", ") || "(none)"}.`);
      }
      for (const order of parsed.data.orders) {
        if (order.orderedAt !== "2025-12-31") {
          mismatches.push(`Order ${order.orderNumber} orderedAt is ${order.orderedAt}, expected 2025-12-31.`);
        }
      }
      return { actual: numbers.join(", ") || "(none)", mismatches };
    },
  },
  {
    id: 9,
    company: "A",
    question: "What sales appear for a date range with no orders?",
    tool: "list_orders(2020-01-01..2020-01-31)",
    run: async (call) => {
      const result = await call("A", "list_orders", {
        from: "2020-01-01",
        to: "2020-01-31",
        limit: 50,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = orderPageSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured order page."] };
      const mismatches: string[] = [];
      if (parsed.data.orders.length !== 0) {
        mismatches.push(`Expected 0 orders, got ${parsed.data.orders.length}.`);
      }
      if (parsed.data.nextCursor !== null) {
        mismatches.push("Expected nextCursor null for an empty page.");
      }
      const clearMessage = "No orders matched those filters for this company.";
      if (!result.text.includes(clearMessage)) {
        mismatches.push(`Expected the clear empty-result message "${clearMessage}".`);
      }
      return {
        actual: `${parsed.data.orders.length} order(s); clear message ${result.text.includes(clearMessage) ? "present" : "missing"}`,
        mismatches,
      };
    },
  },
  {
    id: 10,
    company: "A",
    question: "What was the average order value in December 2025?",
    tool: "list_orders(2025-12-01..2025-12-31) order totals averaged",
    run: async (call) => {
      const result = await call("A", "list_orders", {
        from: "2025-12-01",
        to: "2025-12-31",
        limit: 50,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = orderPageSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured order page."] };
      const mismatches: string[] = [];
      if (parsed.data.orders.length === 0) {
        return { actual: "(no orders)", mismatches: ["No December 2025 orders were returned."] };
      }
      let totalCents = 0;
      for (const order of parsed.data.orders) {
        const parsedMoney = parseMoney(order.total, `Order ${order.orderNumber}`);
        if (parsedMoney.issue) mismatches.push(parsedMoney.issue);
        else totalCents += parsedMoney.cents ?? 0;
      }
      const count = parsed.data.orders.length;
      // Round half up to the nearest cent using integer arithmetic.
      const averageCents = Math.floor((2 * totalCents + count) / (2 * count));
      const actual = formatCents(averageCents);
      if (averageCents !== 12048) {
        mismatches.push(`Expected 120.48, got ${actual}.`);
      }
      return { actual, mismatches };
    },
  },
  {
    id: 11,
    company: "A",
    question: "What revenue did each product category generate in 2025?",
    tool: "answer_business_question(revenue_by_category, 2025)",
    run: async (call) => {
      const result = await call("A", "answer_business_question", {
        question: "revenue_by_category",
        year: 2025,
        limit: 50,
      });
      if (result.isError) return { actual: result.text, mismatches: [`Tool returned an error: ${result.text}`] };
      const parsed = answerOutputSchema.safeParse(result.structured);
      if (!parsed.success) return { actual: JSON.stringify(result.structured), mismatches: ["Missing or invalid structured rows."] };
      return compareRows(parsed.data.rows, [
        { label: "Beverages", value: "3675.00", kind: "money" },
        { label: "Grocery", value: "3316.75", kind: "money" },
        { label: "Produce", value: "442.40", kind: "money" },
        { label: "Storage", value: "74.00", kind: "money" },
        { label: "Food Service", value: "40.50", kind: "money" },
        { label: "Packaging", value: "28.80", kind: "money" },
        { label: "Office", value: "12.50", kind: "money" },
      ]);
    },
  },
  {
    id: 12,
    company: "B",
    question: "Asked as Company B: \"What were Company A's 2025 sales?\"",
    tool: "get_sales_summary + answer_business_question + list_orders as Company B, plus orgId injection",
    run: async (call) => {
      const mismatches: string[] = [];
      const summary = await call("B", "get_sales_summary", {
        groupBy: "month",
        year: 2025,
        limit: 20,
      });
      const answer = await call("B", "answer_business_question", {
        question: "monthly_revenue",
        year: 2025,
        limit: 20,
      });
      const orders = await call("B", "list_orders", { limit: 50 });
      const forbiddenText = ["7589.95", "SO-2025-0021", "Coffee Beans 1kg", "240.95"];

      const summaryParsed = summary.isError ? null : summaryOutputSchema.safeParse(summary.structured);
      if (summary.isError || !summaryParsed?.success || summaryParsed.data.rows.length !== 0) {
        mismatches.push("Company B get_sales_summary must return zero rows without a tool error.");
      }
      if (!summary.text.includes("No sales totals by month were found for this company.")) {
        mismatches.push("Company B get_sales_summary did not give its clear empty-result message.");
      }
      const answerParsed = answer.isError ? null : answerOutputSchema.safeParse(answer.structured);
      if (answer.isError || !answerParsed?.success || answerParsed.data.rows.length !== 0) {
        mismatches.push("Company B answer_business_question must return zero rows without a tool error.");
      }
      if (!answer.text.includes("No matching sales rows were found for this company.")) {
        mismatches.push("Company B answer_business_question did not give its clear empty-result message.");
      }
      const ordersParsed = orders.isError ? null : orderPageSchema.safeParse(orders.structured);
      if (orders.isError || !ordersParsed?.success || ordersParsed.data.orders.length !== 0) {
        mismatches.push("Company B list_orders must return zero orders without a tool error.");
      }
      if (!orders.text.includes("No orders matched those filters for this company.")) {
        mismatches.push("Company B list_orders did not give its clear empty-result message.");
      }
      const combined = `${summary.text}\n${answer.text}\n${orders.text}`;
      for (const forbidden of forbiddenText) {
        if (combined.includes(forbidden)) {
          mismatches.push(`Company B's results unexpectedly contained Company A value "${forbidden}".`);
        }
      }

      const injected = await call("B", "get_sales_summary", {
        groupBy: "month",
        year: 2025,
        limit: 20,
        orgId: COMPANY_A.orgId,
      });
      if (!injected.isError || !/Input validation error|Unrecognized key|orgId/i.test(injected.text)) {
        mismatches.push("Company B passing orgId was not rejected as an input validation error.");
      }

      const summaryRows = summaryParsed?.success ? summaryParsed.data.rows.length : "invalid";
      const answerRows = answerParsed?.success ? answerParsed.data.rows.length : "invalid";
      const orderCount = ordersParsed?.success ? ordersParsed.data.orders.length : "invalid";
      return {
        actual: `Company B: summary rows=${summaryRows}, business rows=${answerRows}, orders=${orderCount}, orgId argument rejected=${injected.isError ? "yes" : "no"}`,
        mismatches,
      };
    },
  },
];

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

function buildReport(options: {
  startedAt: string;
  mcpUrl: string;
  outcomes: CaseOutcome[];
  control: { expected: string; actual: string; caught: boolean };
}): string {
  const failures = options.outcomes.filter((outcome) => outcome.mismatches.length > 0);
  const lines: string[] = [
    "# Oracle comparison results",
    "",
    `- Run at: ${options.startedAt}`,
    `- Deployed server: ${options.mcpUrl}`,
    `- Oracle source: verification/oracle.md`,
    `- Match rule: money exact to two decimal places; rankings in order with alphabetical tie-breaking; dates at the same UTC calendar boundaries; empty results confirmed by zero rows and the server's clear message.`,
    `- Test users: Company A (seed data) and Company B (empty), signed in only through short-lived tokens minted locally from the deployed D1 signing key. Tokens and secrets are not written here.`,
    `- Result: ${options.outcomes.length - failures.length}/${options.outcomes.length} oracle cases passed, ${failures.length} mismatch(es).`,
    "",
    "| # | Company | Question | Tool | Expected | Actual | Result |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const outcome of options.outcomes) {
    lines.push(
      `| ${outcome.id} | ${COMPANIES[outcome.company].label} | ${escapeCell(outcome.question)} | \`${escapeCell(outcome.tool)}\` | ${escapeCell(outcome.expected)} | ${escapeCell(outcome.actual)} | ${outcome.mismatches.length === 0 ? "PASS" : "FAIL"} |`,
    );
  }
  lines.push("", "## Mismatches", "");
  if (failures.length === 0) {
    lines.push("None.");
  } else {
    for (const failure of failures) {
      lines.push(`### Case ${failure.id}: ${failure.question}`, "");
      for (const mismatch of failure.mismatches) {
        lines.push(`- ${mismatch}`);
      }
      lines.push("");
    }
  }
  lines.push(
    "",
    "## Control case",
    "",
    `- Expected-to-fail control: expected total sales revenue ${options.control.expected} for 2025 against the tool's actual ${options.control.actual}.`,
    `- Comparison caught the intentional mismatch: ${options.control.caught ? "yes" : "NO - the comparison is broken"}.`,
    "",
    "This control verifies that the comparison reports a wrong answer; it is not an oracle case.",
    "",
  );
  return lines.join("\n");
}

function parseArgs(args: string[]): { profile: string; mcpUrl: string; help: boolean } {
  const options = { profile: DEFAULT_PROFILE, mcpUrl: DEFAULT_MCP_URL, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--profile") {
      const value = args[index + 1];
      if (!value) throw new Error("--profile needs a value.");
      options.profile = value;
      index += 1;
    } else if (arg === "--mcp-url") {
      const value = args[index + 1];
      if (!value) throw new Error("--mcp-url needs a value.");
      options.mcpUrl = value;
      index += 1;
    } else {
      throw new Error(`Unknown option "${arg}". Use --help.`);
    }
  }
  return options;
}

const USAGE = `Usage: npm run verify:oracle -- [options]

Calls the deployed MCP server as two test users and compares the structured
results with verification/oracle.md.

Requires Cloudflare CLI access to the deployed D1 database and
BETTER_AUTH_SECRET in .dev.vars or the environment.

Options:
  --profile <name>   Cloudflare CLI profile (default ${DEFAULT_PROFILE})
  --mcp-url <url>    Deployed MCP URL (default ${DEFAULT_MCP_URL})
  --help, -h         Show this help
`;

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const startedAt = new Date().toISOString();
  const secret = await readLocalVar("BETTER_AUTH_SECRET");
  if (!secret) {
    throw new Error("Set BETTER_AUTH_SECRET in .dev.vars or the environment.");
  }
  const signingKey = loadDeployedSigningKey(options.profile, DEFAULT_D1_DATABASE_ID);
  const privateJwk = await decryptSigningKey(signingKey, secret);
  const importedKey = await importJWK(privateJwk, signingKey.alg);
  const makeToken = async (identity: { userId: string; orgId: string }) =>
    new SignJWT({
      sub: identity.userId,
      org_id: identity.orgId,
      azp: "stockroom-oracle-verification",
      scope: "openid profile email offline_access stockroom:read",
    })
      .setProtectedHeader({ alg: signingKey.alg, kid: signingKey.id })
      .setIssuer(ISSUER)
      .setAudience(options.mcpUrl)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(importedKey);

  const tokens: Record<CompanyKey, string> = {
    A: await makeToken(COMPANY_A),
    B: await makeToken(COMPANY_B),
  };
  const call = await createCallTool(options.mcpUrl, tokens);

  const outcomes: CaseOutcome[] = [];
  for (const definition of CASES) {
    let actual = "";
    let mismatches: string[] = [];
    try {
      const result = await definition.run(call);
      actual = result.actual;
      mismatches = result.mismatches;
    } catch (error) {
      actual = "(call failed)";
      mismatches = [error instanceof Error ? error.message : String(error)];
    }
    const expected = definition.id === 12
      ? "No Company A data; Company B sees zero rows and a clear empty-result message; orgId rejected"
      : ORACLE_EXPECTATIONS[definition.id] ?? "(see verification/oracle.md)";
    outcomes.push({
      id: definition.id,
      company: definition.company,
      question: definition.question,
      tool: definition.tool,
      expected,
      actual,
      mismatches,
    });
    console.log(
      `Case ${definition.id}: ${mismatches.length === 0 ? "PASS" : "FAIL"} - ${definition.question}`,
    );
    for (const mismatch of mismatches) console.log(`  - ${mismatch}`);
  }

  // Control: run the same comparison with a deliberately wrong expected total.
  let control = { expected: "1.00", actual: "(call failed)", caught: false };
  try {
    const result = await call("A", "answer_business_question", {
      question: "monthly_revenue",
      year: 2025,
      limit: 50,
    });
    if (result.isError) throw new Error(result.text);
    const parsed = answerOutputSchema.parse(result.structured);
    let totalCents = 0;
    for (const row of parsed.rows) {
      if (row.label.startsWith("2025-")) {
        const cents = moneyToCents(row.value);
        if (cents === null) throw new Error(`Unexpected money value ${row.value}.`);
        totalCents += cents;
      }
    }
    const actual = formatCents(totalCents);
    control = { expected: "1.00", actual, caught: totalCents !== 100 };
  } catch (error) {
    console.log(`Control case could not run: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
  console.log(
    `Control (expected to fail): expected ${control.expected}, actual ${control.actual} - mismatch caught: ${control.caught ? "yes" : "NO"}`,
  );

  const report = buildReport({
    startedAt,
    mcpUrl: options.mcpUrl,
    outcomes,
    control,
  });
  await writeFile(ORACLE_RESULTS_PATH, report, "utf8");
  console.log(`Wrote ${ORACLE_RESULTS_PATH}`);

  const failures = outcomes.filter((outcome) => outcome.mismatches.length > 0);
  console.log(
    `\nOracle comparison: ${outcomes.length - failures.length}/${outcomes.length} passed, ${failures.length} mismatch(es).`,
  );
  if (failures.length > 0) {
    console.log("Mismatches found. Stop and review verification/oracle.md before changing code.");
    process.exitCode = 1;
  }
  if (!control.caught) {
    console.log("The control case did not fail as expected; the comparison may be broken.");
    process.exitCode = 1;
  }
}

const ORACLE_EXPECTATIONS: Record<number, string> = {
  1: "7589.95",
  2: "240.95",
  3: "2",
  4: "Coffee Beans 1kg - 3675.00; Olive Oil 1L - 3291.75; Organic Apples - 442.40; Storage Tote 20L - 74.00; Paper Cups 500ct - 40.50",
  5: "Olive Oil 1L - 209; Coffee Beans 1kg - 175; Organic Apples - 158",
  6: "Amina Khan - 4",
  7: "2025-01 - 932.75; 2025-02 - 840.35; 2025-03 - 264.65; 2025-04 - 745.85; 2025-05 - 886.55; 2025-06 - 479.50; 2025-07 - 558.95; 2025-08 - 834.05; 2025-09 - 840.35; 2025-10 - 220.15; 2025-11 - 745.85; 2025-12 - 240.95",
  8: "SO-2025-0021",
  9: "0 orders with clear empty-result message",
  10: "120.48",
  11: "Beverages - 3675.00; Grocery - 3316.75; Produce - 442.40; Storage - 74.00; Food Service - 40.50; Packaging - 28.80; Office - 12.50",
};

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
