import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANTHROPIC_API_URL,
  EVALUATED_TOOLS,
  MCP_CONNECTOR_BETA,
  NEVER_CONNECTOR_TOOLS,
  evaluatePassRateGate,
  fetchMcpToolList,
  filterModelVisibleTools,
  isAppOnlyTool,
  loadToolEval,
  matchArguments,
  parseCliArgs,
  parseToolEval,
  readOnlyConnectorToolNames,
  renderResultsMarkdown,
  runChoiceEval,
  runConnectorEval,
  toAnthropicToolDefinitions,
  validateToolsForEval,
  writeEvalResults,
  type EvalRunReport,
  type FetchLike,
  type McpToolDefinition,
} from "../scripts/eval-tools";

const datasetPath = resolve("evals/tool-choice.json");

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

function tool(
  name: string,
  overrides: Partial<McpToolDefinition> = {},
): McpToolDefinition {
  return {
    name,
    description: `${name} description`,
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, contentType = "application/json"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

async function rawDataset(): Promise<{
  prompts: Array<Record<string, unknown>>;
  [key: string]: unknown;
}> {
  return JSON.parse(await readFile(datasetPath, "utf8"));
}

describe("tool-choice eval dataset", () => {
  it("loads 30 unique prompts covering every evaluated tool, both personas and all four widgets", async () => {
    const dataset = await loadToolEval();
    expect(dataset.version).toBe(1);
    expect(dataset.prompts).toHaveLength(30);
    expect(new Set(dataset.prompts.map((prompt) => prompt.id)).size).toBe(30);
    expect(new Set(dataset.prompts.map((prompt) => prompt.expectedTool))).toEqual(
      new Set(EVALUATED_TOOLS),
    );
    for (const prompt of dataset.prompts) {
      expect(prompt.prompt.trim().length).toBeGreaterThan(10);
      expect(prompt.notes.length).toBeGreaterThan(0);
    }

    const personas = dataset.prompts.reduce<Record<string, number>>((counts, prompt) => {
      counts[prompt.persona] = (counts[prompt.persona] ?? 0) + 1;
      return counts;
    }, {});
    expect(personas.sales_manager).toBeGreaterThanOrEqual(10);
    expect(personas.staff).toBeGreaterThanOrEqual(10);

    const widgets = new Set(
      dataset.prompts.flatMap((prompt) => (prompt.expectedWidget ? [prompt.expectedWidget] : [])),
    );
    expect(widgets).toEqual(
      new Set([
        "ui://stockroom/order-form.html",
        "ui://stockroom/orders-table.html",
        "ui://stockroom/sales-chart.html",
        "ui://stockroom/task-status.html",
      ]),
    );

    const eligible = dataset.prompts.filter((prompt) => prompt.connectorEligible);
    expect(eligible.length).toBeGreaterThan(0);
    for (const prompt of eligible) {
      expect(prompt.readOnly).toBe(true);
      expect(NEVER_CONNECTOR_TOOLS.has(prompt.expectedTool)).toBe(false);
    }
    expect(dataset.prompts.some((prompt) => !prompt.readOnly)).toBe(true);
  });

  it("keeps expected arguments free of company and user IDs", async () => {
    const dataset = await loadToolEval();
    for (const prompt of dataset.prompts) {
      for (const key of Object.keys(prompt.expectedArgs)) {
        expect(key).not.toMatch(/org|user|company/i);
      }
    }
  });

  it("rejects a dataset with a duplicate tool expectation", async () => {
    const raw = await rawDataset();
    raw.prompts[1] = { ...raw.prompts[1], expectedTool: raw.prompts[0]!.expectedTool };
    expect(() => parseToolEval(JSON.stringify(raw))).toThrow(/expected by more than one prompt|missing prompts/);
  });

  it("rejects a dataset with the wrong whether-read-only or connector flags", async () => {
    const wrongReadOnly = await rawDataset();
    wrongReadOnly.prompts[0] = { ...wrongReadOnly.prompts[0], readOnly: false };
    expect(() => parseToolEval(JSON.stringify(wrongReadOnly))).toThrow(/read-only/);

    const writeInConnector = await rawDataset();
    writeInConnector.prompts = writeInConnector.prompts.map((prompt) =>
      prompt.expectedTool === "add_to_draft"
        ? { ...prompt, connectorEligible: true }
        : prompt,
    );
    expect(() => parseToolEval(JSON.stringify(writeInConnector))).toThrow(/connector-eligible/);
  });

  it("rejects an expected widget that does not match the tool", async () => {
    const raw = await rawDataset();
    raw.prompts[0] = { ...raw.prompts[0], expectedWidget: "ui://stockroom/orders-table.html" };
    expect(() => parseToolEval(JSON.stringify(raw))).toThrow(/expects widget/);
  });

  it("rejects a forbidden tenant argument in an expectation", async () => {
    const raw = await rawDataset();
    raw.prompts[0] = { ...raw.prompts[0], expectedArgs: { orgId: "org-secret" } };
    expect(() => parseToolEval(JSON.stringify(raw))).toThrow(/forbidden argument "orgId"/);
  });

  it("rejects invalid JSON with a readable message", () => {
    expect(() => parseToolEval("{not json")).toThrow(/not valid JSON/);
  });
});

describe("argument matching", () => {
  it("treats expected arguments as a subset and matches nested values", () => {
    const expected = {
      customerEmail: "amina@cedar-grocery.example",
      lines: [
        { productName: "Basmati Rice 5kg", quantity: 2 },
        { productName: "Paper Cups 500ct", quantity: 12 },
      ],
    };
    const actual = {
      ...expected,
      lines: [
        { productName: "Paper Cups 500ct", quantity: 12 },
        { productName: "Basmati Rice 5kg", quantity: 2 },
      ],
      note: "extra optional argument",
    };
    expect(matchArguments(expected, actual)).toEqual({ passed: true, mismatches: [] });
    expect(matchArguments({ lines: [{ productName: "Rice", quantity: 2 }] }, actual).passed).toBe(false);
    expect(matchArguments({ missing: true }, actual).mismatches[0]).toMatch(/missing/);
  });

  it("supports text, regex, enum, primitive and length matchers", () => {
    expect(matchArguments({ content: { containsText: "30 DAYS" } }, { content: "within 30 days" }).passed).toBe(true);
    expect(matchArguments({ query: { matches: "vaccin|cold|chill" } }, { query: "vaccine carrier" }).passed).toBe(true);
    expect(matchArguments({ query: { matches: "vaccin" } }, { query: "shipping carton" }).passed).toBe(false);
    expect(matchArguments({ status: { oneOf: ["paid", "pending"] } }, { status: "paid" }).passed).toBe(true);
    expect(matchArguments({ status: { oneOf: ["paid", "pending"] } }, { status: "cancelled" }).passed).toBe(false);
    expect(matchArguments({ limit: { equals: 10 } }, { limit: 10 }).passed).toBe(true);
    expect(matchArguments({ question: { minLength: 5 } }, { question: "returns" }).passed).toBe(true);
    expect(matchArguments({ question: { minLength: 20 } }, { question: "returns" }).passed).toBe(false);
  });
});

describe("MCP tool definitions", () => {
  it("hides app-only helpers from model-visible tool definitions", () => {
    const createOrder = tool("create_order", {
      _meta: { ui: { visibility: ["app"] } },
    });
    const confirm = tool("confirm_action");
    expect(isAppOnlyTool(createOrder)).toBe(true);
    expect(isAppOnlyTool(confirm)).toBe(false);
    expect(filterModelVisibleTools([createOrder, confirm]).map((item) => item.name)).toEqual([
      "confirm_action",
    ]);
  });

  it("converts definitions to Claude tool schemas without $schema", () => {
    const converted = toAnthropicToolDefinitions([
      tool("describe_schema", {
        description: "List the schema",
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
      }),
    ]);
    expect(converted).toEqual([
      {
        name: "describe_schema",
        description: "List the schema",
        input_schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
        },
      },
    ]);
  });

  it("selects only annotated read-only tools for the connector allowlist", () => {
    const tools = [
      tool("describe_schema"),
      tool("list_orders"),
      tool("open_order_form"),
      tool("submit_draft", { annotations: { readOnlyHint: false } }),
      tool("confirm_action", { annotations: { readOnlyHint: false } }),
    ];
    expect(readOnlyConnectorToolNames(tools)).toEqual(["describe_schema", "list_orders"]);
    for (const excluded of NEVER_CONNECTOR_TOOLS) {
      expect(readOnlyConnectorToolNames([tool(excluded)])).toEqual([]);
    }
  });

  it("fails validation when the staging tools/list is missing an evaluated tool", () => {
    const partial = [tool("describe_schema"), tool("list_orders")];
    expect(() => validateToolsForEval(partial)).toThrow(/missing expected tools/);
    const all = EVALUATED_TOOLS.map((name) => tool(name));
    expect(() => validateToolsForEval(all)).not.toThrow();
  });
});

describe("staging tools/list fetch", () => {
  it("sends a 2026-07-28 stateless tools/list request and parses JSON definitions", async () => {
    let capturedRequest: RequestInit | undefined;
    let capturedUrl: string | undefined;
    const fetchImpl: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      capturedRequest = init;
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [tool("describe_schema"), tool("list_orders")] },
      });
    };
    const tools = await fetchMcpToolList({
      mcpUrl: "https://staging.example.com/mcp",
      token: "test-bearer-token",
      fetchImpl,
    });
    expect(tools.map((item) => item.name)).toEqual(["describe_schema", "list_orders"]);
    expect(capturedUrl).toBe("https://staging.example.com/mcp");
    expect(capturedRequest?.method).toBe("POST");
    expect(capturedRequest?.headers).toMatchObject({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: "Bearer test-bearer-token",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    });
    const body = JSON.parse(String(capturedRequest?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(body.params).toMatchObject({
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-step-18-evals" },
      },
    });
  });

  it("decodes an SSE tools/list response", async () => {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [tool("describe_schema")] },
    };
    const fetchImpl: FetchLike = async () =>
      new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    const tools = await fetchMcpToolList({
      mcpUrl: "https://staging.example.com/mcp",
      token: "token",
      fetchImpl,
    });
    expect(tools).toHaveLength(1);
  });

  it("reports a safe error when staging rejects the token", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ error: "unauthorized" }, 401);
    await expect(
      fetchMcpToolList({
        mcpUrl: "https://staging.example.com/mcp",
        token: "secret-token",
        fetchImpl,
      }),
    ).rejects.toThrow(/HTTP 401.*EVAL_MCP_URL.*EVAL_MCP_TOKEN/);
  });
});

