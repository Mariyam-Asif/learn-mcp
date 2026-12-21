/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, type Draft } from "../src/draft-state";
import type { CreatedOrder } from "../src/order-commands";
import { type UserState, type WorkerExports } from "../src/user-state";
import { TOOL_CALL_LIMIT_PER_MINUTE, WRITE_LIMIT_PER_MINUTE } from "../src/write-limit";
import {
  ensureAuthSchema,
  mintAccessToken,
  seedMember,
  seedTestIdentity,
  TEST_ORG_ID,
  TEST_RESOURCE,
} from "./support";

/**
 * The per-user Durable Object and the draft-order tools over the real protocol.
 *
 * These run in the Workers runtime because a Durable Object only exists there.
 * The Node suites use `allowAllUserState()` instead, so everything about drafts,
 * limits and alarms is proved here.
 */

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
};

type DraftView = {
  draft: (Omit<Draft, "updatedAt"> & { updatedAt: string }) | null;
  lastSubmission: { draftId: string; orderNumber: string; submittedAt: string } | null;
};

/**
 * Reach the same object the Worker reaches: the name is built by the tenant
 * helper from a company and user, exactly as `ctx.exports` wiring does it.
 */
function userStateForTest(orgId: string, userId: string): DurableObjectStub<UserState> {
  return (exports as unknown as WorkerExports).UserState.getByName(
    tenantObjectName({ orgId, userId }),
  );
}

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
          "io.modelcontextprotocol/clientInfo": { name: "step-16-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }));
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
  const message = JSON.parse(dataLine?.slice(5).trim() ?? text) as { result?: ToolResult };
  const fallback = message.result?.structuredContent as { confirmationRequired?: boolean; confirmationToken?: string } | undefined;
  if (fallback?.confirmationRequired && fallback.confirmationToken) {
    return callTool("confirm_action", { confirmationToken: fallback.confirmationToken }, token);
  }
  return message.result ?? {};
}

function textOf(result: ToolResult): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

let adminToken: string;

describe("the per-user write limit", () => {
  it("allows exactly 20 simultaneous writes in a minute and refuses the rest", async () => {
    const userState = userStateForTest("test-org-limit", "test-user-limit");

    // All calls are sent at once: the object serializes them, so the 21st sees
    // the count the first 20 committed instead of a stale zero.
    const results = await Promise.all(
      Array.from({ length: WRITE_LIMIT_PER_MINUTE + 5 }, () => userState.checkWrite()),
    );

    expect(results.filter((result) => result.allowed)).toHaveLength(WRITE_LIMIT_PER_MINUTE);
    const refused = results.filter((result) => !result.allowed);
    expect(refused).toHaveLength(5);
    for (const result of refused) {
      expect(result.remaining).toBe(0);
      expect(result.retryAfterSeconds).toBeGreaterThan(0);
    }
  });

  it("counts each user separately, so one person's limit never blocks another", async () => {
    const first = userStateForTest("test-org-limit", "test-user-limit-neighbour");
    const second = userStateForTest("test-org-limit", "test-user-limit-neighbour-2");

    await Promise.all(
      Array.from({ length: WRITE_LIMIT_PER_MINUTE }, () => first.checkWrite()),
    );
    expect((await first.checkWrite()).allowed).toBe(false);
    expect((await second.checkWrite()).allowed).toBe(true);
  });

  it("returns a recoverable 429 to the model and leaves read tools working", async () => {
    const orgId = "test-org-limit-tool";
    const userId = "test-user-limit-tool";
    await seedMember({ userId, orgId, role: "member" });
    const token = await mintAccessToken({ sub: userId, org_id: orgId });

    const userState = userStateForTest(orgId, userId);
    for (let call = 0; call < WRITE_LIMIT_PER_MINUTE; call += 1) {
      await userState.checkWrite();
    }

    const refused = await callTool(
      "add_to_draft",
      { lines: [{ productName: "Test Widget", quantity: 1 }] },
      token,
    );
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Rate limited (429)");
    expect(textOf(refused)).toContain("Wait");
    expect(textOf(refused)).toContain("Read-only tools still work");

    // The refused write changed nothing, and reads are not counted.
    const view = await callTool("view_draft", {}, token);
    expect(view.isError).toBeFalsy();
    expect((view.structuredContent as DraftView).draft).toBeNull();
  });
});

