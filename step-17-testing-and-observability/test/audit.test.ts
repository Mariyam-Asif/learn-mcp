import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolAuditEntry, writeToolAudit } from "../src/audit";
import { createPostgresClient } from "../src/database";
import {
  installSpanTracer,
  withDatabaseSpan,
  withQueueSpan,
  withWorkflowSpan,
  type SpanAttributes,
  type SpanHandle,
} from "../src/telemetry";

describe("tool audit records", () => {
  afterEach(() => vi.restoreAllMocks());

  it("records only user, company, tool, time, duration and a bounded result", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const knownSecret = "test-bearer-secret-do-not-log";
    const personalData = "customer@example.invalid";
    const entry = createToolAuditEntry({
      orgId: "company-opaque-id",
      userId: "user-opaque-id",
      tool: "list_orders",
      result: "success",
      errorType: null,
      durationMs: 42.4,
    }, new Date("2026-12-19T12:00:00.000Z"));
    writeToolAudit(entry);

    expect(entry).toEqual({
      event: "mcp.tool.audit",
      timestamp: "2026-12-19T12:00:00.000Z",
      orgId: "company-opaque-id",
      userId: "user-opaque-id",
      tool: "list_orders",
      result: "success",
      errorType: null,
      durationMs: 42,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(knownSecret);
    expect(JSON.stringify(log.mock.calls)).not.toContain(personalData);
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("arguments");
    expect(log.mock.calls[0]?.[1]).not.toHaveProperty("content");
  });

  it("keeps duration finite and bounded and carries only a fixed error type", () => {
    const base = {
      orgId: "company-opaque-id",
      userId: "user-opaque-id",
      tool: "remove_member",
      result: "error" as const,
      errorType: "tool_error" as const,
    };

    expect(createToolAuditEntry({ ...base, durationMs: -10 }).durationMs).toBe(0);
    expect(createToolAuditEntry({ ...base, durationMs: Number.NaN }).durationMs).toBe(0);
    expect(createToolAuditEntry({ ...base, durationMs: 200_000_000 }).durationMs).toBe(86_400_000);
    expect(createToolAuditEntry({
      ...base,
      result: "rate_limited",
      errorType: "rate_limited",
      durationMs: 1,
    })).toMatchObject({
      result: "rate_limited",
      errorType: "rate_limited",
    });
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

type RecordedSpan = {
  name: string;
  attributes: SpanAttributes;
  statuses: Array<{ code: "unset" | "ok" | "error"; message?: string }>;
  exceptions: Array<{ name: string; code?: string | number }>;
};

describe("privacy-safe custom spans", () => {
  afterEach(() => installSpanTracer(null));

  it("runs operations unchanged when no Worker tracer is installed", async () => {
    installSpanTracer(null);
    await expect(withDatabaseSpan("test", async () => "ok", { ignored: undefined })).resolves.toBe("ok");
  });

  it("sets bounded database, queue and workflow attributes and marks success", async () => {
    const spans: RecordedSpan[] = [];
    installSpanTracer({
      enterSpan<T>(name: string, callback: (span: SpanHandle) => T): T {
        const recorded: RecordedSpan = { name, attributes: {}, statuses: [], exceptions: [] };
        spans.push(recorded);
        return callback({
          setAttribute: (key, value) => recorded.attributes[key] = value,
          setStatus: (status) => recorded.statuses.push(status),
          recordException: (exception) => recorded.exceptions.push(exception),
        });
      },
    });

    await withDatabaseSpan("tenant_transaction", async () => "row", {
      "tenant.tier": "shared",
      "tenant.database": "shared",
      "db.binding": "HYPERDRIVE",
      "ignored": undefined,
    });
    await withQueueSpan("learn-mcp-step-17-events", "send", async () => undefined);
    await withWorkflowSpan("learn-mcp-step-17-sales-report", "create", async () => undefined);

    expect(spans).toEqual([
      {
        name: "database.tenant_transaction",
        attributes: {
          "db.system": "postgresql",
          "db.operation": "tenant_transaction",
          "tenant.tier": "shared",
          "tenant.database": "shared",
          "db.binding": "HYPERDRIVE",
        },
        statuses: [{ code: "ok" }],
        exceptions: [],
      },
      {
        name: "queue.send",
        attributes: {
          "messaging.system": "cloudflare_queues",
          "messaging.destination.name": "learn-mcp-step-17-events",
          "messaging.operation.type": "send",
        },
        statuses: [{ code: "ok" }],
        exceptions: [],
      },
      {
        name: "workflow.create",
        attributes: {
          "cloudflare.workflow.name": "learn-mcp-step-17-sales-report",
          "cloudflare.workflow.operation": "create",
        },
        statuses: [{ code: "ok" }],
        exceptions: [],
      },
    ]);
  });

  it("records only a fixed exception classification and rethrows the original error", async () => {
    const spans: RecordedSpan[] = [];
    installSpanTracer({
      enterSpan<T>(name: string, callback: (span: SpanHandle) => T): T {
        const recorded: RecordedSpan = { name, attributes: {}, statuses: [], exceptions: [] };
        spans.push(recorded);
        return callback({
          setAttribute: (key, value) => recorded.attributes[key] = value,
          setStatus: (status) => recorded.statuses.push(status),
          recordException: (exception) => recorded.exceptions.push(exception),
        });
      },
    });
    const failure = new Error("postgres-password-sentinel at db.example.invalid");

    await expect(withQueueSpan("orders", "send", async () => {
      throw failure;
    })).rejects.toBe(failure);

    expect(spans[0]).toMatchObject({
      name: "queue.send",
      attributes: {
        "messaging.destination.name": "orders",
        "error.type": "operation_failed",
      },
      statuses: [{ code: "error", message: "operation_failed" }],
      exceptions: [{ name: "OperationError" }],
    });
    expect(JSON.stringify(spans)).not.toContain("postgres-password-sentinel");
    expect(JSON.stringify(spans)).not.toContain("db.example.invalid");
  });
});