describe("choice-only Claude API pass", () => {
  it("checks tool choice and arguments without executing tools", async () => {
    const tools = [
      tool("describe_schema"),
      tool("open_order_form", { _meta: { ui: { visibility: ["app"] } } }),
      tool("list_orders"),
    ];
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({
        id: "msg_test",
        type: "message",
        role: "assistant",
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "toolu_test",
            name: "list_orders",
            input: { from: "2026-10-01", to: "2026-10-31", status: "paid", limit: 10 },
          },
        ],
      });
    };
    const prompts = [
      {
        id: "list-paid",
        persona: "staff" as const,
        prompt: "Show our paid orders from October 2026, 10 per page.",
        expectedTool: "list_orders",
        expectedArgs: { from: "2026-10-01", to: "2026-10-31", status: "paid", limit: 10 },
        expectedWidget: "ui://stockroom/orders-table.html" as const,
        readOnly: true,
        connectorEligible: true,
        notes: "test",
      },
    ];
    const outcomes = await runChoiceEval({
      prompts,
      tools,
      apiKey: "test-key",
      model: "claude-haiku-4-5-20251001",
      fetchImpl,
    });

    expect(outcomes[0]).toMatchObject({
      passed: true,
      actualTool: "list_orders",
      actualArgs: {
        from: "2026-10-01",
        to: "2026-10-31",
        status: "paid",
        limit: 10,
      },
      argumentMismatches: [],
      reason: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      model: "claude-haiku-4-5-20251001",
      tool_choice: { type: "any" },
      messages: [{ role: "user", content: prompts[0]!.prompt }],
    });
    const sentTools = calls[0]!.tools as Array<{ name: string }>;
    expect(sentTools.map((item) => item.name)).toEqual(["describe_schema", "list_orders"]);
    expect(JSON.stringify(calls[0])).not.toContain("secret-token");
  });

  it("reports a wrong tool choice and argument mismatch clearly", async () => {
    const makeFetch = (name: string, input: Record<string, unknown>): FetchLike =>
      async () =>
        jsonResponse({
          content: [{ type: "tool_use", id: "toolu_test", name, input }],
        });
    const prompt = {
      id: "sample",
      persona: "staff" as const,
      prompt: "Show our paid orders from October 2026.",
      expectedTool: "list_orders",
      expectedArgs: { status: "paid", limit: 10 },
      expectedWidget: "ui://stockroom/orders-table.html" as const,
      readOnly: true,
      connectorEligible: true,
      notes: "test",
    };

    const wrongTool = await runChoiceEval({
      prompts: [prompt],
      tools: [tool("list_orders"), tool("get_sales_summary")],
      apiKey: "test-key",
      model: "test-model",
      fetchImpl: makeFetch("get_sales_summary", { groupBy: "month" }),
    });
    expect(wrongTool[0]).toMatchObject({
      passed: false,
      actualTool: "get_sales_summary",
      reason: "Chose get_sales_summary instead of list_orders.",
    });

    const wrongArgs = await runChoiceEval({
      prompts: [prompt],
      tools: [tool("list_orders")],
      apiKey: "test-key",
      model: "test-model",
      fetchImpl: makeFetch("list_orders", { status: "pending" }),
    });
    expect(wrongArgs[0]!.passed).toBe(false);
    expect(wrongArgs[0]!.argumentMismatches.join(" ")).toMatch(/status/);
    expect(wrongArgs[0]!.reason).toMatch(/arguments did not match/);
  });

  it("marks a response with no tool call as failed", async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({ content: [{ type: "text", text: "Which orders do you mean?" }] });
    const outcomes = await runChoiceEval({
      prompts: [
        {
          id: "no-call",
          persona: "staff" as const,
          prompt: "Show me our orders.",
          expectedTool: "list_orders",
          expectedArgs: {},
          expectedWidget: "ui://stockroom/orders-table.html" as const,
          readOnly: true,
          connectorEligible: true,
          notes: "test",
        },
      ],
      tools: [tool("list_orders")],
      apiKey: "test-key",
      model: "test-model",
      fetchImpl,
    });
    expect(outcomes[0]).toMatchObject({
      passed: false,
      actualTool: null,
      reason: "The model did not call a tool.",
    });
  });
});

