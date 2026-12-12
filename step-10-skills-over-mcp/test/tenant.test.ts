/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  resolveTenantContext,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../src/tenant";
import { seedMember } from "./support";

const ctx: TenantContext = {
  orgId: "org_123",
  userId: "user_9",
  role: "admin",
  requestId: "request-1",
};

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_123:settings");
    expect(tenantKey(ctx, "settings", "currency")).toBe(
      "org:org_123:settings:currency",
    );
    expect(tenantKey(ctx)).toBe("org:org_123");
  });

  it("keeps two companies' keys distinct even for the same suffix", () => {
    const other = { orgId: "org_456" };
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey(other, "settings"));
  });

  it("refuses a part that could forge the key's shape", () => {
    expect(() => tenantKey(ctx, "")).toThrow(/must not be empty/);
    expect(() => tenantKey(ctx, "settings:other")).toThrow(
      /must not contain ":"/,
    );
    expect(() => tenantKey({ orgId: "org:123" }, "settings")).toThrow(
      /must not contain ":"/,
    );
  });
});

describe("tenantObjectName", () => {
  it("names a Durable Object from the company and user", () => {
    expect(tenantObjectName(ctx)).toBe("org:org_123:user:user_9");
  });

  it("gives two people in one company different objects", () => {
    expect(tenantObjectName(ctx)).not.toBe(
      tenantObjectName({ ...ctx, userId: "user_10" }),
    );
  });
});

describe("tenantEnvelope", () => {
  it("carries the company, user and request id, and nothing from input", () => {
    expect(tenantEnvelope(ctx)).toEqual({
      orgId: "org_123",
      userId: "user_9",
      requestId: "request-1",
    });
  });
});

describe("resolveTenantContext", () => {
  it("refuses claims without a user or a company", async () => {
    await expect(
      resolveTenantContext(env, { org_id: "org_123" }, "request-1"),
    ).resolves.toBeNull();
    await expect(
      resolveTenantContext(env, { sub: "user_9" }, "request-1"),
    ).resolves.toBeNull();
  });

  it("refuses a company the user does not belong to", async () => {
    const userId = "test-user-tenant-outsider";
    const orgId = "test-org-tenant-outsider";
    await seedMember({ userId, orgId, role: "member" });

    await expect(
      resolveTenantContext(
        env,
        { sub: userId, org_id: "test-org-tenant-wrong" },
        "request-1",
      ),
    ).resolves.toBeNull();
  });

  it("returns the membership role, the shared tier and the request id", async () => {
    const userId = "test-user-tenant-member";
    const orgId = "test-org-tenant-member";
    await seedMember({ userId, orgId, role: "member" });

    await expect(
      resolveTenantContext(env, { sub: userId, org_id: orgId }, "request-2"),
    ).resolves.toEqual({
      orgId,
      userId,
      role: "member",
      requestId: "request-2",
    });
  });

  it("re-reads the role on every call, so a demotion takes effect", async () => {
    const userId = "test-user-tenant-demoted";
    const orgId = "test-org-tenant-demoted";
    await seedMember({ userId, orgId, role: "admin" });
    const claims = { sub: userId, org_id: orgId };

    await expect(resolveTenantContext(env, claims, "request-1")).resolves
      .toMatchObject({ role: "admin" });

    await env.learn_mcp_step_10_auth
      .prepare(
        'UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?',
      )
      .bind("member", userId, orgId)
      .run();

    await expect(resolveTenantContext(env, claims, "request-2")).resolves
      .toMatchObject({ role: "member" });
  });
});
