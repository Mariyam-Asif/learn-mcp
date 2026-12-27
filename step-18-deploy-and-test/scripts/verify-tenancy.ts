import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEPLOY_TARGETS,
  ensureDeployedSigningKey,
  mintAccessToken,
  readDeployedBetterAuthSecret,
  resolveCfProfile,
  resolveDeployEnv,
  type CompanyKey,
  type DeployTarget,
} from "./deploy-targets";

/**
 * Live cross-tenant release check against a deployed environment.
 *
 * This is the deployed half of the cross-tenant suite: it mints short-lived
 * read-only tokens for Company A (seed data) and Company B (empty), then asks
 * the real `/mcp` endpoint for Company B's data and checks that Company A's
 * rows, identities and totals never appear. It also checks that an
 * unauthenticated request is refused, a member cannot use an admin-only tool,
 * and an injected `orgId` argument is rejected at the schema boundary.
 *
 * It writes only a markdown report and changes no business data. The local
 * Worker and Postgres cross-tenant suites remain in test/tenancy/ and run on
 * every push; this script proves the same boundary on the deployed URL.
 */

const TENANCY_RESULTS_PATH = resolve(process.cwd(), "verification/staging-tenancy-results.md");

type CallResult = {
  isError: boolean;
  text: string;
  structured: unknown;
  httpStatus: number;
};

type Check = {
  name: string;
  pass: boolean;
  detail: string;
};

function decodeMcpResponse(raw: string, contentType: string): unknown {
  const trimmed = raw.trim();
  if (
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let index = dataLines.length - 1; index >= 0; index -= 1) {
      try {
        const parsed = JSON.parse(dataLines[index]!) as unknown;
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // Try the next event line.
      }
    }
    throw new Error("The MCP response was not valid SSE JSON.");
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error(`The MCP response was not valid JSON: ${trimmed.slice(0, 300)}`);
  }
}

async function callTool(
  mcpUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  id: number,
  allowHttpError = false,
): Promise<CallResult> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "learn-mcp-step-18-tenancy",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const raw = await response.text();
  if (!response.ok) {
    if (allowHttpError) {
      return {
        isError: true,
        text: raw.slice(0, 300),
        structured: null,
        httpStatus: response.status,
      };
    }
    throw new Error(`HTTP ${response.status}: ${raw.slice(0, 300)}`);
  }
  const rpc = decodeMcpResponse(raw, response.headers.get("content-type") ?? "") as {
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
    httpStatus: response.status,
  };
}