describe("read-only MCP connector pass", () => {
  const connectorTools: McpToolDefinition[] = [
    tool("describe_schema"),
    tool("list_orders"),
    tool("submit_draft", { annotations: { readOnlyHint: false } }),
  ];

  it("enables only read-only tools and records a successful connector call", async () => {
    let capturedBody: Record<string, unknown> = {};
    let capturedHeaders: Record<string, string> = {};
    const fetchImpl: FetchLike = async (input, init) => {
      if (String(input) === ANTHROPIC_API_URL) {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedHeaders = init?.headers as Record<string, string>;
        return jsonResponse({
          content: [
            { type: "text", text: "Here are the paid October orders." },
            {
              type: "mcp_tool_use",
              id: "mcp_1",
              name: "list_orders",
              server_name: "stockroom",
              input: { status: "paid", limit: 10 },
            },
            {
              type: "mcp_tool_result",
              tool_use_id: "mcp_1",
              is_error: false,
              content: [{ type: "text", text: "{\"orders\":[]}" }],
            },
          ],
        });
      }
      throw new Error("Unexpected fetch");
    };

    const result = await runConnectorEval({
      prompts: [
        {
          id: "list-paid",
          persona: "staff" as const,
          prompt: "Show our paid orders, 10 per page.",
          expectedTool: "list_orders",
          expectedArgs: { status: "paid", limit: 10 },
          expectedWidget: "ui://stockroom/orders-table.html" as const,
          readOnly: true,
          connectorEligible: true,
          notes: "test",
        },
        {
          id: "draft-submit",
          persona: "staff" as const,
          prompt: "Submit my draft now.",
          expectedTool: "submit_draft",
          expectedArgs: {},
          expectedWidget: null,
          readOnly: false,
          connectorEligible: false,
          notes: "test",
        },
      ],
      tools: connectorTools,
      mcpUrl: "https://staging.example.com/mcp",
      mcpToken: "test-bearer-token",
      apiKey: "test-key",
      model: "claude-haiku-4-5-20251001",
      fetchImpl,
    });

    expect(result.connectorTools).toEqual(["describe_schema", "list_orders"]);
    expect(result.eligible).toBe(1);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({
      passed: true,
      actualTool: "list_orders",
      toolResultStatus: "ok",
      toolResultText: "{\"orders\":[]}",
      widgetReturned: false,
    });
    expect(result.outcomes[0]!.widgetNote).toMatch(/manual-pass\.md/);
    expect(capturedHeaders["anthropic-beta"]).toBe(MCP_CONNECTOR_BETA);
    expect(capturedBody).toMatchObject({
      mcp_servers: [
        {
          type: "url",
          url: "https://staging.example.com/mcp",
          name: "stockroom",
          authorization_token: "test-bearer-token",
        },
      ],
      tools: [
        {
          type: "mcp_toolset",
          mcp_server_name: "stockroom",
          default_config: { enabled: false },
          configs: {
            describe_schema: { enabled: true },
            list_orders: { enabled: true },
          },
        },
      ],
    });
    const configs = (capturedBody.tools as Array<{ configs: Record<string, unknown> }>)[0]!.configs;
    expect(configs).not.toHaveProperty("submit_draft");
  });

  it("fails a call when the connector returns a tool error or no result block", async () => {
    const prompt = {
      id: "schema",
      persona: "sales_manager" as const,
      prompt: "Which tables exist?",
      expectedTool: "describe_schema",
      expectedArgs: {},
      expectedWidget: null,
      readOnly: true,
      connectorEligible: true,
      notes: "test",
    };
    const withError: FetchLike = async () =>
      jsonResponse({
        content: [
          { type: "mcp_tool_use", id: "mcp_1", name: "describe_schema", input: {} },
          {
            type: "mcp_tool_result",
            tool_use_id: "mcp_1",
            is_error: true,
            content: [{ type: "text", text: "Could not read schema" }],
          },
        ],
      });
    const errorOutcome = await runConnectorEval({
      prompts: [prompt],
      tools: connectorTools,
      mcpUrl: "https://staging.example.com/mcp",
      mcpToken: "token",
      apiKey: "key",
      model: "model",
      fetchImpl: withError,
    });
    expect(errorOutcome.outcomes[0]).toMatchObject({
      passed: false,
      toolResultStatus: "error",
      toolResultText: "Could not read schema",
    });

    const noResult: FetchLike = async () =>
      jsonResponse({
        content: [{ type: "mcp_tool_use", id: "mcp_1", name: "describe_schema", input: {} }],
      });
    const missingOutcome = await runConnectorEval({
      prompts: [prompt],
      tools: connectorTools,
      mcpUrl: "https://staging.example.com/mcp",
      mcpToken: "token",
      apiKey: "key",
      model: "model",
      fetchImpl: noResult,
    });
    expect(missingOutcome.outcomes[0]).toMatchObject({
      passed: false,
      toolResultStatus: "missing",
    });
    expect(missingOutcome.outcomes[0]!.reason).toMatch(/no mcp_tool_result/);
  });

  it("never lets a write tool run even if the model calls one", async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({
        content: [
          { type: "mcp_tool_use", id: "mcp_1", name: "submit_draft", input: {} },
          {
            type: "mcp_tool_result",
            tool_use_id: "mcp_1",
            is_error: false,
            content: [{ type: "text", text: "Submitted" }],
          },
        ],
      });
    const result = await runConnectorEval({
      prompts: [
        {
          id: "submit",
          persona: "staff" as const,
          prompt: "Submit my draft now.",
          expectedTool: "submit_draft",
          expectedArgs: {},
          expectedWidget: null,
          readOnly: false,
          connectorEligible: true,
          notes: "test (invalid on purpose to check the runtime guard)",
        },
      ],
      tools: connectorTools,
      mcpUrl: "https://staging.example.com/mcp",
      mcpToken: "token",
      apiKey: "key",
      model: "model",
      fetchImpl,
    });
    expect(result.outcomes[0]!.passed).toBe(false);
    expect(result.outcomes[0]!.reason).toMatch(/must be excluded|instead of/);
  });
});

