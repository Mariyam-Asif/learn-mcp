import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
  TASK_STATUS_URI,
} from "../src/widget-uris";
import { readLocalVar } from "./migrate";

/**
 * Tool-choice and widget evals for Step 18.
 *
 * Part 1 (choice-only): read the staging server's tools/list, give those tool
 * definitions to the Claude API, and check which tool and arguments the model
 * chooses for each prompt without executing any tool.
 *
 * Part 2 (read-only connector): attach the staging server through the Claude
 * API's MCP connector with only read-only tools enabled, run a short list of
 * prompts, and confirm the expected tool ran. The connector never returns MCP
 * Apps widgets, so widget checks stay in evals/manual-pass.md.
 */

export const DATASET_PATH = resolve(process.cwd(), "evals/tool-choice.json");
export const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
export const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2026-10-21";
export const MCP_CONNECTOR_BETA = "mcp-client-2026-11-21";
export const DEFAULT_CONNECTOR_LIMIT = 8;

const MCP_SERVER_NAME = "stockroom";

/**
 * The 30 tools a model can choose from. create_order is app-only (the order
 * form calls it), and confirm_action is only for a late confirmation token.
 */
export const EVALUATED_TOOLS = [
  "describe_schema",
  "answer_business_question",
  "open_order_form",
  "list_orders",
  "get_sales_summary",
  "compare_designs",
  "search_sales_policy",
  "find_products",
  "subscribe_events",
  "unsubscribe_events",
  "list_recent_events",
  "add_policy_document",
  "list_my_companies",
  "list_company_members",
  "get_company_playbook",
  "update_company_playbook",
  "get_company_settings",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "add_to_draft",
  "view_draft",
  "clear_draft",
  "submit_draft",
  "bulk_import_orders",
  "get_import_status",
  "start_sales_report",
  "generate_sales_report",
  "get_report_status",
  "approve_report",
] as const;

const EVALUATED_TOOL_SET = new Set<string>(EVALUATED_TOOLS);

/** Tools whose server annotations mark them read-only. */
const READ_ONLY_TOOL_SET = new Set<string>([
  "describe_schema",
  "answer_business_question",
  "open_order_form",
  "list_orders",
  "get_sales_summary",
  "compare_designs",
  "search_sales_policy",
  "find_products",
  "list_recent_events",
  "list_my_companies",
  "list_company_members",
  "get_company_playbook",
  "get_company_settings",
  "view_draft",
  "get_import_status",
  "get_report_status",
]);

/** Tools that must never be enabled for the connector pass. */
export const NEVER_CONNECTOR_TOOLS = new Set<string>([
  "add_to_draft",
  "clear_draft",
  "submit_draft",
  "create_order",
  "subscribe_events",
  "unsubscribe_events",
  "bulk_import_orders",
  "start_sales_report",
  "generate_sales_report",
  "confirm_action",
  "add_policy_document",
  "update_company_playbook",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "approve_report",
  // Read-only, but it only opens a widget and the connector returns no widgets.
  "open_order_form",
]);

const WIDGET_BY_TOOL: Record<string, string> = {
  open_order_form: ORDER_FORM_URI,
  list_orders: ORDERS_TABLE_URI,
  get_sales_summary: SALES_CHART_URI,
  generate_sales_report: TASK_STATUS_URI,
};

const REQUIRED_WIDGETS = [
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
  TASK_STATUS_URI,
] as const;

const primitiveSchema = z.union([z.string(), z.number(), z.boolean()]);

const matcherSchema = z.union([
  z.object({ equals: primitiveSchema }).strict(),
  z.object({ oneOf: z.array(primitiveSchema).min(1) }).strict(),
  z.object({ containsText: z.string().min(1) }).strict(),
  z
    .object({
      matches: z
        .string()
        .min(1)
        .refine(
          (pattern) => {
            try {
              new RegExp(pattern, "i");
              return true;
            } catch {
              return false;
            }
          },
          { message: "Expected a valid regular expression." },
        ),
    })
    .strict(),
  z.object({ minLength: z.number().int().min(1) }).strict(),
]);

export type PrimitiveValue = z.infer<typeof primitiveSchema>;
export type ArgMatcher = z.infer<typeof matcherSchema>;
export type ExpectedArgValue =
  | PrimitiveValue
  | ArgMatcher
  | ExpectedArgValue[]
  | { [key: string]: ExpectedArgValue };

const expectedArgValueSchema: z.ZodType<ExpectedArgValue> = z.lazy(() =>
  z.union([
    primitiveSchema,
    matcherSchema,
    z.array(expectedArgValueSchema),
    z.record(z.string(), expectedArgValueSchema),
  ]),
);

const expectedArgsSchema = z.record(z.string(), expectedArgValueSchema);

const promptSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    persona: z.enum(["sales_manager", "staff"]),
    prompt: z.string().trim().min(10),
    expectedTool: z.string().min(1),
    expectedArgs: expectedArgsSchema,
    expectedWidget: z
      .enum([ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI, TASK_STATUS_URI])
      .nullable(),
    readOnly: z.boolean(),
    connectorEligible: z.boolean(),
    notes: z.string().min(1),
  })
  .strict();

const toolEvalFileSchema = z
  .object({
    version: z.literal(1),
    description: z.string().min(1),
    prompts: z.array(promptSchema).min(1),
  })
  .strict();

