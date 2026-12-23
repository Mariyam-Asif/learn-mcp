/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clearCompanySettingsCache,
  readCachedCompanySettings,
  writeCachedCompanySettings,
} from "../../src/company-settings";
import {
  ensureAuthSchema,
  mintAccessToken,
  seedMember,
  TEST_RESOURCE,
} from "../support";
import { ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI } from "../../src/widget-uris";
import { SHARED_SKILL_URIS } from "../../src/skills";

/**
 * Cross-tenant suite, Workers-runtime half.
 *
 * Company A is the caller. Company B is a second company with its own people.
 * The database suite (isolation.node.test.ts) proves that A's queries cannot
 * read B's rows in the shared or dedicated database. This half proves the
 * request boundary and the tools that run on D1/KV: a token only resolves its
 * own company, no tool accepts a company or user selector, admin tools are
 * scoped to the caller's company, and a removed member is refused on the next
 * call.
 */

const COMPANY_A = {
  orgId: "tenancy-a",
  adminId: "tenancy-a-admin",
  memberId: "tenancy-a-member",
  adminEmail: "tenancy-a-admin@example.com",
  memberEmail: "tenancy-a-member@example.com",
};

const COMPANY_B = {
  orgId: "tenancy-b",
  adminId: "tenancy-b-admin",
  memberId: "tenancy-b-member",
  adminEmail: "tenancy-b-admin@example.com",
  memberEmail: "tenancy-b-member@example.com",
};

const ALL_TOOLS = [
  "add_policy_document",
  "add_to_draft",
  "answer_business_question",
  "approve_report",
  "bulk_import_orders",
  "clear_draft",
  "compare_designs",
      "confirm_action",
  "create_order",
  "describe_schema",
  "find_products",
  "generate_sales_report",
  "get_company_settings",
  "get_company_playbook",
  "get_import_status",
  "get_report_status",
  "get_sales_summary",
  "invite_member",
  "list_company_members",
  "list_my_companies",
  "list_orders",
  "list_recent_events",
  "open_order_form",
  "remove_member",
  "search_sales_policy",
  "start_sales_report",
  "submit_draft",
  "subscribe_events",
  "unsubscribe_events",
  "update_company_settings",
  "update_company_playbook",
  "view_draft",
].sort();

type ToolInfo = {
  name: string;
  inputSchema?: { properties?: Record<string, unknown> };
};