describe("the per-user tool-call limit", () => {
  it("limits read and write tool calls atomically and separately per user", async () => {
    const first = userStateForTest("tool-limit-company", "tool-limit-user-a");
    const second = userStateForTest("tool-limit-company", "tool-limit-user-b");
    const calls = await Promise.all(
      Array.from({ length: TOOL_CALL_LIMIT_PER_MINUTE + 4 }, () => first.checkToolCall()),
    );
    expect(calls.filter((call) => call.allowed)).toHaveLength(TOOL_CALL_LIMIT_PER_MINUTE);
    expect(calls.filter((call) => !call.allowed)).toHaveLength(4);
    expect((await second.checkToolCall()).allowed).toBe(true);
  });

  it("refuses a read tool after the user's tool-call window is exhausted", async () => {
    const orgId = "tool-limit-call-company";
    const userId = "tool-limit-call-user";
    await seedMember({ userId, orgId, role: "member" });
    const token = await mintAccessToken({ sub: userId, org_id: orgId });
    const userState = userStateForTest(orgId, userId);
    for (let call = 0; call < TOOL_CALL_LIMIT_PER_MINUTE; call += 1) {
      await userState.checkToolCall();
    }

    const refused = await callTool("get_company_settings", {}, token);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Rate limited (429)");
    expect(textOf(refused)).toContain("tool calls per minute");
  });
});

describe("the draft-order tools", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedTestIdentity();
    adminToken = await mintAccessToken({ sub: "test-user-admin", org_id: TEST_ORG_ID });
  });

  it("builds one order across several messages and clears it only when asked", async () => {
    const first = await callTool(
      "add_to_draft",
      { lines: [{ productName: "Test Widget", quantity: 2 }] },
      adminToken,
    );
    expect(first.isError).toBeFalsy();
    const afterFirst = first.structuredContent as { draftId: string; lines: Draft["lines"] };
    expect(afterFirst.lines).toEqual([{ productName: "Test Widget", quantity: 2 }]);

    // The same product again merges into its line instead of adding a second.
    const second = await callTool(
      "add_to_draft",
      { lines: [{ productName: "Test Widget", quantity: 3 }, { productName: "Test Gadget", quantity: 1 }] },
      adminToken,
    );
    const afterSecond = second.structuredContent as { draftId: string; lines: Draft["lines"] };
    expect(afterSecond.draftId).toBe(afterFirst.draftId);
    expect(afterSecond.lines).toEqual([
      { productName: "Test Widget", quantity: 5 },
      { productName: "Test Gadget", quantity: 1 },
    ]);

    const view = await callTool("view_draft", {}, adminToken);
    const seen = view.structuredContent as DraftView;
    expect(seen.draft?.lines).toEqual(afterSecond.lines);
    expect(seen.draft?.customerEmail).toBeNull();
    expect(textOf(view)).toContain("customer not set yet");

    // Submitting is refused before any database work until a customer is set.
    const submit = await callTool("submit_draft", {}, adminToken);
    expect(submit.isError).toBe(true);
    expect(textOf(submit)).toContain("has no customer yet");

    const cleared = await callTool("clear_draft", {}, adminToken);
    expect(cleared.structuredContent).toEqual({ cleared: true });

    const empty = await callTool("view_draft", {}, adminToken);
    expect((empty.structuredContent as DraftView).draft).toBeNull();
    expect(textOf(empty)).toContain("no draft order");
  });

  it("keeps one person's draft in one company out of the same person's other company", async () => {
    const userId = "test-user-two-companies";
    const orgA = "test-org-draft-a";
    const orgB = "test-org-draft-b";
    await seedMember({ userId, orgId: orgA, role: "member" });
    await seedMember({ userId, orgId: orgB, role: "member" });
    const tokenA = await mintAccessToken({ sub: userId, org_id: orgA });
    const tokenB = await mintAccessToken({ sub: userId, org_id: orgB });

    const added = await callTool(
      "add_to_draft",
      { customerEmail: "buyer@draft-a.test", lines: [{ productName: "Test Widget", quantity: 4 }] },
      tokenA,
    );
    expect(added.isError).toBeFalsy();

    const inA = await callTool("view_draft", {}, tokenA);
    expect((inA.structuredContent as DraftView).draft?.lines).toEqual([
      { productName: "Test Widget", quantity: 4 },
    ]);

    // Same person and user id, different company: a different object, so no
    // draft is visible and nothing carries across the tenant boundary.
    const inB = await callTool("view_draft", {}, tokenB);
    expect((inB.structuredContent as DraftView).draft).toBeNull();
  });

  it("keeps the draft when the order cannot be saved", async () => {
    // The Workers test has no PostgreSQL behind Hyperdrive, so createOrder
    // fails. The order was never saved, so the draft must still be there.
    const userState = userStateForTest(TEST_ORG_ID, "test-user-admin");
    await runInDurableObject(userState, async (_instance, state) => {
      await state.storage.put("draft", {
        draftId: "draft-unsaved",
        customerEmail: "buyer@draft.test",
        orderedAt: "2026-03-01",
        status: "pending",
        lines: [{ productName: "Test Widget", quantity: 2 }],
        updatedAt: Date.now(),
      } satisfies Draft);
    });

    const submit = await callTool("submit_draft", {}, adminToken);
    expect(submit.isError).toBe(true);

    const view = await callTool("view_draft", {}, adminToken);
    const seen = view.structuredContent as DraftView;
    expect(seen.draft?.draftId).toBe("draft-unsaved");
    expect(seen.draft?.lines).toEqual([{ productName: "Test Widget", quantity: 2 }]);
  });

  it("gives one user ID in two companies two separate objects with separate storage", async () => {
    const userId = "test-user-shared-id";
    const namespace = (exports as unknown as WorkerExports).UserState;
    const nameA = tenantObjectName({ orgId: "test-org-object-a", userId });
    const nameB = tenantObjectName({ orgId: "test-org-object-b", userId });

    // The names include the company, so the two companies address two objects,
    // even though the user ID is the same.
    expect(nameA).not.toBe(nameB);
    expect(namespace.idFromName(nameA).toString()).not.toBe(
      namespace.idFromName(nameB).toString(),
    );

    // Living proof beyond the names: a value written for company A is not in
    // company B's object's storage.
    const objectA = namespace.getByName(nameA);
    const objectB = namespace.getByName(nameB);
    await runInDurableObject(objectA, (_instance, state) =>
      state.storage.put("marker", "company-a"),
    );
    expect(
      await runInDurableObject(objectB, (_instance, state) => state.storage.get("marker")),
    ).toBeUndefined();
    expect(
      await runInDurableObject(objectA, (_instance, state) => state.storage.get("marker")),
    ).toBe("company-a");
  });
});

