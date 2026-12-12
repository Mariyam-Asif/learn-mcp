/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  companyForConsent,
  companyForToken,
  findCompanyMembership,
} from "../src/company-selection";
import {
  authRequest,
  ensureAuthSchema,
  seedMember,
  signUpTestAccount,
  TEST_ISSUER,
  TEST_ORIGIN,
} from "./support";

/**
 * The company picker's rules, tested at the database boundary.
 *
 * A person may belong to several companies. The choice made on the picker page
 * reaches consent as the session's active company and is frozen into the grant
 * as its reference id, which becomes the token's `org_id`. These tests prove
 * the two places that read it fail closed, and that another company's
 * membership is invisible.
 */

const USER = "selection-user";
const OTHER_USER = "selection-other-user";
const COMPANY_A = "selection-company-a";
const COMPANY_B = "selection-company-b";
const COMPANY_C = "selection-company-c";

beforeAll(async () => {
  await ensureAuthSchema();
  await seedMember({ userId: USER, orgId: COMPANY_A, role: "admin" });
  await seedMember({ userId: USER, orgId: COMPANY_B, role: "member" });
  await seedMember({ userId: OTHER_USER, orgId: COMPANY_C, role: "admin" });
});

describe("Step 10 company selection", () => {
  it("finds the caller's own membership in each company, with its role", async () => {
    await expect(findCompanyMembership(env.learn_mcp_step_10_auth, USER, COMPANY_A))
      .resolves.toEqual({ organizationId: COMPANY_A, name: COMPANY_A, role: "admin" });
    await expect(findCompanyMembership(env.learn_mcp_step_10_auth, USER, COMPANY_B))
      .resolves.toEqual({ organizationId: COMPANY_B, name: COMPANY_B, role: "member" });
  });

  it("does not find another person's company or a company that does not exist", async () => {
    await expect(findCompanyMembership(env.learn_mcp_step_10_auth, USER, COMPANY_C))
      .resolves.toBeNull();
    await expect(
      findCompanyMembership(env.learn_mcp_step_10_auth, USER, "no-such-company"),
    ).resolves.toBeNull();
  });

  it("refuses consent for a missing, stale or foreign company", async () => {
    await expect(companyForConsent(env.learn_mcp_step_10_auth, USER, null))
      .rejects.toThrow(/Choose a company/);
    await expect(companyForConsent(env.learn_mcp_step_10_auth, USER, COMPANY_C))
      .rejects.toThrow(/Choose a company/);
    await expect(companyForConsent(env.learn_mcp_step_10_auth, USER, COMPANY_A))
      .resolves.toBe(COMPANY_A);
  });

  it("binds a token to the company chosen for its grant, and refuses a foreign one", async () => {
    await expect(companyForToken(env.learn_mcp_step_10_auth, USER, COMPANY_B))
      .resolves.toBe(COMPANY_B);
    await expect(companyForToken(env.learn_mcp_step_10_auth, USER, COMPANY_C))
      .rejects.toThrow(/no longer available/);
    await expect(companyForToken(env.learn_mcp_step_10_auth, USER, undefined))
      .rejects.toThrow(/no company/);
  });

  it("keeps the other company after removal from one, and refuses the removed one", async () => {
    const removed = "selection-removed-user";
    await seedMember({ userId: removed, orgId: COMPANY_A, role: "member" });
    await seedMember({ userId: removed, orgId: COMPANY_B, role: "member" });
    await env.learn_mcp_step_10_auth
      .prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(removed, COMPANY_A)
      .run();

    await expect(companyForToken(env.learn_mcp_step_10_auth, removed, COMPANY_A))
      .rejects.toThrow(/no longer available/);
    await expect(companyForToken(env.learn_mcp_step_10_auth, removed, COMPANY_B))
      .resolves.toBe(COMPANY_B);
  });

  it("writes the picker's choice to the session and refuses another person's company", async () => {
    const email = `picker-${crypto.randomUUID()}@example.com`;
    const account = await signUpTestAccount({ email });
    expect(account.response.status).toBe(200);

    const userId = (
      await env.learn_mcp_step_10_auth
        .prepare('SELECT "id" FROM "user" WHERE "email" = ?')
        .bind(email)
        .first<{ id: string }>()
    )!.id;
    const personal = (
      await env.learn_mcp_step_10_auth
        .prepare('SELECT "organizationId" AS organizationId FROM "member" WHERE "userId" = ?')
        .bind(userId)
        .first<{ organizationId: string }>()
    )!.organizationId;

    // This is exactly the call the picker page makes after the person chooses.
    const chosen = await authRequest(
      "/organization/set-active",
      { organizationId: personal },
      account.cookie,
    );
    expect(chosen.status).toBe(200);
    const session = (await (
      await exports.default!.fetch(
        new Request(`${TEST_ISSUER}/get-session`, {
          headers: {
            origin: TEST_ORIGIN,
            accept: "application/json",
            cookie: account.cookie,
          },
        }),
      )
    ).json()) as { session?: { activeOrganizationId?: string } };
    expect(session.session?.activeOrganizationId).toBe(personal);
    await expect(
      companyForConsent(env.learn_mcp_step_10_auth, userId, personal),
    ).resolves.toBe(personal);

    // A second membership becomes a second, equally valid choice.
    await seedMember({ userId, orgId: COMPANY_A, role: "member" });
    const second = await authRequest(
      "/organization/set-active",
      { organizationId: COMPANY_A },
      account.cookie,
    );
    expect(second.status).toBe(200);

    // Choosing a company this person does not belong to is refused.
    const foreign = await authRequest(
      "/organization/set-active",
      { organizationId: COMPANY_C },
      account.cookie,
    );
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(foreign.status).toBeLessThan(500);
  });
});