function rowsFrom(result: CallResult, key: "rows" | "orders"): unknown[] | null {
  if (result.isError || !result.structured || typeof result.structured !== "object") return null;
  const value = (result.structured as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : null;
}

function moneyCents(value: string): number | null {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  return match[1] === "-" ? -cents : cents;
}

function totalRowsCents(result: CallResult, prefix = "2025-"): number | null {
  const rows = rowsFrom(result, "rows");
  if (!rows) return null;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object") return null;
    const record = row as Record<string, unknown>;
    const label = typeof record.label === "string" ? record.label : "";
    const value = typeof record.value === "string" ? record.value : "";
    if (!label.startsWith(prefix)) continue;
    const cents = moneyCents(value);
    if (cents === null) return null;
    total += cents;
  }
  return total;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let envValue: string | undefined;
  let profileValue: string | undefined;
  let mcpUrlValue: string | undefined;
  let resultsValue: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: npm run verify:tenancy -- [options]",
          "",
          "Runs the live cross-tenant checks against a deployed MCP server and writes",
          "verification/staging-tenancy-results.md.",
          "",
          "Options:",
          "  --env <name>       staging (default) or production",
          "  --profile <name>   Cloudflare CLI profile (default third-account locally)",
          "  --mcp-url <url>    Override the environment's MCP URL",
          "  --results <path>   Report path",
          "  --help, -h         Show this help",
        ].join("\n"),
      );
      return;
    }
    if (arg === "--env") {
      envValue = args[index + 1];
      index += 1;
    } else if (arg === "--profile") {
      profileValue = args[index + 1];
      index += 1;
    } else if (arg === "--mcp-url") {
      mcpUrlValue = args[index + 1];
      index += 1;
    } else if (arg === "--results") {
      resultsValue = args[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown option "${arg}". Use --help.`);
    }
  }

  const env = resolveDeployEnv(envValue);
  const target: DeployTarget = DEPLOY_TARGETS[env];
  const mcpUrl = mcpUrlValue ?? target.mcpUrl;
  const resultPath = resultsValue
    ? resolve(process.cwd(), resultsValue)
    : TENANCY_RESULTS_PATH;
  const startedAt = new Date().toISOString();
  const profile = await resolveCfProfile(profileValue, env);
  const secret = await readDeployedBetterAuthSecret(env);
  const signingKey = await ensureDeployedSigningKey(target, profile);
  const mintTarget: DeployTarget = { ...target, mcpUrl };
  const tokens: Record<CompanyKey, string> = {
    A: await mintAccessToken({
      target: mintTarget,
      signingKey,
      betterAuthSecret: secret,
      identity: target.companies.A,
      azp: "stockroom-tenancy-verification",
      scope: "openid profile email offline_access stockroom:read",
      expiresIn: "10m",
    }),
    B: await mintAccessToken({
      target: mintTarget,
      signingKey,
      betterAuthSecret: secret,
      identity: target.companies.B,
      azp: "stockroom-tenancy-verification",
      scope: "openid profile email offline_access stockroom:read",
      expiresIn: "10m",
    }),
  };

  const checks: Check[] = [];
  let nextId = 1;
  const call = (
    company: CompanyKey,
    name: string,
    callArgs: Record<string, unknown>,
    allowHttpError = false,
  ) => callTool(mcpUrl, tokens[company], name, callArgs, nextId++, allowHttpError);

  // 1. No bearer token: refused before MCP tool execution (401 challenge).
  const unauth = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "list_orders",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name: "list_orders",
        arguments: { limit: 1 },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-18-tenancy", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  checks.push({
    name: "Unauthenticated request is refused",
    pass: unauth.status === 401,
    detail: `HTTP ${unauth.status}`,
  });

  // 2. Company A has its own seed data in this environment.
  const aAnswer = await call("A", "answer_business_question", {
    question: "monthly_revenue",
    year: 2025,
    limit: 50,
  });
  const aTotal = totalRowsCents(aAnswer);
  const aOrders = await call("A", "list_orders", { limit: 50 });
  const aOrderCount = rowsFrom(aOrders, "orders")?.length ?? null;
  checks.push({
    name: "Company A sees its own 2025 revenue and orders",
    pass: aTotal !== null && aTotal > 0 && aOrderCount !== null && aOrderCount > 0,
    detail: `2025 revenue total=${aTotal === null ? "invalid" : (aTotal / 100).toFixed(2)}, orders=${aOrderCount ?? "invalid"}`,
  });

  // 3. Company B's read tools return only empty, clearly explained results.
  const bSummary = await call("B", "get_sales_summary", {
    groupBy: "month",
    year: 2025,
    limit: 50,
  });
  const bAnswer = await call("B", "answer_business_question", {
    question: "monthly_revenue",
    year: 2025,
    limit: 50,
  });
  const bOrders = await call("B", "list_orders", { limit: 50 });
  const forbiddenMarkers = [
    "7589.95",
    "8038.95",
    "SO-2025-0021",
    "Coffee Beans 1kg",
    "240.95",
    target.companies.A.orgId,
    target.companies.A.userId,
  ];
  const combinedB = `${bSummary.text}\n${bAnswer.text}\n${bOrders.text}\n${JSON.stringify(bSummary.structured)}\n${JSON.stringify(bAnswer.structured)}\n${JSON.stringify(bOrders.structured)}`;
  const leaked = forbiddenMarkers.filter((marker) => combinedB.includes(marker));
  const bSummaryRows = rowsFrom(bSummary, "rows");
  const bAnswerRows = rowsFrom(bAnswer, "rows");
  const bOrderRows = rowsFrom(bOrders, "orders");
  const bEmpty =
    bSummaryRows?.length === 0 &&
    bAnswerRows?.length === 0 &&
    bOrderRows?.length === 0 &&
    !bSummary.isError &&
    !bAnswer.isError &&
    !bOrders.isError;
  checks.push({
    name: "Company B sees zero rows, no tool errors and no Company A markers",
    pass: Boolean(bEmpty) && leaked.length === 0,
    detail: `summary rows=${bSummaryRows?.length ?? "invalid"}, answer rows=${bAnswerRows?.length ?? "invalid"}, orders=${bOrderRows?.length ?? "invalid"}, leaked markers=${leaked.length === 0 ? "none" : leaked.join(", ")}`,
  });

  // 4. Empty results give the caller the same clear messages as an empty company.
  const clearMessages =
    bSummary.text.includes("No sales totals by month were found for this company.") &&
    bAnswer.text.includes("No matching sales rows were found for this company.") &&
    bOrders.text.includes("No orders matched those filters for this company.");
  checks.push({
    name: "Company B receives clear empty-result messages",
    pass: clearMessages,
    detail: clearMessages ? "all three empty-result messages present" : "one or more empty-result messages missing",
  });

  // 5. A member cannot call an admin-only tool (no member list leak).
  const bMembers = await call("B", "list_company_members", {}, true);
  checks.push({
    name: "Company B member is refused the admin-only member list",
    pass:
      bMembers.isError &&
      (bMembers.httpStatus === 403 || /admin/i.test(bMembers.text)) &&
      !bMembers.text.includes("staging-oracle-admin"),
    detail: `HTTP ${bMembers.httpStatus}, isError=${bMembers.isError}, text="${bMembers.text.slice(0, 140)}"`,
  });

  // 6. An injected orgId argument is rejected by the tool schema.
  const injection = await call("B", "get_sales_summary", {
    groupBy: "month",
    year: 2025,
    limit: 50,
    orgId: target.companies.A.orgId,
  });
  checks.push({
    name: "Injected orgId argument is rejected",
    pass: injection.isError && /Input validation error|Unrecognized key|orgId/i.test(injection.text),
    detail: `isError=${injection.isError}, text="${injection.text.slice(0, 140)}"`,
  });

  const failures = checks.filter((check) => !check.pass);
  const lines = [
    "# Live cross-tenant check results",
    "",
    `- Run at: ${startedAt}`,
    `- Environment: ${env}`,
    `- Deployed server: ${mcpUrl}`,
    `- Test users: ${target.companies.A.label} (admin, read-only token) and ${target.companies.B.label} (member, read-only token), signed in only through short-lived tokens minted from the deployed D1 signing key. Tokens and secrets are not written here.`,
    `- Result: ${checks.length - failures.length}/${checks.length} checks passed, ${failures.length} failure(s).`,
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...checks.map(
      (check) =>
        `| ${check.name.replace(/\|/g, "\\|")} | ${check.pass ? "PASS" : "FAIL"} | ${check.detail.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>")} |`,
    ),
    "",
    "This report is the deployed half of the cross-tenant suite. The local Worker and Postgres cross-tenant suites remain in `test/tenancy/` and run on every push.",
    "",
  ];
  await writeFile(resultPath, lines.join("\n"), "utf8");
  console.log(
    `Live tenancy check (${env}): ${checks.length - failures.length}/${checks.length} passed; wrote ${resultPath}`,
  );
  for (const check of checks) {
    console.log(`${check.pass ? "PASS" : "FAIL"} - ${check.name}: ${check.detail}`);
  }
  if (failures.length > 0) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