describe("the draft alarm", () => {
  it("clears a draft idle for a day and keeps one that was just changed", async () => {
    const orgId = "test-org-alarm";
    const userId = "test-user-alarm";
    const userState = userStateForTest(orgId, userId);

    const seedDraft = (updatedAt: number) => runInDurableObject(
      userState,
      async (_instance, state) => {
        const draft: Draft = {
          draftId: "draft-alarm",
          customerEmail: null,
          orderedAt: null,
          status: "pending",
          lines: [{ productName: "Test Widget", quantity: 1 }],
          updatedAt,
        };
        await state.storage.put("draft", draft);
        await state.storage.setAlarm(updatedAt + DRAFT_TTL_MS);
      },
    );
    const storedDraft = () => runInDurableObject(
      userState,
      (_instance, state) => state.storage.get<Draft>("draft"),
    );

    // A draft idle for longer than the day is removed by the object's own timer.
    await seedDraft(Date.now() - DRAFT_TTL_MS - 60_000);
    expect(await runDurableObjectAlarm(userState)).toBe(true);
    expect(await storedDraft()).toBeUndefined();

    // A draft changed recently survives; the alarm moves to its real expiry.
    await seedDraft(Date.now());
    expect(await runDurableObjectAlarm(userState)).toBe(true);
    expect(await storedDraft()).toBeDefined();
    const nextAlarm = await runInDurableObject(
      userState,
      (_instance, state) => state.storage.getAlarm(),
    );
    expect(nextAlarm).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });
});

