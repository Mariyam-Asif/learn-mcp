import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolAuditEntry, writeToolAudit } from "../src/audit";
import { createPostgresClient } from "../src/database";

describe("tool audit records", () => {
  afterEach(() => vi.restoreAllMocks());

  it("records only user, company, tool, time and a result classification", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const knownSecret = "test-bearer-secret-do-not-log";
    const personalData = "customer@example.invalid";
    const entry = createToolAuditEntry({
      orgId: "company-opaque-id",
      userId: "user-opaque-id",
      tool: "list_orders",
      result: "success",
    }, new Date("2026-12-19T12:00:00.000Z"));
    writeToolAudit(entry);

    expect(entry).toEqual({
      event: "mcp.tool.audit",
      timestamp: "2026-12-19T12:00:00.000Z",
      orgId: "company-opaque-id",
      userId: "user-opaque-id",
      tool: "list_orders",
      result: "success",
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(knownSecret);
    expect(JSON.stringify(log.mock.calls)).not.toContain(personalData);
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("arguments");
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("content");
  });

  it("does not copy a database error message into logs", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secret = "postgres-password-sentinel";
    const client = createPostgresClient(`postgresql://user:${secret}@db.example.invalid/main`);
    client.emit("error", new Error(secret));
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(log.mock.calls)).not.toContain("db.example.invalid");
  });
});
