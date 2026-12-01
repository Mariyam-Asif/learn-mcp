/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type JsonRpcResponse = {
  id: number;
  error?: { message: string };
  result?: {
    content?: Array<{ type: string; text?: string }>;
  };
};

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
  const responseText = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const jsonText = contentType.includes("text/event-stream")
    ? responseText
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trim()
    : responseText;

  if (!jsonText) {
    throw new Error("MCP server returned no JSON-RPC response.");
  }

  return JSON.parse(jsonText) as JsonRpcResponse;
}

describe("stateless MCP request isolation", () => {
  it("keeps 20 concurrent greet calls isolated", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Customer ${index + 1}`);

    const responses = await Promise.all(
      names.map((name, index) =>
        exports.default.fetch(
          new Request("https://learn-mcp-step-01.test/mcp", {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "mcp-protocol-version": "2026-07-28",
              "mcp-method": "tools/call",
              "mcp-name": "greet",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: index + 1,
              method: "tools/call",
              params: {
                name: "greet",
                arguments: { name },
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientInfo": {
                    name: "learn-mcp-step-01-test",
                    version: "1.0.0",
                  },
                  "io.modelcontextprotocol/clientCapabilities": {},
                },
              },
            }),
          }),
        ),
      ),
    );

    const results = await Promise.all(responses.map(readJsonRpcResponse));

    results.forEach((result, index) => {
      const expectedName = names[index];
      const text = result.result?.content
        ?.filter((item) => item.type === "text")
        .map((item) => item.text ?? "")
        .join("\n");

      expect(result.error).toBeUndefined();
      expect(result.id).toBe(index + 1);
      expect(text).toBe(`Hello, ${expectedName}! Welcome to Stockroom.`);
    });
  });
});