describe("finishing a submit", () => {
  const order: CreatedOrder = {
    orderId: "42",
    outboxEventIds: [],
    orderNumber: "SO-2026-0042",
    orderedAt: "2026-03-01",
    status: "pending",
    customerName: "Test Buyer",
    customerEmail: "buyer@draft.test",
    lines: [{
      lineNumber: 1,
      productName: "Test Widget",
      quantity: 2,
      unitPriceAtSale: "10.00",
      lineTotal: "20.00",
    }],
    lineCount: 1,
    total: "20.00",
  };

  /** Seed a draft at a known version, the way submit_draft reads it. */
  async function seedDraft(
    userState: DurableObjectStub<UserState>,
    updatedAt: number,
  ): Promise<void> {
    await runInDurableObject(userState, async (_instance, state) => {
      const draft: Draft = {
        draftId: "draft-submit",
        customerEmail: "buyer@draft.test",
        orderedAt: "2026-03-01",
        status: "pending",
        lines: [{ productName: "Test Widget", quantity: 2 }],
        updatedAt,
      };
      await state.storage.put("draft", draft);
      await state.storage.setAlarm(updatedAt + DRAFT_TTL_MS);
    });
  }

  const storedDraft = (userState: DurableObjectStub<UserState>) => runInDurableObject(
    userState,
    (_instance, state) => state.storage.get<Draft>("draft"),
  );

  it("clears only the version of the draft that was actually saved", async () => {
    const userState = userStateForTest("test-org-submit", "test-user-submit");
    const version = Date.now();
    await seedDraft(userState, version);

    const result = await userState.completeSubmit({
      draftId: "draft-submit",
      order,
      submittedUpdatedAt: version,
    });

    expect(result).toEqual({ cleared: true, draftChanged: false });
    expect(await storedDraft(userState)).toBeUndefined();

    // The order number is kept, so a retry whose response was lost can be
    // answered with the order that already exists.
    const lastSubmission = await runInDurableObject(
      userState,
      (_instance, state) => state.storage.get<{ order: CreatedOrder }>("lastSubmission"),
    );
    expect(lastSubmission?.order.orderNumber).toBe(order.orderNumber);
  });

  it("keeps a line added while the order was saving, under a new draft id", async () => {
    const userState = userStateForTest("test-org-submit", "test-user-submit-race");
    const savedVersion = Date.now();
    await seedDraft(userState, savedVersion);

    // The order read this version; before the storage write landed, add_to_draft
    // moved the draft on, so its updatedAt is newer.
    await runInDurableObject(userState, async (_instance, state) => {
      const draft = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", {
        ...draft,
        lines: [...draft.lines, { productName: "Test Gadget", quantity: 1 }],
        updatedAt: savedVersion + 5,
      });
    });

    const result = await userState.completeSubmit({
      draftId: "draft-submit",
      order,
      submittedUpdatedAt: savedVersion,
    });

    expect(result).toEqual({ cleared: false, draftChanged: true });
    const draft = await storedDraft(userState);
    expect(draft?.lines).toEqual([
      { productName: "Test Widget", quantity: 2 },
      { productName: "Test Gadget", quantity: 1 },
    ]);
    // A fresh id means submitting these lines creates its own order instead of
    // finding the one just saved by draft id.
    expect(draft?.draftId).not.toBe("draft-submit");

    // The alarm still covers the kept draft.
    const alarm = await runInDurableObject(
      userState,
      (_instance, state) => state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
  });

  it("advances the draft version when two edits land in the same millisecond", async () => {
    const userState = userStateForTest("test-org-submit", "test-user-same-ms-edit");
    const savedVersion = Date.now();
    await seedDraft(userState, savedVersion);

    const changed = await userState.addToDraft({
      lines: [{ productName: "Test Gadget", quantity: 1 }],
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.draft.updatedAt).toBeGreaterThan(savedVersion);

    const result = await userState.completeSubmit({
      draftId: "draft-submit",
      order,
      submittedUpdatedAt: savedVersion,
    });
    expect(result).toEqual({ cleared: false, draftChanged: true });
    expect((await storedDraft(userState))?.lines).toEqual([
      { productName: "Test Widget", quantity: 2 },
      { productName: "Test Gadget", quantity: 1 },
    ]);
  });
});
