/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTenantContext } from "../src/tenant";
import {
  TEST_ISSUER,
  TEST_ORG_ID,
  TEST_RESOURCE,
  TEST_USER_ID,
  authRequest,
  mintAccessToken,
  seedMember,
  signUpTestAccount,
} from "./support";

const metadataUrl = "https://learn-mcp-step-17.test/.well-known/oauth-protected-resource/mcp";

beforeAll(async () => {
  await seedMember({
    userId: TEST_USER_ID,
    orgId: TEST_ORG_ID,
    role: "admin",
  });
});

function toolsListRequest(token?: string): Request {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "tools/list",
  };
  if (token) headers.authorization = `Bearer ${token}`;

  return new Request(TEST_RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "learn-mcp-step-17-test",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

async function body<T>(response: Response): Promise<T> {
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes(
    "text/event-stream",
  )
    ? text
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trim()
    : text;
  if (!json) throw new Error("empty response");
  return JSON.parse(json) as T;
}

describe("MCP endpoint authorization", () => {
  it("does not expose unauthenticated OAuth dynamic client registration", async () => {
    const response = await authRequest("/oauth2/register", {
      client_name: "registration-probe",
      redirect_uris: ["https://attacker.example/callback"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "web",
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(await response.text()).not.toContain("client_secret");
  });

  it("answers a missing token with a 401 that points at the discovery document", async () => {
    const response = await exports.default!.fetch(toolsListRequest());

    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(`resource_metadata="${metadataUrl}"`);

    // The advertised document must actually describe this server.
    const discovery = await exports.default!.fetch(
      new Request(metadataUrl, { headers: { accept: "application/json" } }),
    );
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({
      resource: TEST_RESOURCE,
      authorization_servers: [TEST_ISSUER],
    });
  });

  it("rejects a malformed token with invalid_token", async () => {
    const response = await exports.default!.fetch(
      toolsListRequest("not-a-real-token"),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("rejects a token issued for another resource", async () => {
    const token = await mintAccessToken({
      audience: "https://other.example/mcp",
    });
    const response = await exports.default!.fetch(toolsListRequest(token));

    expect(response.status).toBe(401);
  });

  it("rejects a token from another issuer", async () => {
    const token = await mintAccessToken({ issuer: "https://attacker.example" });
    const response = await exports.default!.fetch(toolsListRequest(token));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("rejects an expired token", async () => {
    const token = await mintAccessToken({ expiresAt: Math.floor(Date.now() / 1000) - 60 });
    const response = await exports.default!.fetch(toolsListRequest(token));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("refuses a valid token that carries no company", async () => {
    const token = await mintAccessToken({
      sub: TEST_USER_ID,
      org_id: undefined,
    });
    const response = await exports.default!.fetch(toolsListRequest(token));

    expect(response.status).toBe(403);
    const bodyText = await response.text();
    expect(bodyText).toContain("no longer valid");
  });

  it("refuses a token for a company the user does not belong to", async () => {
    const token = await mintAccessToken({
      sub: TEST_USER_ID,
      org_id: "some-other-company",
    });
    const response = await exports.default!.fetch(toolsListRequest(token));

    expect(response.status).toBe(403);
  });

  it("re-checks membership on every request and stops after a removal", async () => {
    const userId = "test-user-removed";
    const orgId = "test-org-removed";
    await seedMember({ userId, orgId, role: "member" });
    const token = await mintAccessToken({ sub: userId, org_id: orgId });

    const before = await exports.default!.fetch(toolsListRequest(token));
    expect(before.status).toBe(200);

    await env.learn_mcp_step_17_auth
      .prepare('DELETE FROM "member" WHERE "userId" = ?')
      .bind(userId)
      .run();

    const after = await exports.default!.fetch(toolsListRequest(token));
    expect(after.status).toBe(403);
  });

  it("reads the current role from the database, not from the token", async () => {
    const userId = "test-user-role";
    const orgId = "test-org-role";
    await seedMember({ userId, orgId, role: "member" });
    const claims = {
      sub: userId,
      org_id: orgId,
    };

    await expect(
      resolveTenantContext(env, claims, "request-member"),
    ).resolves.toEqual({
      userId,
      orgId,
      role: "member",
      requestId: "request-member",
    });

    await env.learn_mcp_step_17_auth
      .prepare(
        'UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?',
      )
      .bind("admin", userId, orgId)
      .run();

    await expect(
      resolveTenantContext(env, claims, "request-admin"),
    ).resolves.toEqual({
      userId,
      orgId,
      role: "admin",
      requestId: "request-admin",
    });
  });

  it("serves the MCP tools to a signed-in admin", async () => {
    const token = await mintAccessToken({
      sub: TEST_USER_ID,
      org_id: TEST_ORG_ID,
    });
    const response = await exports.default!.fetch(toolsListRequest(token));
    const message = await body<{ result?: { tools?: Array<{ name: string }> } }>(
      response,
    );

    expect(response.status).toBe(200);
    expect(message.result?.tools?.map((tool) => tool.name).sort()).toEqual([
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
      "get_company_playbook",
      "get_company_settings",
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
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);
  });
});

describe("Better Auth company invitations", () => {
  async function invite(cookie: string, organizationId: string, email: string) {
    return authRequest(
      "/organization/invite-member",
      { organizationId, email, role: "member" },
      cookie,
    );
  }

  async function membership(userId: string) {
    return env.learn_mcp_step_17_auth
      .prepare('SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?')
      .bind(userId)
      .first<{ organizationId: string; role: string }>();
  }

  it("creates a personal company with the first user as admin", async () => {
    const email = `first-${crypto.randomUUID()}@example.com`;
    const { response } = await signUpTestAccount({ email });
    expect(response.status).toBe(200);

    const user = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(email)
      .first<{ id: string }>();
    expect(user).toBeTruthy();
    const member = await membership(user!.id);
    expect(member?.role).toBe("admin");
    expect(member?.organizationId).toBeTruthy();
  });

  it("invites a new account as member without creating a second company", async () => {
    const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
    const inviteeEmail = `invitee-${crypto.randomUUID()}@example.com`;
    const admin = await signUpTestAccount({ email: adminEmail });
    expect(admin.response.status).toBe(200);
    const adminUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(adminEmail)
      .first<{ id: string }>();
    const company = await membership(adminUser!.id);
    expect(company?.role).toBe("admin");

    const invitationResponse = await invite(
      admin.cookie,
      company!.organizationId,
      inviteeEmail,
    );
    expect(invitationResponse.status).toBe(200);
    const invitation = (await invitationResponse.json()) as { id: string; role: string };
    expect(invitation.role).toBe("member");

    const invitee = await signUpTestAccount({ email: inviteeEmail });
    expect(invitee.response.status).toBe(200);
    const inviteeUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(inviteeEmail)
      .first<{ id: string }>();
    expect(await membership(inviteeUser!.id)).toBeNull();

    const accepted = await authRequest(
      "/organization/accept-invitation",
      { invitationId: invitation.id },
      invitee.cookie,
    );
    expect(accepted.status).toBe(200);
    expect(await membership(inviteeUser!.id)).toEqual({
      organizationId: company!.organizationId,
      role: "member",
    });
    const memberships = await env.learn_mcp_step_17_auth
      .prepare('SELECT COUNT(*) AS count FROM "member" WHERE "userId" = ?')
      .bind(inviteeUser!.id)
      .first<{ count: number }>();
    expect(memberships?.count).toBe(1);

    // A member cannot create invitations by calling Better Auth directly.
    const memberInvite = await invite(
      invitee.cookie,
      company!.organizationId,
      `another-${crypto.randomUUID()}@example.com`,
    );
    expect(memberInvite.status).toBe(403);
  });

  it("adds a second membership without moving a person out of their first company", async () => {
    const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
    const admin = await signUpTestAccount({ email: adminEmail });
    const existingEmail = `existing-${crypto.randomUUID()}@example.com`;
    const existing = await signUpTestAccount({ email: existingEmail });
    const adminUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(adminEmail)
      .first<{ id: string }>();
    const existingUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(existingEmail)
      .first<{ id: string }>();
    const company = await membership(adminUser!.id);
    const existingCompany = await membership(existingUser!.id);
    expect(existingCompany?.role).toBe("admin");

    const invitationResponse = await invite(admin.cookie, company!.organizationId, existingEmail);
    expect(invitationResponse.status).toBe(200);
    const invitation = (await invitationResponse.json()) as { id: string };
    const accepted = await authRequest(
      "/organization/accept-invitation",
      { invitationId: invitation.id },
      existing.cookie,
    );
    expect(accepted.status).toBe(200);

    // Both memberships exist; the personal company and its role are unchanged.
    const byCompany = (a: { organizationId: string }, b: { organizationId: string }) =>
      a.organizationId < b.organizationId ? -1 : a.organizationId > b.organizationId ? 1 : 0;
    const { results } = await env.learn_mcp_step_17_auth
      .prepare(
        'SELECT "organizationId" AS organizationId, "role" AS role FROM "member" WHERE "userId" = ?',
      )
      .bind(existingUser!.id)
      .all<{ organizationId: string; role: string }>();
    expect([...results].sort(byCompany)).toEqual(
      [
        { organizationId: existingCompany!.organizationId, role: "admin" },
        { organizationId: company!.organizationId, role: "member" },
      ].sort(byCompany),
    );
  });

  it("rejects wrong-email and expired invitations", async () => {
    const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
    const admin = await signUpTestAccount({ email: adminEmail });
    const adminUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(adminEmail)
      .first<{ id: string }>();
    const company = await membership(adminUser!.id);

    const wrongEmail = `expected-${crypto.randomUUID()}@example.com`;
    const wrongInvitationResponse = await invite(admin.cookie, company!.organizationId, wrongEmail);
    const wrongInvitation = (await wrongInvitationResponse.json()) as { id: string };
    const otherEmail = `other-${crypto.randomUUID()}@example.com`;
    const other = await signUpTestAccount({ email: otherEmail });
    const wrongAccept = await authRequest(
      "/organization/accept-invitation",
      { invitationId: wrongInvitation.id },
      other.cookie,
    );
    expect(wrongAccept.status).toBe(403);
    const otherUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(otherEmail)
      .first<{ id: string }>();
    expect(await membership(otherUser!.id)).toMatchObject({ role: "admin" });

    const expiredEmail = `expired-${crypto.randomUUID()}@example.com`;
    const expiredResponse = await invite(admin.cookie, company!.organizationId, expiredEmail);
    const expiredInvitation = (await expiredResponse.json()) as { id: string };
    await env.learn_mcp_step_17_auth
      .prepare('UPDATE "invitation" SET "expiresAt" = ? WHERE "id" = ?')
      .bind(new Date(0).toISOString(), expiredInvitation.id)
      .run();
    const expiredAccount = await signUpTestAccount({ email: expiredEmail });
    const expiredAccept = await authRequest(
      "/organization/accept-invitation",
      { invitationId: expiredInvitation.id },
      expiredAccount.cookie,
    );
    expect(expiredAccept.status).toBe(400);
    const expiredUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(expiredEmail)
      .first<{ id: string }>();
    expect(await membership(expiredUser!.id)).toMatchObject({ role: "admin" });
  });

  it("keeps normal signup for cancelled or wrong-role invitations", async () => {
    const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
    const admin = await signUpTestAccount({ email: adminEmail });
    const adminUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(adminEmail)
      .first<{ id: string }>();
    const company = await membership(adminUser!.id);

    const cancelledEmail = `cancelled-${crypto.randomUUID()}@example.com`;
    const cancelledResponse = await invite(admin.cookie, company!.organizationId, cancelledEmail);
    const cancelled = (await cancelledResponse.json()) as { id: string };
    await env.learn_mcp_step_17_auth
      .prepare('UPDATE "invitation" SET "status" = ? WHERE "id" = ?')
      .bind("canceled", cancelled.id)
      .run();
    const cancelledAccount = await signUpTestAccount({ email: cancelledEmail });
    const cancelledUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(cancelledEmail)
      .first<{ id: string }>();
    expect(await membership(cancelledUser!.id)).toMatchObject({ role: "admin" });
    const canceledAccept = await authRequest(
      "/organization/accept-invitation",
      { invitationId: cancelled.id },
      cancelledAccount.cookie,
    );
    expect(canceledAccept.status).toBe(400);

    const wrongRoleEmail = `wrong-role-${crypto.randomUUID()}@example.com`;
    const wrongRoleResponse = await invite(admin.cookie, company!.organizationId, wrongRoleEmail);
    const wrongRole = (await wrongRoleResponse.json()) as { id: string };
    // Simulate an old or otherwise invalid pending row; the current invite
    // endpoint itself refuses to create this role.
    await env.learn_mcp_step_17_auth
      .prepare('UPDATE "invitation" SET "role" = ? WHERE "id" = ?')
      .bind("admin", wrongRole.id)
      .run();
    const wrongRoleAccount = await signUpTestAccount({ email: wrongRoleEmail });
    const wrongRoleUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(wrongRoleEmail)
      .first<{ id: string }>();
    const personalCompany = await membership(wrongRoleUser!.id);
    expect(personalCompany?.role).toBe("admin");
    expect(personalCompany?.organizationId).not.toBe(company!.organizationId);
    const wrongRoleAccept = await authRequest(
      "/organization/accept-invitation",
      { invitationId: wrongRole.id },
      wrongRoleAccount.cookie,
    );
    expect(wrongRoleAccept.status).toBe(403);
  });

  it("rechecks that the inviter is still an admin when an invite is accepted", async () => {
    const adminEmail = `admin-${crypto.randomUUID()}@example.com`;
    const admin = await signUpTestAccount({ email: adminEmail });
    const adminUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(adminEmail)
      .first<{ id: string }>();
    const company = await membership(adminUser!.id);
    const inviteeEmail = `invitee-${crypto.randomUUID()}@example.com`;
    const invitationResponse = await invite(admin.cookie, company!.organizationId, inviteeEmail);
    const invitation = (await invitationResponse.json()) as { id: string };
    await env.learn_mcp_step_17_auth
      .prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", adminUser!.id, company!.organizationId)
      .run();

    // An invitation from an admin who has since lost that role does not
    // suppress the invitee's normal personal-company creation.
    const invitee = await signUpTestAccount({ email: inviteeEmail });
    const inviteeUser = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(inviteeEmail)
      .first<{ id: string }>();
    expect(await membership(inviteeUser!.id)).toMatchObject({ role: "admin" });
    const accepted = await authRequest(
      "/organization/accept-invitation",
      { invitationId: invitation.id },
      invitee.cookie,
    );
    expect(accepted.status).toBe(403);
  });

  it("rejects an admin-role invitation", async () => {
    const email = `admin-${crypto.randomUUID()}@example.com`;
    const account = await signUpTestAccount({ email });
    const user = await env.learn_mcp_step_17_auth
      .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind(email)
      .first<{ id: string }>();
    const company = await membership(user!.id);
    const response = await authRequest(
      "/organization/invite-member",
      {
        organizationId: company!.organizationId,
        email: `target-${crypto.randomUUID()}@example.com`,
        role: "admin",
      },
      account.cookie,
    );
    expect(response.status).toBe(403);
  });
});
