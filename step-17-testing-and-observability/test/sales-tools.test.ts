/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureAuthSchema,
  mintAccessToken,
  seedMember,
  seedTestIdentity,
  testAdminToken,
  TEST_ORG_ID,
  TEST_RESOURCE,
  TEST_USER_ID,
} from "./support";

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
  description?: string;
  inputSchema?: {
    required?: string[];
    properties?: Record<string, JsonSchemaProperty>;
  };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

type McpMessage = {
  result?: {
    tools?: ToolInfo[];
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: {
      members?: Array<{ userId: string; role: string }>;
      confirmationRequired?: boolean;
      confirmationToken?: string;
    };
  };
};

async function callMcp(
  method: "tools/list" | "tools/call",
  id: number,
  params: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; message: McpMessage }> {
  const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token ?? await testAdminToken()}`,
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
          "io.modelcontextprotocol/clientInfo": { name: "step-17-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }));
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
  const message = {
    status: response.status,
    message: JSON.parse(dataLine?.slice(5).trim() ?? text) as McpMessage,
  };
  const fallback = message.message.result?.structuredContent;
  if (method === "tools/call" && fallback?.confirmationRequired && fallback.confirmationToken) {
    return callMcp("tools/call", id + 1000, { name: "confirm_action", arguments: { confirmationToken: fallback.confirmationToken } }, token);
  }
  return message;
}

describe("Step 17 sales tools", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedTestIdentity();
  });

  it("requires the scope assigned to each tool and answers with an insufficient-scope 403", async () => {
    const readOnlyToken = await mintAccessToken({
      sub: TEST_USER_ID,
      org_id: TEST_ORG_ID,
      scope: "openid profile email stockroom:read",
    });
    const write = await callMcp("tools/call", 20, {
      name: "add_to_draft",
      arguments: { lines: [{ productName: "Widget", quantity: 1 }] },
    }, readOnlyToken);
    expect(write.status).toBe(403);

    const challengeResponse = await exports.default!.fetch(new Request(TEST_RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${readOnlyToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "add_to_draft",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 21, method: "tools/call",
        params: { name: "add_to_draft", arguments: { lines: [{ productName: "Widget", quantity: 1 }] },
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "scope-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    }));
    expect(challengeResponse.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(challengeResponse.headers.get("www-authenticate")).toContain("stockroom:write");
  });

  it("requires admin scope even for a current company admin", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID, scope: "stockroom:read stockroom:write" });
    const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "remove_member" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "remove_member", arguments: { email: "someone@example.com" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "scope-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
    }));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain("stockroom:admin");
  });

  it("exposes sales schema, analysis and order tools instead of KV note tools", async () => {
    const { status, message } = await callMcp("tools/list", 1, {});
    const names = message.result?.tools?.map((tool) => tool.name) ?? [];

    expect(status).toBe(200);
    expect(names).toEqual(expect.arrayContaining([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_import_status",
      "get_report_status",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "view_draft",
    ]));
    expect(names).not.toEqual(expect.arrayContaining([
      "create_note", "delete_note", "get_note", "list_notes", "update_note",
    ]));

    // No tool takes the company or the user as input: both come from the
    // verified token, so a model cannot name another company.
    for (const tool of message.result?.tools ?? []) {
      const properties = tool.inputSchema?.properties ?? {};
      expect(properties).not.toHaveProperty("orgId");
      expect(properties).not.toHaveProperty("org_id");
      expect(properties).not.toHaveProperty("userId");
      expect(properties).not.toHaveProperty("user_id");
    }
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
      openWorldHint: true,
    }));
    expect(createOrderTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(createOrderTool?.inputSchema?.properties).not.toHaveProperty("sql");
    expect(createOrderTool?.inputSchema?.properties).not.toHaveProperty("total");

    // The bulk import writes an import row and queues work, so it is neither
    // read-only nor destructive, and it must never take a company or user ID.
    const bulkImportTool = message.result?.tools?.find(
      (tool) => tool.name === "bulk_import_orders",
    );
    expect(bulkImportTool?.inputSchema?.required).toEqual(["csv"]);
    expect(bulkImportTool?.inputSchema?.properties?.csv?.type).toBe("string");
    expect(bulkImportTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    }));
    expect(bulkImportTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(bulkImportTool?.inputSchema?.properties).not.toHaveProperty("userId");

    // The import report only reads, so it is read-only and idempotent, and it
    // takes one ID rather than naming a company or a person.
    const importStatusTool = message.result?.tools?.find(
      (tool) => tool.name === "get_import_status",
    );
    expect(importStatusTool?.inputSchema?.required).toEqual(["importId"]);
    expect(importStatusTool?.inputSchema?.properties?.importId?.type).toBe("string");
    expect(importStatusTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    }));
    expect(importStatusTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(importStatusTool?.inputSchema?.properties).not.toHaveProperty("userId");

    // Starting a report writes its row and starts a Workflow run, so it is a
    // write that is neither destructive nor idempotent: each call is a new
    // report with its own ID.
    const startReportTool = message.result?.tools?.find(
      (tool) => tool.name === "start_sales_report",
    );
    expect(startReportTool?.inputSchema?.required).toEqual(["year"]);
    expect(startReportTool?.inputSchema?.properties?.year).toEqual(
      expect.objectContaining({ type: "integer", minimum: 2000, maximum: 2100 }),
    );
    expect(startReportTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    }));
    expect(startReportTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(startReportTool?.inputSchema?.properties).not.toHaveProperty("userId");

    // The status tool only reads one report, so it takes the report ID and is
    // read-only and idempotent.
    const reportStatusTool = message.result?.tools?.find(
      (tool) => tool.name === "get_report_status",
    );
    expect(reportStatusTool?.inputSchema?.required).toEqual(["reportId"]);
    expect(reportStatusTool?.inputSchema?.properties?.reportId?.type).toBe("string");
    expect(reportStatusTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    }));
    expect(reportStatusTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(reportStatusTool?.inputSchema?.properties).not.toHaveProperty("userId");

    const policyTool = message.result?.tools?.find(
      (tool) => tool.name === "search_sales_policy",
    );
    expect(policyTool?.inputSchema?.required).toEqual(["question"]);
    expect(policyTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(policyTool?.inputSchema?.properties).not.toHaveProperty("sql");
    expect(policyTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: true,
    }));
    expect(policyTool?.description).toMatch(/cite the document and line/i);
    expect(policyTool?.description).toMatch(/abstained/i);

    const productsTool = message.result?.tools?.find(
      (tool) => tool.name === "find_products",
    );
    expect(productsTool?.inputSchema?.required).toEqual(["query"]);
    expect(productsTool?.inputSchema?.properties?.limit?.maximum).toBe(10);
    expect(productsTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(productsTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: true,
    }));
    expect(productsTool?.description).toMatch(/cite the product name/i);

    const addPolicyTool = message.result?.tools?.find(
      (tool) => tool.name === "add_policy_document",
    );
    expect(addPolicyTool?.inputSchema?.required).toEqual(["documentId", "content"]);
    expect(addPolicyTool?.inputSchema?.properties).not.toHaveProperty("orgId");
    expect(addPolicyTool?.annotations).toEqual(expect.objectContaining({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    }));
    expect(addPolicyTool?.description).toMatch(/admin/i);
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

  it("refuses a report request before touching the database", async () => {
    // The year is checked by the tool's schema, so a bad year never reaches
    // Neon and never starts a run.
    const badYear = await callMcp("tools/call", 7, {
      name: "start_sales_report",
      arguments: { year: 1999 },
    });
    expect(badYear.status).toBe(200);
    expect(badYear.message.result?.isError).toBe(true);
    expect(badYear.message.result?.content?.[0]?.text).toContain("Input validation error");

    // A report ID that is not a UUID is refused the same way.
    const badId = await callMcp("tools/call", 8, {
      name: "get_report_status",
      arguments: { reportId: "not-a-report-id" },
    });
    expect(badId.status).toBe(200);
    expect(badId.message.result?.isError).toBe(true);
    expect(badId.message.result?.content?.[0]?.text).toContain("Input validation error");
  });

  it("refuses a member's policy document write before touching data", async () => {
    const userId = "test-user-member-policy";
    const orgId = "test-org-member-policy";
    await seedMember({ userId, orgId, role: "member" });
    const token = await mintAccessToken({ sub: userId, org_id: orgId });

    const { status, message } = await callMcp(
      "tools/call",
      6,
      {
        name: "add_policy_document",
        arguments: {
          documentId: "discounts.md",
          content: "# Discounts\n\n1. A member must not write this rule.",
        },
      },
      token,
    );

    expect(status).toBe(200);
    expect(message.result?.isError).toBe(true);
    expect(message.result?.content?.[0]?.text).toContain("Forbidden (403)");
  });

  it("stops a demoted admin from using an admin tool on the next call", async () => {    const userId = "test-user-demoted-admin";
    const orgId = "test-org-demoted-admin";
    await seedMember({ userId, orgId, role: "admin" });
    const token = await mintAccessToken({ sub: userId, org_id: orgId });

    const before = await callMcp(
      "tools/call",
      3,
      { name: "list_company_members", arguments: {} },
      token,
    );
    expect(before.status).toBe(200);
    expect(before.message.result?.isError).toBeFalsy();

    // The token still says the user connected to this company; only the
    // membership row changes. The next request must read the new role.
    await env.learn_mcp_step_17_auth
      .prepare(
        'UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?',
      )
      .bind("member", userId, orgId)
      .run();

    const after = await callMcp(
      "tools/call",
      4,
      { name: "list_company_members", arguments: {} },
      token,
    );
    expect(after.status).toBe(200);
    expect(after.message.result?.isError).toBe(true);
    expect(after.message.result?.content?.[0]?.text).toContain("Forbidden (403)");
  });

  it("rejects a company or user id passed as a tool argument", async () => {
    const otherUserId = "test-user-other-company";
    const otherOrgId = "test-org-other-company";
    await seedMember({ userId: otherUserId, orgId: otherOrgId, role: "admin" });
    const token = await mintAccessToken({
      sub: TEST_USER_ID,
      org_id: TEST_ORG_ID,
    });

    const { status, message } = await callMcp(
      "tools/call",
      5,
      {
        name: "list_company_members",
        arguments: {
          orgId: otherOrgId,
          organizationId: otherOrgId,
          userId: otherUserId,
        },
      },
      token,
    );

    expect(status).toBe(200);
    expect(message.result?.isError).toBe(true);
    expect(message.result?.content?.[0]?.text).toContain("Input validation error");
  });
});
