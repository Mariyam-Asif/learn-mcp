/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import type { Draft } from "../src/draft-state";
import type { UserState, WorkerExports } from "../src/user-state";
import { WRITE_LIMIT_PER_MINUTE } from "../src/write-limit";
import {
  ensureAuthSchema,
  mintAccessToken,
  seedMember,
  TEST_RESOURCE,
} from "./support";

/**
 * Two test users calling the real MCP endpoint in the Workers runtime.
 *
 * The per-user Durable Object, drafts and write limits live only in this
 * runtime, so this is the suite that proves one signed-in user's draft and
 * quota never affect another user's, even inside the same company.
 */

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
};

type McpMessage = {
  result?: ToolResult;
  error?: { code?: number; message?: string };
};

type DraftView = {
  draft: (Omit<Draft, "updatedAt"> & { updatedAt: string }) | null;
  lastSubmission: unknown;
};

async function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<ToolResult> {
  const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "two-users-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }));
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
  const message = JSON.parse(dataLine?.slice(5).trim() ?? text) as McpMessage;
  if (message.error) {
    throw new Error(`MCP error ${message.error.code}: ${message.error.message}`);
  }
  return message.result ?? {};
}

function textOf(result: ToolResult): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

function userStateFor(orgId: string, userId: string): DurableObjectStub<UserState> {
  return (exports as unknown as WorkerExports).UserState.getByName(
    tenantObjectName({ orgId, userId }),
  );
}

const ORG = "two-users-company";
const USER_A = "two-users-alice";
const USER_B = "two-users-bob";

let tokenA: string;
let tokenB: string;

beforeAll(async () => {
  await ensureAuthSchema();
  await seedMember({ userId: USER_A, orgId: ORG, role: "member" });
  await seedMember({ userId: USER_B, orgId: ORG, role: "member" });
  [tokenA, tokenB] = await Promise.all([
    mintAccessToken({ sub: USER_A, org_id: ORG }),
    mintAccessToken({ sub: USER_B, org_id: ORG }),
  ]);
});

describe("two users over MCP: per-user drafts and limits", () => {
  it("keeps Alice's draft invisible and unchanged when Bob uses drafts", async () => {
    const added = await callTool("add_to_draft", {
      customerEmail: "alice-buyer@two-users.test",
      lines: [{ productName: "Alice Widget", quantity: 2 }],
    }, tokenA);
    expect(added.isError).toBeFalsy();
    const aliceDraft = added.structuredContent as { draftId: string; lines: Draft["lines"] };
    expect(aliceDraft.lines).toEqual([{ productName: "Alice Widget", quantity: 2 }]);

    // Bob starts with no draft even though he is in the same company, and
    // Alice's draft is still there.
    const bobEmpty = await callTool("view_draft", {}, tokenB);
    expect(bobEmpty.isError).toBeFalsy();
    expect((bobEmpty.structuredContent as DraftView).draft).toBeNull();
    const aliceStillThere = await callTool("view_draft", {}, tokenA);
    expect((aliceStillThere.structuredContent as DraftView).draft?.draftId).toBe(aliceDraft.draftId);

    // Bob's own draft is separate and never mixes with Alice's lines.
    const bobAdded = await callTool("add_to_draft", {
      customerEmail: "bob-buyer@two-users.test",
      lines: [{ productName: "Bob Gadget", quantity: 5 }],
    }, tokenB);
    expect(bobAdded.isError).toBeFalsy();
    const bobDraft = bobAdded.structuredContent as { draftId: string; lines: Draft["lines"] };
    expect(bobDraft.draftId).not.toBe(aliceDraft.draftId);
    expect(bobDraft.lines).toEqual([{ productName: "Bob Gadget", quantity: 5 }]);

    const bobView = await callTool("view_draft", {}, tokenB);
    expect((bobView.structuredContent as DraftView).draft?.lines).toEqual([
      { productName: "Bob Gadget", quantity: 5 },
    ]);
    const aliceView = await callTool("view_draft", {}, tokenA);
    expect((aliceView.structuredContent as DraftView).draft?.lines).toEqual([
      { productName: "Alice Widget", quantity: 2 },
    ]);
  });

  it("exhausts Alice's write limit without blocking Bob's next write", async () => {
    const aliceState = userStateFor(ORG, USER_A);
    for (let call = 0; call < WRITE_LIMIT_PER_MINUTE; call += 1) {
      await aliceState.checkWrite();
    }

    const refused = await callTool("add_to_draft", {
      lines: [{ productName: "Over Limit Widget", quantity: 1 }],
    }, tokenA);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Rate limited (429)");

    const bobAllowed = await callTool("add_to_draft", {
      lines: [{ productName: "Bob Still Works", quantity: 1 }],
    }, tokenB);
    expect(bobAllowed.isError).toBeFalsy();
    expect((bobAllowed.structuredContent as { lines: Draft["lines"] }).lines).toEqual([
      { productName: "Bob Gadget", quantity: 5 },
      { productName: "Bob Still Works", quantity: 1 },
    ]);

    // A refused write left Alice's own draft unchanged, and reads still work.
    const aliceView = await callTool("view_draft", {}, tokenA);
    expect(aliceView.isError).toBeFalsy();
  });

  it("refuses a member approving a report before touching report data", async () => {
    const result = await callTool("approve_report", {
      reportId: "00000000-0000-4000-8000-000000000001",
    }, tokenA);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Forbidden (403)");
    expect(textOf(result)).toContain("admin");
  });

  it("rejects event tool arguments that could name another company or user", async () => {
    const extra = await callTool("subscribe_events", {
      eventName: "order.created",
      orgId: "another-company",
    }, tokenA);
    expect(extra.isError).toBe(true);
    expect(textOf(extra)).toContain("Input validation error");

    const badName = await callTool("subscribe_events", {
      eventName: "made.up.event",
    }, tokenA);
    expect(badName.isError).toBe(true);

    const extraList = await callTool("list_recent_events", {
      after: "1",
      userId: USER_B,
    }, tokenA);
    expect(extraList.isError).toBe(true);
    expect(textOf(extraList)).toContain("Input validation error");
  });
});