export type ToolEvalPrompt = z.infer<typeof promptSchema>;
export type ToolEvalFile = z.infer<typeof toolEvalFileSchema>;

const FORBIDDEN_ARG_KEYS = new Set([
  "orgId",
  "org_id",
  "userId",
  "user_id",
  "companyId",
  "company_id",
]);

export function parseToolEval(source: string): ToolEvalFile {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw new Error(
      `evals/tool-choice.json is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const parsed = toolEvalFileSchema.parse(raw);
  if (parsed.prompts.length !== EVALUATED_TOOLS.length) {
    throw new Error(
      `evals/tool-choice.json has ${parsed.prompts.length} prompts; the eval set needs ${EVALUATED_TOOLS.length}, one per evaluated tool.`,
    );
  }

  const ids = new Set<string>();
  const tools = new Set<string>();
  const personas = new Map<string, number>();
  const widgets = new Set<string>();

  for (const prompt of parsed.prompts) {
    if (ids.has(prompt.id)) {
      throw new Error(`Prompt id "${prompt.id}" appears twice.`);
    }
    ids.add(prompt.id);

    if (!EVALUATED_TOOL_SET.has(prompt.expectedTool)) {
      throw new Error(
        `Prompt "${prompt.id}" expects unknown tool "${prompt.expectedTool}".`,
      );
    }
    if (tools.has(prompt.expectedTool)) {
      throw new Error(
        `Tool "${prompt.expectedTool}" is expected by more than one prompt; use one prompt per evaluated tool.`,
      );
    }
    tools.add(prompt.expectedTool);

    const toolIsReadOnly = READ_ONLY_TOOL_SET.has(prompt.expectedTool);
    if (prompt.readOnly !== toolIsReadOnly) {
      throw new Error(
        `Prompt "${prompt.id}" marks ${prompt.expectedTool} ${
          prompt.readOnly ? "read-only" : "not read-only"
        }, but the tool set says it is ${toolIsReadOnly ? "read-only" : "not read-only"}.`,
      );
    }
    const expectedWidget = WIDGET_BY_TOOL[prompt.expectedTool] ?? null;
    if (prompt.expectedWidget !== expectedWidget) {
      throw new Error(
        `Prompt "${prompt.id}" expects widget ${prompt.expectedWidget ?? "none"} for ${prompt.expectedTool}; expected ${expectedWidget ?? "none"}.`,
      );
    }
    if (prompt.expectedWidget) widgets.add(prompt.expectedWidget);
    if (prompt.connectorEligible) {
      if (!prompt.readOnly) {
        throw new Error(
          `Prompt "${prompt.id}" cannot be connector-eligible because ${prompt.expectedTool} is not read-only.`,
        );
      }
      if (NEVER_CONNECTOR_TOOLS.has(prompt.expectedTool)) {
        throw new Error(
          `Prompt "${prompt.id}" cannot be connector-eligible because ${prompt.expectedTool} is excluded from the connector pass.`,
        );
      }
    }

    for (const key of Object.keys(prompt.expectedArgs)) {
      if (FORBIDDEN_ARG_KEYS.has(key)) {
        throw new Error(
          `Prompt "${prompt.id}" expects forbidden argument "${key}"; company and user IDs come only from the verified token.`,
        );
      }
    }

    personas.set(prompt.persona, (personas.get(prompt.persona) ?? 0) + 1);
  }

  const missingTools = EVALUATED_TOOLS.filter((tool) => !tools.has(tool));
  if (missingTools.length > 0) {
    throw new Error(
      `evals/tool-choice.json is missing prompts for: ${missingTools.join(", ")}.`,
    );
  }
  for (const persona of ["sales_manager", "staff"] as const) {
    const count = personas.get(persona) ?? 0;
    if (count < 10) {
      throw new Error(
        `evals/tool-choice.json has ${count} ${persona} prompt(s); include at least 10 from each persona.`,
      );
    }
  }
  for (const uri of REQUIRED_WIDGETS) {
    if (!widgets.has(uri)) {
      throw new Error(
        `evals/tool-choice.json has no prompt that should show the widget ${uri}.`,
      );
    }
  }
  if (!parsed.prompts.some((prompt) => prompt.connectorEligible)) {
    throw new Error(
      "evals/tool-choice.json has no connector-eligible read-only prompt for the connector pass.",
    );
  }

  return parsed;
}

export async function loadToolEval(
  path = DATASET_PATH,
): Promise<ToolEvalFile> {
  return parseToolEval(await readFile(path, "utf8"));
}

/**
 * Compare actual tool arguments with the expected subset.
 *
 * Primitives and plain objects are exact/subset matches; expected arrays require
 * every expected item to match at least one actual item. Matcher objects let a
 * free-text field be checked for a phrase, a pattern, a set of values or a
 * minimum length.
 */
export function matchArguments(
  expected: Record<string, ExpectedArgValue> | ExpectedArgValue,
  actual: unknown,
  path = "arguments",
): { passed: boolean; mismatches: string[] } {
  const mismatches: string[] = [];

  function matches(expectedValue: ExpectedArgValue, actualValue: unknown, location: string): void {
    if (typeof expectedValue === "string" || typeof expectedValue === "number" || typeof expectedValue === "boolean") {
      if (actualValue !== expectedValue) {
        mismatches.push(
          `${location}: expected ${JSON.stringify(expectedValue)}, got ${describeValue(actualValue)}.`,
        );
      }
      return;
    }

    if (Array.isArray(expectedValue)) {
      if (!Array.isArray(actualValue)) {
        mismatches.push(`${location}: expected an array, got ${describeValue(actualValue)}.`);
        return;
      }
      for (const [index, item] of expectedValue.entries()) {
        const itemPath = `${location}[${index}]`;
        if (!actualValue.some((candidate) => matchArguments(item, candidate, itemPath).passed)) {
          mismatches.push(
            `${itemPath}: no item matched ${JSON.stringify(item)} in ${describeValue(actualValue)}.`,
          );
        }
      }
      return;
    }

    if (expectedValue !== null && typeof expectedValue === "object") {
      if (isMatcher(expectedValue)) {
        applyMatcher(expectedValue, actualValue, location, mismatches);
        return;
      }
      if (actualValue === null || typeof actualValue !== "object" || Array.isArray(actualValue)) {
        mismatches.push(`${location}: expected an object, got ${describeValue(actualValue)}.`);
        return;
      }
      const actualObject = actualValue as Record<string, unknown>;
      for (const [key, nestedExpected] of Object.entries(expectedValue)) {
        if (!Object.prototype.hasOwnProperty.call(actualObject, key)) {
          mismatches.push(`${location}.${key}: missing.`);
          continue;
        }
        matches(nestedExpected, actualObject[key], `${location}.${key}`);
      }
      return;
    }

    mismatches.push(`${location}: unsupported expectation.`);
  }

  if (typeof expected === "object" && expected !== null && !Array.isArray(expected)) {
    for (const [key, expectedValue] of Object.entries(expected)) {
      const actualObject = actual && typeof actual === "object" && !Array.isArray(actual)
        ? (actual as Record<string, unknown>)
        : {};
      if (!Object.prototype.hasOwnProperty.call(actualObject, key)) {
        mismatches.push(`${path}.${key}: missing.`);
        continue;
      }
      matches(expectedValue, actualObject[key], `${path}.${key}`);
    }
  } else {
    matches(expected as ExpectedArgValue, actual, path);
  }

  return { passed: mismatches.length === 0, mismatches };
}

function isMatcher(value: object): value is ArgMatcher {
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  return (
    keys[0] === "equals" ||
    keys[0] === "oneOf" ||
    keys[0] === "containsText" ||
    keys[0] === "matches" ||
    keys[0] === "minLength"
  );
}

function applyMatcher(
  matcher: ArgMatcher,
  actual: unknown,
  location: string,
  mismatches: string[],
): void {
  if ("equals" in matcher) {
    if (actual !== matcher.equals) {
      mismatches.push(
        `${location}: expected ${JSON.stringify(matcher.equals)}, got ${describeValue(actual)}.`,
      );
    }
    return;
  }
  if ("oneOf" in matcher) {
    if (!matcher.oneOf.includes(actual as PrimitiveValue)) {
      mismatches.push(
        `${location}: expected one of ${JSON.stringify(matcher.oneOf)}, got ${describeValue(actual)}.`,
      );
    }
    return;
  }
  if ("containsText" in matcher) {
    if (typeof actual !== "string" || !actual.toLocaleLowerCase().includes(matcher.containsText.toLocaleLowerCase())) {
      mismatches.push(
        `${location}: expected text containing ${JSON.stringify(matcher.containsText)}, got ${describeValue(actual)}.`,
      );
    }
    return;
  }
  if ("matches" in matcher) {
    if (typeof actual !== "string" || !new RegExp(matcher.matches, "i").test(actual)) {
      mismatches.push(
        `${location}: expected text matching /${matcher.matches}/i, got ${describeValue(actual)}.`,
      );
    }
    return;
  }
  if ("minLength" in matcher) {
    if (
      (typeof actual !== "string" && !Array.isArray(actual)) ||
      actual.length < matcher.minLength
    ) {
      mismatches.push(
        `${location}: expected length at least ${matcher.minLength}, got ${describeValue(actual)}.`,
      );
    }
  }
}

function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : truncate(text, 160);
  } catch {
    return String(value);
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

const mcpToolSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    annotations: z
      .object({
        readOnlyHint: z.boolean().optional(),
        destructiveHint: z.boolean().optional(),
        idempotentHint: z.boolean().optional(),
        openWorldHint: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export type McpToolDefinition = z.infer<typeof mcpToolSchema>;
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export function isAppOnlyTool(tool: McpToolDefinition): boolean {
  const ui = tool._meta?.ui;
  if (ui === null || typeof ui !== "object" || Array.isArray(ui)) return false;
  const visibility = (ui as Record<string, unknown>).visibility;
  return (
    Array.isArray(visibility) &&
    visibility.length > 0 &&
    !visibility.includes("model")
  );
}

/** Tool definitions the model sees: app-only helpers are hidden by the host. */
export function filterModelVisibleTools(
  tools: McpToolDefinition[],
): McpToolDefinition[] {
  return tools.filter((tool) => !isAppOnlyTool(tool));
}

/** Convert MCP tool definitions to Claude Messages API client tool definitions. */
export function toAnthropicToolDefinitions(tools: McpToolDefinition[]): Array<{
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}> {
  return tools.map((tool) => {
    const cleaned = Object.fromEntries(
      Object.entries(tool.inputSchema).filter(([key]) => key !== "$schema"),
    );
    if (cleaned.type === undefined) cleaned.type = "object";
    return {
      name: tool.name,
      description: tool.description ?? "",
      input_schema: cleaned,
    };
  });
}

/**
 * Read-only tools safe to enable through the connector pass. Derived from the
 * server's readOnlyHint annotation, then checked against the explicit denylist.
 */
export function readOnlyConnectorToolNames(tools: McpToolDefinition[]): string[] {
  return tools
    .filter(
      (tool) =>
        tool.annotations?.readOnlyHint === true &&
        !NEVER_CONNECTOR_TOOLS.has(tool.name),
    )
    .map((tool) => tool.name);
}

export function validateToolsForEval(tools: McpToolDefinition[]): void {
  const names = new Set(tools.map((tool) => tool.name));
  const missing = EVALUATED_TOOLS.filter((tool) => !names.has(tool));
  if (missing.length > 0) {
    throw new Error(
      `The staging server's tools/list is missing expected tools: ${missing.join(", ")}. Deploy the current Step 18 server and check EVAL_MCP_URL.`,
    );
  }
}

