/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureAuthSchema,
  seedTestIdentity,
  testAdminToken,
  TEST_RESOURCE,
} from "./support";
import { ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI } from "../src/widget-uris";

type ToolInfo = {
  name: string;
  description?: string;
  _meta?: Record<string, unknown>;
};

type ResourceInfo = {
  uri: string;
  name: string;
  mimeType?: string;
};

type McpMessage = {
  result?: {
    tools?: ToolInfo[];
    resources?: ResourceInfo[];
    contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
  };
};

async function callMcp(
  method: "tools/list" | "resources/list" | "resources/read",
  id: number,
  params: Record<string, unknown>,
): Promise<{ status: number; message: McpMessage }> {
  // The stateless handler routes on these headers; resources/read is named by
  // its uri, every other method here by nothing.
  const name = method === "resources/read" ? params.uri : undefined;
  const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await testAdminToken()}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "step-09-test", version: "1.0.0" },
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

describe("Step 09 widgets", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedTestIdentity();
  });

  it("names the orders table as the UI for list_orders", async () => {
    const { status, message } = await callMcp("tools/list", 1, {});
    const tool = message.result?.tools?.find((item) => item.name === "list_orders");

    expect(status).toBe(200);
    expect(tool?._meta).toMatchObject({ ui: { resourceUri: ORDERS_TABLE_URI } });
    expect(tool?.description).toContain("individual order records");
    expect(tool?.description).toContain("OrdersTable");
    // registerAppTool also writes the older key, so a host that reads only the
    // deprecated field still renders the widget.
    expect(tool?._meta?.["ui/resourceUri"]).toBe(ORDERS_TABLE_URI);
  });

  it("links the summary and form tools to their widgets and hides the write helper from the model", async () => {
    const { status, message } = await callMcp("tools/list", 4, {});
    const tools = message.result?.tools ?? [];
    const chart = tools.find((item) => item.name === "get_sales_summary");
    const form = tools.find((item) => item.name === "open_order_form");
    const submit = tools.find((item) => item.name === "create_order");

    expect(status).toBe(200);
    expect(chart?._meta).toMatchObject({ ui: { resourceUri: SALES_CHART_URI } });
    expect(form?._meta).toMatchObject({ ui: { resourceUri: ORDER_FORM_URI } });
    expect(submit?._meta).toMatchObject({ ui: { visibility: ["app"] } });
    expect(chart?.description).toContain("aggregated sales totals");
    expect(chart?.description).toContain("SalesChart");
    expect(form?.description).toContain("every request to create or record an order");
  });

  it("lists the widget as an MCP App resource", async () => {
    const { status, message } = await callMcp("resources/list", 2, {});
    const resources = message.result?.resources ?? [];

    expect(status).toBe(200);
    for (const uri of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI]) {
      expect(resources.find((item) => item.uri === uri)?.mimeType).toBe("text/html;profile=mcp-app");
    }
  });

  it("serves each widget as one self-contained HTML document", async () => {
    for (const [id, uri] of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI].entries()) {
      const { status, message } = await callMcp("resources/read", id + 5, { uri });
      const content = message.result?.contents?.[0];
      const html = content?.text ?? "";

      expect(status).toBe(200);
      expect(content?.mimeType).toBe("text/html;profile=mcp-app");
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain("<style");
      expect(html).not.toMatch(/<script[^>]*\bsrc=/i);
      expect(html).not.toMatch(/<link[^>]*stylesheet/i);
    }
  });
});
