/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureAuthSchema, seedTestIdentity, testAdminToken, TEST_RESOURCE } from "./support";

describe("Step 05 read-only sales tools", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedTestIdentity();
  });

  it("exposes sales schema and analysis tools instead of KV note tools", async () => {
    const response = await exports.default.fetch(new Request(TEST_RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await testAdminToken()}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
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
            "io.modelcontextprotocol/clientInfo": { name: "step-05-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }));
    const text = await response.text();
    const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
    const message = JSON.parse(dataLine?.slice(5).trim() ?? text) as {
      result?: { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, { enum?: string[] }> } }> };
    };
    const names = message.result?.tools?.map((tool) => tool.name) ?? [];

    expect(response.status).toBe(200);
    expect(names).toEqual(expect.arrayContaining([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]));
    expect(names).not.toEqual(expect.arrayContaining([
      "create_note", "delete_note", "get_note", "list_notes", "update_note",
    ]));
    const businessQuestionTool = message.result?.tools?.find((tool) => tool.name === "answer_business_question");
    expect(businessQuestionTool?.inputSchema?.properties?.question?.enum).toHaveLength(10);
    expect(businessQuestionTool?.inputSchema?.properties).not.toHaveProperty("sql");
  });
});