const mcpRpcResponseSchema = z.union([
  z.object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]).optional(),
    result: z.object({ tools: z.array(mcpToolSchema) }),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]).optional(),
    error: z.object({ code: z.number(), message: z.string() }),
  }),
]);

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
    throw new Error("The staging MCP response was not readable JSON.");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error("The staging MCP response was not valid JSON.");
  }
}

export async function fetchMcpToolList(options: {
  mcpUrl: string;
  token: string;
  fetchImpl?: FetchLike;
}): Promise<McpToolDefinition[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(options.mcpUrl, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${options.token}`,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "learn-mcp-step-18-evals",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    const detail = text.trim() ? `: ${truncate(text.trim(), 300)}` : "";
    throw new Error(
      `Staging MCP tools/list returned HTTP ${response.status}${detail}. Check EVAL_MCP_URL and that EVAL_MCP_TOKEN is an unexpired token with the scopes this test user needs.`,
    );
  }
  const decoded = decodeMcpResponse(
    text,
    response.headers.get("content-type") ?? "",
  );
  const parsed = mcpRpcResponseSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error(
      "The staging MCP tools/list response did not match the expected JSON-RPC shape.",
    );
  }
  if ("error" in parsed.data) {
    throw new Error(
      `The staging MCP server refused tools/list (${parsed.data.error.code}): ${parsed.data.error.message}`,
    );
  }
  return parsed.data.result.tools;
}

const assistantMessageSchema = z
  .object({
    id: z.string().optional(),
    type: z.literal("message").optional(),
    role: z.literal("assistant").optional(),
    content: z.array(z.record(z.string(), z.unknown())),
    stop_reason: z.string().nullable().optional(),
  })
  .passthrough();

export type AssistantMessage = z.infer<typeof assistantMessageSchema>;

export class ClaudeApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ClaudeApiError";
    this.status = status;
  }
}

async function postMessages(options: {
  body: Record<string, unknown>;
  apiKey: string;
  betaHeader?: string;
  fetchImpl?: FetchLike;
}): Promise<AssistantMessage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetchImpl(ANTHROPIC_API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        ...(options.betaHeader ? { "anthropic-beta": options.betaHeader } : {}),
      },
      body: JSON.stringify(options.body),
    });
    if (response.ok) {
      const parsed = assistantMessageSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new Error(
          "The Claude API response did not contain a valid message content array.",
        );
      }
      return parsed.data;
    }

    const detail = truncate((await response.text()).trim(), 500);
    if (
      (response.status === 429 || response.status >= 500) &&
      attempt < maxAttempts
    ) {
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, attempt * 1000),
      );
      continue;
    }
    throw new ClaudeApiError(
      response.status,
      `Claude API request failed (${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  throw new Error("Claude API request failed after retries.");
}

const CHOICE_SYSTEM_PROMPT =
  "You are Stockroom's sales assistant. Pick the single tool that best matches the user's request and pass the arguments the request implies. Do not answer the question or write SQL; just choose the tool.";

const CONNECTOR_SYSTEM_PROMPT =
  "You are Stockroom's sales assistant. Use the available read-only Stockroom tools to answer the user's request. Call the tool that matches the request with the arguments it implies. Never invent business data.";

export type ChoiceOutcome = {
  prompt: ToolEvalPrompt;
  passed: boolean;
  actualTool: string | null;
  actualArgs: Record<string, unknown> | null;
  argumentMismatches: string[];
  reason: string | null;
  assistantText: string;
};

export type ConnectorOutcome = ChoiceOutcome & {
  toolResultStatus: "ok" | "error" | "missing";
  toolResultText: string;
  widgetReturned: false;
  widgetNote: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === "string" ? (record[key] as string) : undefined;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (!record) continue;
    if (record.type === "text" && typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.join("\n");
}

function toolUseBlocks(
  content: Record<string, unknown>[],
  type: "tool_use" | "mcp_tool_use",
): Array<{ id?: string; name: string; input: Record<string, unknown> }> {
  const uses: Array<{ id?: string; name: string; input: Record<string, unknown> }> = [];
  for (const block of content) {
    if (block.type !== type) continue;
    const name = stringField(block, "name");
    if (!name) continue;
    const input = asRecord(block.input) ?? {};
    uses.push({ id: stringField(block, "id"), name, input });
  }
  return uses;
}

function evaluateChoiceBlock(
  prompt: ToolEvalPrompt,
  chosen: { name: string; input: Record<string, unknown> } | undefined,
): Pick<ChoiceOutcome, "passed" | "actualTool" | "actualArgs" | "argumentMismatches" | "reason"> {
  if (!chosen) {
    return {
      passed: false,
      actualTool: null,
      actualArgs: null,
      argumentMismatches: [],
      reason: "The model did not call a tool.",
    };
  }
  if (chosen.name !== prompt.expectedTool) {
    return {
      passed: false,
      actualTool: chosen.name,
      actualArgs: chosen.input,
      argumentMismatches: [],
      reason: `Chose ${chosen.name} instead of ${prompt.expectedTool}.`,
    };
  }
  const matched = matchArguments(prompt.expectedArgs, chosen.input);
  if (!matched.passed) {
    return {
      passed: false,
      actualTool: chosen.name,
      actualArgs: chosen.input,
      argumentMismatches: matched.mismatches,
      reason: `Chose ${chosen.name} but arguments did not match: ${matched.mismatches.join("; ")}`,
    };
  }
  return {
    passed: true,
    actualTool: chosen.name,
    actualArgs: chosen.input,
    argumentMismatches: [],
    reason: null,
  };
}

export async function runChoiceEval(options: {
  prompts: ToolEvalPrompt[];
  tools: McpToolDefinition[];
  apiKey: string;
  model: string;
  fetchImpl?: FetchLike;
  onProgress?: (message: string) => void;
}): Promise<ChoiceOutcome[]> {
  const modelTools = filterModelVisibleTools(options.tools);
  const tools = toAnthropicToolDefinitions(modelTools);
  const outcomes: ChoiceOutcome[] = [];
  for (const [index, prompt] of options.prompts.entries()) {
    let outcome: ChoiceOutcome;
    try {
      const message = await postMessages({
        apiKey: options.apiKey,
        fetchImpl: options.fetchImpl,
        body: {
          model: options.model,
          max_tokens: 512,
          system: CHOICE_SYSTEM_PROMPT,
          tools,
          tool_choice: { type: "any", disable_parallel_tool_use: true },
          messages: [{ role: "user", content: prompt.prompt }],
        },
      });
      const uses = toolUseBlocks(message.content, "tool_use");
      const chosen = uses[0];
      const evaluated = evaluateChoiceBlock(prompt, chosen);
      outcome = {
        prompt,
        ...evaluated,
        assistantText: truncate(
          message.content
            .map((block) => (block.type === "text" ? stringField(block, "text") ?? "" : ""))
            .filter(Boolean)
            .join("\n"),
          500,
        ),
      };
    } catch (error) {
      if (
        error instanceof ClaudeApiError &&
        (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404)
      ) {
        throw error;
      }
      outcome = {
        prompt,
        passed: false,
        actualTool: null,
        actualArgs: null,
        argumentMismatches: [],
        reason:
          error instanceof Error
            ? `Claude API error: ${error.message}`
            : "Claude API error.",
        assistantText: "",
      };
    }
    outcomes.push(outcome);
    options.onProgress?.(
      `${index + 1}/${options.prompts.length} ${prompt.id}: ${outcome.passed ? "PASS" : "FAIL"}`,
    );
  }
  return outcomes;
}

export async function runConnectorEval(options: {
  prompts: ToolEvalPrompt[];
  tools: McpToolDefinition[];
  mcpUrl: string;
  mcpToken: string;
  apiKey: string;
  model: string;
  limit?: number;
  fetchImpl?: FetchLike;
  onProgress?: (message: string) => void;
}): Promise<{ outcomes: ConnectorOutcome[]; connectorTools: string[]; eligible: number }> {
  const eligible = options.prompts.filter((prompt) => prompt.connectorEligible);
  if (eligible.length === 0) {
    throw new Error("No connector-eligible read-only prompts are in the eval set.");
  }
  const limit = options.limit ?? DEFAULT_CONNECTOR_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("--connector-limit must be a positive whole number.");
  }
  const selected = eligible.slice(0, limit);
  const connectorTools = readOnlyConnectorToolNames(options.tools);
  if (connectorTools.length === 0) {
    throw new Error(
      "The staging server exposed no read-only tools for the connector pass.",
    );
  }
  for (const name of connectorTools) {
    if (NEVER_CONNECTOR_TOOLS.has(name)) {
      throw new Error(
        `Refusing to enable non-read-only tool "${name}" in the connector pass.`,
      );
    }
  }
  const configs = Object.fromEntries(
    connectorTools.map((name) => [name, { enabled: true }]),
  );
  const tools = [
    {
      type: "mcp_toolset",
      mcp_server_name: MCP_SERVER_NAME,
      default_config: { enabled: false },
      configs,
    },
  ];

  const outcomes: ConnectorOutcome[] = [];
  for (const [index, prompt] of selected.entries()) {
    let outcome: ConnectorOutcome;
    try {
      const message = await postMessages({
        apiKey: options.apiKey,
        betaHeader: MCP_CONNECTOR_BETA,
        fetchImpl: options.fetchImpl,
        body: {
          model: options.model,
          max_tokens: 1024,
          system: CONNECTOR_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt.prompt }],
          mcp_servers: [
            {
              type: "url",
              url: options.mcpUrl,
              name: MCP_SERVER_NAME,
              authorization_token: options.mcpToken,
            },
          ],
          tools,
        },
      });
      const uses = toolUseBlocks(message.content, "mcp_tool_use");
      const chosen =
        uses.find((use) => use.name === prompt.expectedTool) ?? uses[0];
      const evaluated = evaluateChoiceBlock(prompt, chosen);
      let reason = evaluated.reason;
      let toolResultStatus: ConnectorOutcome["toolResultStatus"] = "missing";
      let toolResultText = "";

      if (chosen && !NEVER_CONNECTOR_TOOLS.has(chosen.name)) {
        const resultBlock = message.content.find((block) => {
          if (block.type !== "mcp_tool_result") return false;
          return chosen.id !== undefined &&
            stringField(block, "tool_use_id") === chosen.id;
        });
        if (resultBlock) {
          toolResultStatus = resultBlock.is_error === true ? "error" : "ok";
          toolResultText = truncate(
            textFromContent(resultBlock.content),
            500,
          );
          if (toolResultStatus === "error") {
            reason = reason
              ? `${reason} The tool also returned an error.`
              : `The tool returned an error through the connector${toolResultText ? `: ${toolResultText}` : "."}`;
          }
        } else if (!reason) {
          reason = "The connector response had no mcp_tool_result block for the chosen call.";
        }
      } else if (chosen && NEVER_CONNECTOR_TOOLS.has(chosen.name)) {
        reason = `The connector call used a tool that must be excluded: ${chosen.name}.`;
      }

      outcome = {
        prompt,
        ...evaluated,
        passed: !reason && toolResultStatus === "ok",
        reason,
        assistantText: truncate(
          message.content
            .map((block) => (block.type === "text" ? stringField(block, "text") ?? "" : ""))
            .filter(Boolean)
            .join("\n"),
          500,
        ),
        toolResultStatus,
        toolResultText,
        widgetReturned: false,
        widgetNote: prompt.expectedWidget
          ? `Widgets are not returned through the MCP connector; verify ${prompt.expectedWidget} in evals/manual-pass.md.`
          : "No widget expected for this prompt.",
      };
    } catch (error) {
      if (
        error instanceof ClaudeApiError &&
        (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404)
      ) {
        throw error;
      }
      outcome = {
        prompt,
        passed: false,
        actualTool: null,
        actualArgs: null,
        argumentMismatches: [],
        reason:
          error instanceof Error
            ? `Claude API error: ${error.message}`
            : "Claude API error.",
        assistantText: "",
        toolResultStatus: "missing",
        toolResultText: "",
        widgetReturned: false,
        widgetNote: prompt.expectedWidget
          ? `Widgets are not returned through the MCP connector; verify ${prompt.expectedWidget} in evals/manual-pass.md.`
          : "No widget expected for this prompt.",
      };
    }
    outcomes.push(outcome);
    options.onProgress?.(
      `${index + 1}/${selected.length} ${prompt.id}: ${outcome.passed ? "PASS" : "FAIL"}`,
    );
  }
  return { outcomes, connectorTools, eligible: eligible.length };
}

export type EvalRunReport = {
  startedAt: string;
  finishedAt: string;
  model: string;
  stagingMcpUrl: string;
  toolCounts: {
    fetched: number;
    modelVisible: number;
    connectorReadOnly: number;
  };
  choice?: {
    passed: number;
    total: number;
    outcomes: ChoiceOutcome[];
  };
  connector?: {
    passed: number;
    total: number;
    eligible: number;
    limit: number;
    connectorTools: string[];
    outcomes: ConnectorOutcome[];
  };
};

function safeServerUrl(value: string): string {
  const url = new URL(value);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function formatJson(value: unknown, max = 600): string {
  try {
    const text = JSON.stringify(value);
    return truncate(text ?? String(value), max);
  } catch {
    return "[unprintable]";
  }
}

function cell(value: string): string {
  return value
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, "<br>");
}

function mdCode(value: unknown, max = 600): string {
  return `\`${cell(formatJson(value, max)).replace(/`/g, "\\`")}\``;
}

