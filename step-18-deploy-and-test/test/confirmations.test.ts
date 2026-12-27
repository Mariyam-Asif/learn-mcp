/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ensureAuthSchema, mintAccessToken, seedMember, TEST_ORG_ID, TEST_RESOURCE, TEST_USER_ID } from "./support";

type RpcResult = { result?: Record<string, unknown>; error?: { message?: string; data?: { reason?: string } } };

async function callTool(token: string, params: Record<string, unknown>, elicitation = true): Promise<{ response: Response; payload: RpcResult }> {
  const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": String(params.name) },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call", params: {
      ...params,
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "confirmation-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": elicitation ? { elicitation: { form: {} } } : {},
    } } }),
  }));
  const text = await response.text();
  const json = text.includes("data:") ? text.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5).trim() : text;
  return { response, payload: JSON.parse(json ?? "{}") as RpcResult };
}

describe("sealed confirmations", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedMember({ userId: TEST_USER_ID, orgId: TEST_ORG_ID, role: "admin" });
  });

  it("asks for explicit form confirmation and performs the write only on the bound retry", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(token, { name: "clear_draft", arguments: {} });
    const result = first.payload.result as { resultType?: string; requestState?: string; inputRequests?: Record<string, { params?: { message?: string; requestedSchema?: unknown } }> };
    expect(result.resultType).toBe("input_required");
    expect(result.requestState).toBeTruthy();
    expect(result.inputRequests?.confirm?.params?.message).toContain("Type CLEAR exactly");
    expect(result.inputRequests?.confirm?.params?.requestedSchema).toBeTruthy();

    const retry = await callTool(token, {
      name: "clear_draft", arguments: {}, requestState: result.requestState,
      inputResponses: { confirm: { action: "accept", content: { confirmation: "CLEAR" } } },
    });
    expect(retry.payload.error).toBeUndefined();
    expect(retry.payload.result).toBeTruthy();
  });

  it("refuses a changed confirmation state", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(token, { name: "remove_member", arguments: { email: "member@example.com" } });
    const state = (first.payload.result as { requestState: string }).requestState;
    const retry = await callTool(token, {
      name: "remove_member", arguments: { email: "different@example.com" }, requestState: `${state}x`,
      inputResponses: { confirm: { action: "accept", content: { confirmation: "different@example.com" } } },
    });
    expect(retry.payload.error?.data?.reason).toBe("invalid_request_state");
  });

  it("refuses valid sealed state when the tool arguments change", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(token, { name: "remove_member", arguments: { email: "member@example.com" } });
    const state = (first.payload.result as { requestState: string }).requestState;
    const retry = await callTool(token, {
      name: "remove_member", arguments: { email: "other@example.com" }, requestState: state,
      inputResponses: { confirm: { action: "accept", content: { confirmation: "member@example.com" } } },
    });
    expect(JSON.stringify(retry.payload)).toContain("invalid, expired, or belongs to a different request");
  });

  it("refuses a retry with no sealed state", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const retry = await callTool(token, {
      name: "clear_draft", arguments: {},
      inputResponses: { confirm: { action: "accept", content: { confirmation: "CLEAR" } } },
    });
    expect(JSON.stringify(retry.payload)).toContain("missing its sealed requestState");
  });

  it("refuses a deliberately wrong phrase without running the action", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(token, { name: "clear_draft", arguments: {} });
    const state = (first.payload.result as { requestState: string }).requestState;
    const retry = await callTool(token, {
      name: "clear_draft", arguments: {}, requestState: state,
      inputResponses: { confirm: { action: "accept", content: { confirmation: "NOT-CLEAR" } } },
    });
    expect(JSON.stringify(retry.payload)).toContain("Confirmation was not accepted. No change was made.");
  });

  it("offers the two-call fallback when elicitation is not declared", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(token, { name: "clear_draft", arguments: {} }, false);
    const confirmationToken = (first.payload.result?.structuredContent as { confirmationToken?: string } | undefined)?.confirmationToken;
    expect(confirmationToken, JSON.stringify(first.payload)).toBeTruthy();
    const fallbackText = (first.payload.result?.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
    expect(fallbackText).toContain("Ask the user to confirm");
    expect(fallbackText).toContain(confirmationToken!);
    const confirmed = await callTool(token, { name: "confirm_action", arguments: { confirmationToken } }, false);
    expect(confirmed.payload.error).toBeUndefined();
    expect(confirmed.payload.result).toBeTruthy();
  });

  it("refuses a sealed request after its five-minute expiry", async () => {
    const token = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(token, { name: "clear_draft", arguments: {} });
    const state = (first.payload.result as { requestState: string }).requestState;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    try {
      const retry = await callTool(token, {
        name: "clear_draft", arguments: {}, requestState: state,
        inputResponses: { confirm: { action: "accept", content: { confirmation: "CLEAR" } } },
      });
      expect(retry.payload.error?.data?.reason).toBe("invalid_request_state");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses request state replayed by a user in another company", async () => {
    const firstToken = await mintAccessToken({ sub: TEST_USER_ID, org_id: TEST_ORG_ID });
    const first = await callTool(firstToken, { name: "clear_draft", arguments: {} });
    const state = (first.payload.result as { requestState: string }).requestState;
    await seedMember({ userId: "another-user", orgId: "another-company", role: "admin" });
    const otherToken = await mintAccessToken({ sub: "another-user", org_id: "another-company" });
    const retry = await callTool(otherToken, {
      name: "clear_draft", arguments: {}, requestState: state,
      inputResponses: { confirm: { action: "accept", content: { confirmation: "CLEAR" } } },
    });
    expect(JSON.stringify(retry.payload).toLowerCase()).toContain("invalid or expired requeststate");
  });
});
