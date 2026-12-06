/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureAuthSchema, seedTestIdentity, testAdminToken, TEST_RESOURCE } from "./support";

type JsonSchemaProperty = {
  enum?: string[];
  type?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: {
    required?: string[];
    properties?: Record<string, JsonSchemaProperty>;
  };
};

type ToolInfo = {
  name: string;
  inputSchema?: {
    required?: string[];
    properties?: Record<string, JsonSchemaProperty>;
  };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
};

type McpMessage = {
  result?: {
    tools?: ToolInfo[];
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
};

async function callMcp(
  method: "tools/list" | "tools/call",
  id: number,
  params: Record<string, unknown>,
): Promise<{ status: number; message: McpMessage }> {
  const response = await exports.default.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await testAdminToken()}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(method === "tools/call" && typeof params.name === "string"
        ? { "mcp-name": params.name }
        : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "step-06-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }));
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
  return {
    status: response.status,
    message: JSON.parse(dataLine?.slice(5).trim() ?? text) as McpMessage,
  };
}

describe("Step 06 sales tools", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedTestIdentity();
  });

  it("exposes sales schema, analysis and order tools instead of KV note tools", async () => {
    const { status, message } = await callMcp("tools/list", 1, {});
    const names = message.result?.tools?.map((tool) => tool.name) ?? [];

    expect(status).toBe(200);
    expect(names).toEqual(expect.arrayContaining([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
    ]));
    expect(names).not.toEqual(expect.arrayContaining([
      "create_note", "delete_note", "get_note", "list_notes", "update_note",
    ]));
    const businessQuestionTool = message.result?.tools?.find((tool) => tool.name === "answer_business_question");
    expect(businessQuestionTool?.inputSchema?.properties?.question?.enum).toHaveLength(10);
    expect(businessQuestionTool?.inputSchema?.properties).not.toHaveProperty("sql");

    const listOrdersTool = message.result?.tools?.find((tool) => tool.name === "list_orders");
    expect(listOrdersTool?.inputSchema?.properties).toEqual(expect.objectContaining({
      from: expect.anything(),
      to: expect.anything(),
      customer: expect.anything(),
      product: expect.anything(),
      limit: expect.anything(),
      cursor: expect.anything(),
    }));
    expect(listOrdersTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(listOrdersTool?.inputSchema?.properties).not.toHaveProperty("sql");

    const summaryTool = message.result?.tools?.find((tool) => tool.name === "get_sales_summary");
    expect(summaryTool?.inputSchema?.properties?.groupBy?.enum).toEqual(["month", "product", "customer"]);
    expect(summaryTool?.inputSchema?.properties).not.toHaveProperty("orgId");

    const createOrderTool = message.result?.tools?.find((tool) => tool.name === "create_order");
    expect(createOrderTool?.inputSchema?.required).toEqual(expect.arrayContaining([
      "customerEmail",
      "lines",
    ]));
    expect(createOrderTool?.inputSchema?.properties?.status?.enum).toEqual(["pending", "paid"]);
    expect(createOrderTool?.inputSchema?.properties?.lines?.minItems).toBe(1);
    expect(createOrderTool?.inputSchema?.properties?.lines?.maxItems).toBe(50);
    expect(createOrderTool?.inputSchema?.properties?.lines?.items?.properties?.quantity)
      .toEqual(expect.objectContaining({ type: "integer", minimum: 1, maximum: 100_000 }));
    expect(createOrderTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    }));
    expect(createOrderTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(createOrderTool?.inputSchema?.properties).not.toHaveProperty("sql");
    expect(createOrderTool?.inputSchema?.properties).not.toHaveProperty("total");
  });

  it("returns a readable validation error before writing anything", async () => {
    const { status, message } = await callMcp("tools/call", 2, {
      name: "create_order",
      arguments: {
        customerEmail: "not-an-email",
        lines: [{ productName: "", quantity: 0 }],
      },
    });

    expect(status).toBe(200);
    expect(message.result?.isError).toBe(true);
    const text = message.result?.content?.[0]?.text ?? "";
    expect(text).toContain("Input validation error");
    expect(text).toContain("create_order");
  });
});