type McpMessage = {
  result?: {
    tools?: ToolInfo[];
    resources?: Array<{ uri: string; name?: string; mimeType?: string }>;
    resourceTemplates?: unknown[];
    prompts?: unknown[];
    messages?: unknown[];
    contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
};

/**
 * Call one MCP method with the modern headers the SDK requires: the method and
 * the name/uri must match the body, or the server refuses the request before a
 * handler runs.
 */
async function callMcp(
  method: string,
  id: number,
  params: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; message: McpMessage }> {
  const name =
    method === "resources/read"
      ? params.uri
      : method === "prompts/get" || method === "tools/call"
        ? params.name
        : undefined;
  const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token ?? aToken}`,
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
          "io.modelcontextprotocol/clientInfo": { name: "tenancy-suite", version: "1.0.0" },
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
  if (method === "tools/call" && fallback?.confirmationRequired && typeof fallback.confirmationToken === "string") {
    return callMcp("tools/call", id + 1000, { name: "confirm_action", arguments: { confirmationToken: fallback.confirmationToken } }, token);
  }
  return message;
}

let aToken: string;
let aMemberToken: string;
let bToken: string;

function toolText(value: McpMessage | { message: McpMessage }): string {
  const message = "message" in value ? value.message : value;
  return (message.result?.content ?? [])
    .map((item) => item.text ?? "")
    .join("\n");
}

beforeAll(async () => {
  await ensureAuthSchema();
  await seedMember({ userId: COMPANY_A.adminId, orgId: COMPANY_A.orgId, role: "admin" });
  await seedMember({ userId: COMPANY_A.memberId, orgId: COMPANY_A.orgId, role: "member" });
  await seedMember({ userId: COMPANY_B.adminId, orgId: COMPANY_B.orgId, role: "admin" });
  await seedMember({ userId: COMPANY_B.memberId, orgId: COMPANY_B.orgId, role: "member" });
  await env.learn_mcp_step_17_auth.batch([
    env.learn_mcp_step_17_auth.prepare('UPDATE "organization" SET "name" = ? WHERE "id" = ?').bind("Tenancy A", COMPANY_A.orgId),
    env.learn_mcp_step_17_auth.prepare('UPDATE "organization" SET "name" = ? WHERE "id" = ?').bind("Tenancy B", COMPANY_B.orgId),
  ]);

  [aToken, aMemberToken, bToken] = await Promise.all([
    mintAccessToken({ sub: COMPANY_A.adminId, org_id: COMPANY_A.orgId }),
    mintAccessToken({ sub: COMPANY_A.memberId, org_id: COMPANY_A.orgId }),
    mintAccessToken({ sub: COMPANY_B.adminId, org_id: COMPANY_B.orgId }),
  ]);
});

afterAll(async () => {
  await clearCompanySettingsCache(env, { orgId: COMPANY_A.orgId });
  await clearCompanySettingsCache(env, { orgId: COMPANY_B.orgId });
});

describe("cross-tenant suite: company A (shared) against company B (dedicated)", () => {
  it("lists every tool in the inventory and gives none of them a company or user selector", async () => {
    const { status, message } = await callMcp("tools/list", 1, {}, aToken);
    const tools = message.result?.tools ?? [];

    expect(status).toBe(200);
    expect(tools.map((tool) => tool.name).sort()).toEqual(ALL_TOOLS);

    for (const tool of tools) {
      const properties = tool.inputSchema?.properties ?? {};
      for (const forbidden of [
        "orgId", "org_id", "organizationId", "organization_id",
        "userId", "user_id", "companyId", "company_id", "tenantId", "tenant_id",
        "sql",
      ]) {
        expect(properties, `${tool.name} must not accept ${forbidden}`).not.toHaveProperty(forbidden);
      }
    }
  });

  it("exposes no resource or prompt that could name another company's data", async () => {
    // Widget resources are static HTML and the shared skill is the same text
    // for every company: no rows and no ids in either. Anything that resolves
    // data is a tool, and every tool takes its company from the verified token.
    const resources = await callMcp("resources/list", 2, {}, aToken);
    expect([200, 404]).toContain(resources.status);
    const uris = (resources.message.result?.resources ?? [])
      .map((resource) => resource.uri);
    // Widgets and the shared skill are the same for every caller. The company
    // playbook belongs to the verified company only, and is absent when the
    // Worker test cannot reach PostgreSQL.
    expect(uris).toEqual(expect.arrayContaining([
      ORDER_FORM_URI,
      ORDERS_TABLE_URI,
      SALES_CHART_URI,
      ...SHARED_SKILL_URIS,
    ]));
    for (const uri of uris) {
      if (uri.startsWith("skill://org/")) {
        expect(uri).toBe(
          `skill://org/${COMPANY_A.orgId}/company-playbook/SKILL.md`,
        );
      }
    }
    expect(uris.join("\n")).not.toContain(COMPANY_B.orgId);

    const widget = await callMcp("resources/read", 3, { uri: ORDERS_TABLE_URI }, aToken);
    const html = widget.message.result?.contents?.[0]?.text ?? "";
    expect(widget.status).toBe(200);
    expect(html).toContain('<div id="root"></div>');
    expect(html).not.toContain(COMPANY_A.orgId);
    expect(html).not.toContain(COMPANY_B.orgId);

    for (const uri of [SALES_CHART_URI, ORDER_FORM_URI]) {
      const app = await callMcp("resources/read", 8, { uri }, aToken);
      const appHtml = app.message.result?.contents?.[0]?.text ?? "";
      expect(app.status).toBe(200);
      expect(appHtml).toContain('<div id="root"></div>');
      expect(appHtml).not.toContain(COMPANY_A.orgId);
      expect(appHtml).not.toContain(COMPANY_B.orgId);
    }

    const templates = await callMcp("resources/templates/list", 4, {}, aToken);
    expect([200, 404]).toContain(templates.status);
    // The skills extension serves every skill file through one URI template.
    // It names no company; which skills sit behind it is decided per caller.
    expect(templates.message.result?.resourceTemplates).toEqual([{
      name: "io.modelcontextprotocol/skills",
      uriTemplate: "skill://{+path}",
    }]);

    const prompts = await callMcp("prompts/list", 5, {}, aToken);
    expect([200, 404]).toContain(prompts.status);
    expect(prompts.message.result?.prompts ?? []).toEqual([]);

    // A guessed note URI is the step 3 surface; this server retired the notes
    // resources, so the read must find nothing rather than resolve a tenant.
    const guessedUri = "note://00000000-0000-0000-0000-000000000000";
    const read = await callMcp("resources/read", 6, { uri: guessedUri }, aToken);
    expect([200, 404]).toContain(read.status);
    expect(read.message.result?.contents ?? []).toEqual([]);
    expect(JSON.stringify(read.message)).not.toContain(COMPANY_B.orgId);

    const guessedPrompt = await callMcp("prompts/get", 7, {
      name: "summarize_notes",
      arguments: {},
    }, aToken);
    expect([200, 404]).toContain(guessedPrompt.status);
    expect(
      guessedPrompt.message.error !== undefined ||
        (guessedPrompt.message.result?.messages ?? []).length === 0,
    ).toBe(true);
    expect(JSON.stringify(guessedPrompt.message)).not.toContain(COMPANY_B.orgId);
  });

  it("lists only the caller's companies and never B's", async () => {
    const { status, message } = await callMcp("tools/call", 7, {
      name: "list_my_companies",
      arguments: {},
    }, aToken);

    expect(status).toBe(200);
    expect(message.result?.isError).toBeFalsy();
    const companies = message.result?.structuredContent?.companies as Array<{ name: string; role: string; current: boolean }>;
    expect(companies).toEqual([{ name: "Tenancy A", role: "admin", current: true }]);
    expect(JSON.stringify(companies)).not.toContain(COMPANY_A.orgId);
    expect(toolText(message)).not.toContain(COMPANY_B.orgId);
  });

  it("rejects B's company and user IDs sent beside a tool call", async () => {
    const { status, message } = await callMcp("tools/call", 8, {
      name: "list_company_members",
      arguments: {
        orgId: COMPANY_B.orgId,
        org_id: COMPANY_B.orgId,
        organizationId: COMPANY_B.orgId,
        userId: COMPANY_B.adminId,
      },
    }, aToken);

    expect(status).toBe(200);
    expect(message.result?.isError).toBe(true);
    expect(toolText(message)).toContain("Input validation error");
  });

  it("keeps settings caching and reads inside the caller's company", async () => {
    const settingsA = {
      currency: "AAA",
      fiscalYearStartMonth: 4,
      salesThreshold: "100.00",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };
    const settingsB = {
      currency: "BBB",
      fiscalYearStartMonth: 9,
      salesThreshold: "900.00",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };
    await writeCachedCompanySettings(env, { orgId: COMPANY_A.orgId }, settingsA);
    await writeCachedCompanySettings(env, { orgId: COMPANY_B.orgId }, settingsB);
    expect(await readCachedCompanySettings(env, { orgId: COMPANY_A.orgId })).toEqual(settingsA);
    expect(await readCachedCompanySettings(env, { orgId: COMPANY_B.orgId })).toEqual(settingsB);

    const asA = await callMcp("tools/call", 9, {
      name: "get_company_settings",
      arguments: {},
    }, aToken);
    expect(asA.message.result?.structuredContent).toEqual({ ...settingsA, cached: true });

    const asB = await callMcp("tools/call", 10, {
      name: "get_company_settings",
      arguments: {},
    }, bToken);
    expect(asB.message.result?.structuredContent).toEqual({ ...settingsB, cached: true });

    // Clearing A's entry must not touch B's key. (The database refill path is
    // covered by the Node half, which has a real PostgreSQL.)
    await clearCompanySettingsCache(env, { orgId: COMPANY_A.orgId });
    expect(await readCachedCompanySettings(env, { orgId: COMPANY_A.orgId })).toBeNull();
    expect(await readCachedCompanySettings(env, { orgId: COMPANY_B.orgId })).toEqual(settingsB);
  });

  it("gives a member a clear 403 on every admin tool", async () => {
    const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "add_policy_document", arguments: {
        documentId: "discounts.md",
        content: "# Discounts\n\n1. A member must not write this rule.",
      } },
      { name: "list_company_members", arguments: {} },
      { name: "update_company_settings", arguments: { currency: "EUR" } },
      { name: "update_company_playbook", arguments: { salesTargets: "secret target" } },
      { name: "invite_member", arguments: { email: "new-person@example.com" } },
      { name: "remove_member", arguments: { email: COMPANY_A.memberEmail } },
    ];

    for (const [index, call] of calls.entries()) {
      const { status, message } = await callMcp("tools/call", 20 + index, call, aMemberToken);
      expect(status).toBe(200);
      expect(message.result?.isError).toBe(true);
      expect(toolText(message)).toContain("Forbidden (403)");
    }
  });

  it("keeps B's admin inside B when listing, inviting and removing", async () => {
    const listed = await callMcp("tools/call", 30, {
      name: "list_company_members",
      arguments: {},
    }, bToken);
    const members = listed.message.result?.structuredContent?.members as Array<Record<string, unknown>>;
    expect(members).toHaveLength(2);
    expect(members.every((member) => !("userId" in member))).toBe(true);
    expect(members.map((member) => member.email).sort()).toEqual([
      COMPANY_B.adminEmail,
      COMPANY_B.memberEmail,
    ].sort());

    // Inviting A's member is now a legitimate "join us too": the invitation is
    // recorded in B only, reveals nothing about A and changes no membership.
    const invited = await callMcp("tools/call", 31, {
      name: "invite_member",
      arguments: { email: COMPANY_A.memberEmail },
    }, bToken);
    expect(invited.message.result?.isError).toBeFalsy();
    const invitations = await env.learn_mcp_step_17_auth
      .prepare(
        'SELECT "organizationId" AS organizationId FROM "invitation" WHERE "email" = ?',
      )
      .bind(COMPANY_A.memberEmail)
      .first<{ organizationId: string }>();
    expect(invitations?.organizationId).toBe(COMPANY_B.orgId);
    // The reply says nothing about whether the invitee already belongs to
    // another company; only the invitation's own company is named.
    expect(toolText(invited)).not.toContain("belongs to a company");
    expect(toolText(invited)).not.toContain(COMPANY_B.adminEmail);

    const removed = await callMcp("tools/call", 32, {
      name: "remove_member",
      arguments: { email: COMPANY_A.memberEmail },
    }, bToken);
    expect(removed.message.result?.isError).toBe(true);
    expect(toolText(removed)).toContain("No member of this company");

    const stillThere = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(COMPANY_A.memberId, COMPANY_A.orgId)
      .first();
    expect(stillThere).not.toBeNull();
  });

  it("refuses a token switched to a company the person does not belong to", async () => {
    const switched = await mintAccessToken({
      sub: COMPANY_A.adminId,
      org_id: COMPANY_B.orgId,
    });

    const list = await callMcp("tools/list", 40, {}, switched);
    expect(list.status).toBe(403);

    const call = await callMcp("tools/call", 41, {
      name: "list_company_members",
      arguments: {},
    }, switched);
    expect(call.status).toBe(403);

    const noCompany = await mintAccessToken({
      sub: COMPANY_A.adminId,
      org_id: undefined,
    });
    expect((await callMcp("tools/list", 42, {}, noCompany)).status).toBe(403);
  });

  it("refuses the removed member's next call and leaves the other company working", async () => {
    const removed = await callMcp("tools/call", 50, {
      name: "remove_member",
      arguments: { email: COMPANY_A.memberEmail },
    }, aToken);
    expect(removed.message.result?.isError).toBeFalsy();
    expect(removed.message.result?.structuredContent?.removed).toEqual({
      email: COMPANY_A.memberEmail,
      role: "member",
    });

    expect((await callMcp("tools/list", 51, {}, aMemberToken)).status).toBe(403);
    expect((await callMcp("tools/call", 52, {
      name: "list_my_companies",
      arguments: {},
    }, aMemberToken)).status).toBe(403);

    // A removal from A must not touch B's member or B's connection.
    expect((await callMcp("tools/list", 53, {}, bToken)).status).toBe(200);
    const bMember = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(COMPANY_B.memberId, COMPANY_B.orgId)
      .first();
    expect(bMember).not.toBeNull();
  });

  it("refuses a token minted for another resource before the tenant check", async () => {
    const wrongAudience = await mintAccessToken({
      sub: COMPANY_A.adminId,
      org_id: COMPANY_A.orgId,
      audience: "https://not-this-server.test/mcp",
    });
    expect((await callMcp("tools/list", 60, {}, wrongAudience)).status).toBe(401);
  });
});