export function renderResultsMarkdown(report: EvalRunReport): string {
  const lines: string[] = [
    "# Tool and widget eval results",
    "",
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    `- Model: \`${report.model}\``,
    `- Staging server: ${report.stagingMcpUrl}`,
    `- Tool definitions: ${report.toolCounts.fetched} fetched from tools/list; ${report.toolCounts.modelVisible} visible to the model (app-only helpers hidden); ${report.toolCounts.connectorReadOnly} read-only tools available to the connector pass.`,
    "",
    "The Claude API's MCP connector supports tool calls only and returns no MCP Apps widgets. The automated passes check tool choice, arguments and (for the connector) tool execution; record widget checks and cross-client results in [manual-pass.md](manual-pass.md). The raw outcomes are in [results.json](results.json).",
    "",
  ];

  if (report.choice) {
    lines.push(
      "## Choice-only pass",
      "",
      `**${report.choice.passed}/${report.choice.total} passed.** Each prompt is sent with the staging server's model-visible tool definitions; the model picks a tool and arguments, and no tool runs.`,
      "",
      "| ID | Persona | Prompt | Expected tool | Chosen tool | Expected args | Chosen args | Expected widget | Result | Why |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const outcome of report.choice.outcomes) {
      lines.push(
        `| ${outcome.prompt.id} | ${outcome.prompt.persona} | ${cell(outcome.prompt.prompt)} | \`${outcome.prompt.expectedTool}\` | ${outcome.actualTool ? `\`${outcome.actualTool}\`` : "—"} | ${mdCode(outcome.prompt.expectedArgs, 300)} | ${outcome.actualArgs ? mdCode(outcome.actualArgs, 300) : "—"} | ${outcome.prompt.expectedWidget ? `\`${outcome.prompt.expectedWidget}\`` : "—"} | ${outcome.passed ? "PASS" : "FAIL"} | ${cell(outcome.reason ?? "Tool and arguments matched.")} |`,
      );
    }
    lines.push("");
  }

  if (report.connector) {
    lines.push(
      "## Read-only MCP connector pass",
      "",
      `**${report.connector.passed}/${report.connector.total} passed.** ${report.connector.eligible} read-only prompt(s) are connector-eligible and the default is a short run (limit ${report.connector.limit}). Only these read-only tools were enabled: ${report.connector.connectorTools.map((name) => `\`${name}\``).join(", ")}.`,
      "",
      "| ID | Persona | Prompt | Expected tool | Chosen tool | Expected args | Chosen args | Tool result | Widget check | Result | Why |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const outcome of report.connector.outcomes) {
      lines.push(
        `| ${outcome.prompt.id} | ${outcome.prompt.persona} | ${cell(outcome.prompt.prompt)} | \`${outcome.prompt.expectedTool}\` | ${outcome.actualTool ? `\`${outcome.actualTool}\`` : "—"} | ${mdCode(outcome.prompt.expectedArgs, 300)} | ${outcome.actualArgs ? mdCode(outcome.actualArgs, 300) : "—"} | ${outcome.toolResultStatus} | ${outcome.prompt.expectedWidget ? `manual: \`${outcome.prompt.expectedWidget}\`` : "—"} | ${outcome.passed ? "PASS" : "FAIL"} | ${cell(outcome.reason ?? "Tool ran and returned a result.")} |`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

export async function writeEvalResults(
  report: EvalRunReport,
  resultsDir = resolve(process.cwd(), "evals"),
): Promise<{ markdownPath: string; jsonPath: string }> {
  await mkdir(resultsDir, { recursive: true });
  const markdownPath = join(resultsDir, "results.md");
  const jsonPath = join(resultsDir, "results.json");
  await writeFile(markdownPath, renderResultsMarkdown(report), "utf8");
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { markdownPath, jsonPath };
}

/**
 * Evaluate the CI pass-rate gate over every outcome in the report. A run with
 * no outcomes fails: a gate must never pass because the eval produced nothing.
 */
export function evaluatePassRateGate(
  outcomes: Array<{ passed: boolean }>,
  minPassRate: number,
): { passed: number; total: number; passRate: number; ok: boolean } {
  const total = outcomes.length;
  const passed = outcomes.filter((outcome) => outcome.passed).length;
  const passRate = total === 0 ? 0 : passed / total;
  return {
    passed,
    total,
    passRate,
    ok: total > 0 && passRate >= minPassRate,
  };
}

const USAGE = `Usage: npm run evals -- [options]

Runs the 30-prompt tool-choice eval and a short read-only MCP connector eval
against the staging server. Requires EVAL_MCP_URL, EVAL_MCP_TOKEN and
ANTHROPIC_API_KEY in .dev.vars or the environment. The Claude API call costs a
little per run; nothing is deployed and no tool is executed in the choice-only
pass.

Options:
  --choice-only             Run only the choice-only pass
  --connector-only          Run only the read-only MCP connector pass
  --connector-limit <n>     Read-only prompts to run through the connector (default ${DEFAULT_CONNECTOR_LIMIT})
  --min-pass-rate <0..1>    Overall pass-rate gate for CI. Without it, any failed prompt fails the run.
  --model <model>           Claude model (default ANTHROPIC_MODEL or ${DEFAULT_MODEL})
  --results-dir <dir>       Directory for results.md and results.json (default evals)
  --help, -h                Show this help
`;

export type CliOptions = {
  help: boolean;
  choiceOnly: boolean;
  connectorOnly: boolean;
  connectorLimit?: number;
  minPassRate?: number;
  model?: string;
  resultsDir: string;
};

export function parseCliArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    choiceOnly: false,
    connectorOnly: false,
    resultsDir: resolve(process.cwd(), "evals"),
  };

  function valueFor(flag: string, index: number): { value: string; nextIndex: number } {
    const arg = args[index]!;
    if (arg.startsWith(`${flag}=`)) {
      return { value: arg.slice(flag.length + 1), nextIndex: index };
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${flag} needs a value.`);
    }
    return { value, nextIndex: index + 1 };
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--choice-only") {
      options.choiceOnly = true;
    } else if (arg === "--connector-only") {
      options.connectorOnly = true;
    } else if (arg === "--connector-limit" || arg.startsWith("--connector-limit=")) {
      const { value, nextIndex } = valueFor("--connector-limit", index);
      index = nextIndex;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--connector-limit must be a positive whole number, not "${value}".`);
      }
      options.connectorLimit = parsed;
    } else if (arg === "--min-pass-rate" || arg.startsWith("--min-pass-rate=")) {
      const { value, nextIndex } = valueFor("--min-pass-rate", index);
      index = nextIndex;
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new Error(`--min-pass-rate must be a number from 0 to 1, not "${value}".`);
      }
      options.minPassRate = parsed;
    } else if (arg === "--model" || arg.startsWith("--model=")) {
      const { value, nextIndex } = valueFor("--model", index);
      index = nextIndex;
      if (!value.trim()) throw new Error("--model cannot be empty.");
      options.model = value.trim();
    } else if (arg === "--results-dir" || arg.startsWith("--results-dir=")) {
      const { value, nextIndex } = valueFor("--results-dir", index);
      index = nextIndex;
      options.resultsDir = resolve(process.cwd(), value);
    } else {
      throw new Error(`Unknown option "${arg}". Use --help to see the options.`);
    }
  }
  if (options.choiceOnly && options.connectorOnly) {
    throw new Error("--choice-only and --connector-only cannot be used together.");
  }
  return options;
}

async function readRequiredLocalVar(name: string, hint: string): Promise<string> {
  const value = await readLocalVar(name);
  if (!value) {
    throw new Error(`Set ${name} in .dev.vars or the process environment (${hint}).`);
  }
  return value;
}

function validateMcpUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      "EVAL_MCP_URL must be the full http(s) URL of the staging server's /mcp endpoint.",
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("EVAL_MCP_URL must use http or https.");
  }
  return url.toString();
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const evalFile = await loadToolEval();
  const mcpUrl = validateMcpUrl(
    await readRequiredLocalVar(
      "EVAL_MCP_URL",
      "the staging server's /mcp URL",
    ),
  );
  const token = await readRequiredLocalVar(
    "EVAL_MCP_TOKEN",
    "an unexpired staging MCP bearer token; never commit it",
  );
  const apiKey = await readRequiredLocalVar(
    "ANTHROPIC_API_KEY",
    "a Claude API key with credit for the eval run",
  );
  const model =
    options.model ??
    (await readLocalVar("ANTHROPIC_MODEL")) ??
    DEFAULT_MODEL;

  const tools = await fetchMcpToolList({ mcpUrl, token });
  validateToolsForEval(tools);
  const modelTools = filterModelVisibleTools(tools);
  const connectorTools = readOnlyConnectorToolNames(tools);
  const startedAt = new Date().toISOString();
  console.log(
    `Fetched ${tools.length} tools from staging (${modelTools.length} model-visible, ${connectorTools.length} read-only connector tools).`,
  );

  const report: EvalRunReport = {
    startedAt,
    finishedAt: startedAt,
    model,
    stagingMcpUrl: safeServerUrl(mcpUrl),
    toolCounts: {
      fetched: tools.length,
      modelVisible: modelTools.length,
      connectorReadOnly: connectorTools.length,
    },
  };

  if (!options.connectorOnly) {
    const outcomes = await runChoiceEval({
      prompts: evalFile.prompts,
      tools,
      apiKey,
      model,
      onProgress: (message) => console.log(`choice ${message}`),
    });
    report.choice = {
      passed: outcomes.filter((outcome) => outcome.passed).length,
      total: outcomes.length,
      outcomes,
    };
  }

  if (!options.choiceOnly) {
    const limit = options.connectorLimit ?? DEFAULT_CONNECTOR_LIMIT;
    const result = await runConnectorEval({
      prompts: evalFile.prompts,
      tools,
      mcpUrl,
      mcpToken: token,
      apiKey,
      model,
      limit,
      onProgress: (message) => console.log(`connector ${message}`),
    });
    report.connector = {
      passed: result.outcomes.filter((outcome) => outcome.passed).length,
      total: result.outcomes.length,
      eligible: result.eligible,
      limit,
      connectorTools: result.connectorTools,
      outcomes: result.outcomes,
    };
  }

  report.finishedAt = new Date().toISOString();
  const paths = await writeEvalResults(report, options.resultsDir);

  if (report.choice) {
    console.log(
      `Choice-only: ${report.choice.passed}/${report.choice.total} passed.`,
    );
  }
  if (report.connector) {
    console.log(
      `Connector read-only: ${report.connector.passed}/${report.connector.total} passed (widgets checked in the manual pass).`,
    );
  }
  console.log(`Wrote ${paths.markdownPath} and ${paths.jsonPath}.`);

  const outcomes = [
    ...(report.choice?.outcomes ?? []),
    ...(report.connector?.outcomes ?? []),
  ];
  const failures = outcomes.filter((outcome) => !outcome.passed);

  if (failures.length > 0) {
    console.log("\nFailed prompts:");
    for (const failure of failures) {
      console.log(`- ${failure.prompt.id}: ${failure.reason ?? "failed"}`);
    }
  }

  if (options.minPassRate === undefined) {
    // Keep the step 17 default: any failed prompt fails the run.
    if (failures.length > 0) process.exitCode = 1;
  } else {
    const gate = evaluatePassRateGate(outcomes, options.minPassRate);
    console.log(
      `\nPass rate: ${gate.passed}/${gate.total} (${(gate.passRate * 100).toFixed(1)}%); required ${(options.minPassRate * 100).toFixed(1)}%.`,
    );
    if (!gate.ok) {
      console.log("Eval gate failed: the pass rate dropped below the required minimum.");
      process.exitCode = 1;
    } else {
      console.log("Eval gate passed.");
    }
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