describe("results table and CLI", () => {
  it("renders both passes and writes results.md and results.json", async () => {
    const report: EvalRunReport = {
      startedAt: "2026-12-21T10:00:00.000Z",
      finishedAt: "2026-12-21T10:02:00.000Z",
      model: "claude-haiku-4-5-20251001",
      stagingMcpUrl: "https://staging.example.com/mcp",
      toolCounts: { fetched: 32, modelVisible: 31, connectorReadOnly: 16 },
      choice: {
        passed: 1,
        total: 1,
        outcomes: [
          {
            prompt: {
              id: "schema-sales-tables",
              persona: "sales_manager",
              prompt: "Which tables?",
              expectedTool: "describe_schema",
              expectedArgs: {},
              expectedWidget: null,
              readOnly: true,
              connectorEligible: true,
              notes: "test",
            },
            passed: true,
            actualTool: "describe_schema",
            actualArgs: {},
            argumentMismatches: [],
            reason: null,
            assistantText: "",
          },
        ],
      },
      connector: {
        passed: 1,
        total: 1,
        eligible: 13,
        limit: 8,
        connectorTools: ["describe_schema", "list_orders"],
        outcomes: [
          {
            prompt: {
              id: "list-paid",
              persona: "staff",
              prompt: "Show paid orders.",
              expectedTool: "list_orders",
              expectedArgs: { status: "paid" },
              expectedWidget: "ui://stockroom/orders-table.html",
              readOnly: true,
              connectorEligible: true,
              notes: "test",
            },
            passed: true,
            actualTool: "list_orders",
            actualArgs: { status: "paid", limit: 10 },
            argumentMismatches: [],
            reason: null,
            assistantText: "Here are the orders.",
            toolResultStatus: "ok",
            toolResultText: "{\"orders\":[]}",
            widgetReturned: false,
            widgetNote: "check manually",
          },
        ],
      },
    };
    const markdown = renderResultsMarkdown(report);
    expect(markdown).toContain("# Tool and widget eval results");
    expect(markdown).toContain("## Choice-only pass");
    expect(markdown).toContain("## Read-only MCP connector pass");
    expect(markdown).toContain("manual-pass.md");
    expect(markdown).toContain("| schema-sales-tables | sales_manager |");
    expect(markdown).not.toContain("test-bearer-token");

    const directory = await mkdtemp(join(tmpdir(), "step18-evals-"));
    tempDirs.push(directory);
    const paths = await writeEvalResults(report, directory);
    expect(await readFile(paths.markdownPath, "utf8")).toBe(markdown);
    expect(JSON.parse(await readFile(paths.jsonPath, "utf8"))).toEqual(report);
  });

  it("parses CLI options and rejects conflicting or invalid flags", () => {
    expect(parseCliArgs([])).toMatchObject({
      help: false,
      choiceOnly: false,
      connectorOnly: false,
    });
    expect(parseCliArgs(["--help"])).toMatchObject({ help: true });
    expect(
      parseCliArgs(["--choice-only", "--model", "claude-sonnet-5-5", "--results-dir", "out"]),
    ).toMatchObject({
      choiceOnly: true,
      model: "claude-sonnet-5-5",
      resultsDir: expect.stringMatching(/out$/),
    });
    expect(parseCliArgs(["--connector-limit=8"])).toMatchObject({ connectorLimit: 8 });
    expect(parseCliArgs(["--min-pass-rate", "0.9"])).toMatchObject({ minPassRate: 0.9 });
    expect(parseCliArgs(["--min-pass-rate=0"]).minPassRate).toBe(0);
    expect(() => parseCliArgs(["--min-pass-rate", "1.1"])).toThrow(/number from 0 to 1/);
    expect(() => parseCliArgs(["--min-pass-rate", "abc"])).toThrow(/number from 0 to 1/);
    expect(() => parseCliArgs(["--choice-only", "--connector-only"])).toThrow(/cannot be used together/);
    expect(() => parseCliArgs(["--connector-limit", "0"])).toThrow(/positive whole number/);
    expect(() => parseCliArgs(["--model"])).toThrow(/needs a value/);
    expect(() => parseCliArgs(["--bogus"])).toThrow(/Unknown option/);
  });

  it("blocks releases when the pass rate falls below the gate or no outcomes ran", () => {
    expect(evaluatePassRateGate([{ passed: true }, { passed: true }], 0.9)).toEqual({
      passed: 2,
      total: 2,
      passRate: 1,
      ok: true,
    });
    // 27 of 30 is exactly 0.9, so a 0.9 gate still passes.
    const thirty = Array.from({ length: 30 }, (_, index) => ({ passed: index < 27 }));
    expect(evaluatePassRateGate(thirty, 0.9)).toMatchObject({ passed: 27, total: 30, ok: true });
    expect(evaluatePassRateGate(thirty, 0.91)).toMatchObject({ ok: false });
    expect(evaluatePassRateGate([], 0.9)).toMatchObject({ passed: 0, total: 0, passRate: 0, ok: false });
  });
});
