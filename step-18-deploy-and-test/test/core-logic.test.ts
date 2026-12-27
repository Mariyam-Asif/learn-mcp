import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMPANY_SETTINGS,
  companySettingsSchema,
} from "../src/company-settings";
import { isValidLine, MAX_LINE_QUANTITY } from "../src/draft-state";
import {
  messageTooLarge,
  orderImportMessageSchema,
} from "../src/import-queue";
import {
  FINISHED_REPORT_STATUSES,
  isFinishedReportStatus,
  REPORT_STATUSES,
  salesReportParamsSchema,
} from "../src/report-commands";
import {
  TOOL_CALL_LIMIT_PER_MINUTE,
  toolCallLimitError,
  WRITE_LIMIT_PER_MINUTE,
  writeLimitError,
} from "../src/write-limit";

/**
 * Core logic unit tests: pure helpers that tools, Workflows and queue
 * consumers share. None of these tests starts a Worker, a database or a queue.
 */

describe("report status predicates and Workflow parameters", () => {
  it("treats only published, refused, expired, failed and cancelled as finished", () => {
    const finished = REPORT_STATUSES.filter((status) => isFinishedReportStatus(status));
    expect(finished).toEqual([...FINISHED_REPORT_STATUSES]);
    expect(finished).toEqual(["published", "refused", "expired", "failed", "cancelled"]);
    for (const status of ["queued", "running", "awaiting_approval"] as const) {
      expect(isFinishedReportStatus(status), status).toBe(false);
    }
  });

  it("accepts only the envelope plus a calendar year for a Workflow run", () => {
    const valid = {
      orgId: "org-1",
      userId: "user-1",
      requestId: "request-1",
      year: 2025,
    };
    expect(salesReportParamsSchema.parse(valid)).toEqual(valid);
    expect(() => salesReportParamsSchema.parse({ ...valid, year: 1999 })).toThrow();
    expect(() => salesReportParamsSchema.parse({ ...valid, year: 2101 })).toThrow();
    expect(() => salesReportParamsSchema.parse({ ...valid, year: 2025.5 })).toThrow();
    expect(() => salesReportParamsSchema.parse({ ...valid, orgId: "" })).toThrow();
    expect(() => salesReportParamsSchema.parse({ ...valid, userId: "u".repeat(201) })).toThrow();
    expect(() =>
      salesReportParamsSchema.parse({ ...valid, orgId: undefined, extra: "field" }),
    ).toThrow();
  });
});

describe("write-limit responses", () => {
  it("lets an allowed call proceed without an error payload", async () => {
    await expect(
      writeLimitError({
        checkWrite: async () => ({ allowed: true, remaining: 3, retryAfterSeconds: 0 }),
      }),
    ).resolves.toBeNull();
    await expect(
      toolCallLimitError({
        checkToolCall: async () => ({ allowed: true, remaining: 3, retryAfterSeconds: 0 }),
      }),
    ).resolves.toBeNull();
  });

  it("returns a recoverable 429 that names the limit and wait time", async () => {
    const write = await writeLimitError({
      checkWrite: async () => ({ allowed: false, remaining: 0, retryAfterSeconds: 17 }),
    });
    expect(write?.isError).toBe(true);
    const writeText = write?.content[0]?.text ?? "";
    expect(writeText).toContain("Rate limited (429)");
    expect(writeText).toContain(`${WRITE_LIMIT_PER_MINUTE} write calls per minute`);
    expect(writeText).toContain("Wait 17 second(s)");
    expect(writeText).toContain("Read-only tools still work");

    const calls = await toolCallLimitError({
      checkToolCall: async () => ({ allowed: false, remaining: 0, retryAfterSeconds: 4 }),
    });
    expect(calls?.isError).toBe(true);
    const callsText = calls?.content[0]?.text ?? "";
    expect(callsText).toContain("Rate limited (429)");
    expect(callsText).toContain(`${TOOL_CALL_LIMIT_PER_MINUTE} tool calls per minute`);
    expect(callsText).toContain("Wait 4 second(s)");
  });
});

describe("draft line validation", () => {
  it("accepts a named product with a whole quantity from 1 to the maximum", () => {
    expect(isValidLine({ productName: "Widget", quantity: 1 })).toBe(true);
    expect(isValidLine({ productName: "  Widget  ", quantity: MAX_LINE_QUANTITY })).toBe(true);
  });

  it("refuses blank names and quantities outside the allowed whole range", () => {
    for (const line of [
      { productName: "", quantity: 1 },
      { productName: "   ", quantity: 1 },
      { productName: "Widget", quantity: 0 },
      { productName: "Widget", quantity: -1 },
      { productName: "Widget", quantity: 1.5 },
      { productName: "Widget", quantity: MAX_LINE_QUANTITY + 1 },
      { productName: "Widget", quantity: Number.NaN },
      { productName: "Widget", quantity: Number.POSITIVE_INFINITY },
    ]) {
      expect(isValidLine(line), JSON.stringify(line)).toBe(false);
    }
  });
});

describe("queue message contracts", () => {
  it("accepts a valid order-import message with its tenant envelope", () => {
    const message = {
      v: 1,
      envelope: { orgId: "org-1", userId: "user-1", requestId: "request-1" },
      importId: "00000000-0000-4000-8000-000000000001",
      orders: [{
        ref: "CSV-1",
        customerEmail: "buyer@example.com",
        orderedAt: "2026-03-01",
        status: "pending",
        lines: [{ productName: "Widget", quantity: 2, sourceLine: 2 }],
      }],
    };
    expect(orderImportMessageSchema.parse(message)).toEqual(message);
  });

  it("rejects a message that omits the tenant envelope or carries a bad order", () => {
    const base = {
      v: 1,
      envelope: { orgId: "org-1", userId: "user-1", requestId: "request-1" },
      importId: "00000000-0000-4000-8000-000000000001",
      orders: [{
        ref: "CSV-1",
        customerEmail: "buyer@example.com",
        orderedAt: "2026-03-01",
        status: "pending",
        lines: [{ productName: "Widget", quantity: 2, sourceLine: 2 }],
      }],
    };
    expect(() => orderImportMessageSchema.parse({ ...base, envelope: undefined })).toThrow();
    expect(() => orderImportMessageSchema.parse({ ...base, v: 2 })).toThrow();
    expect(() => orderImportMessageSchema.parse({ ...base, orders: [] })).toThrow();
    expect(() =>
      orderImportMessageSchema.parse({
        ...base,
        orders: [{ ...base.orders[0], status: "shipped" }],
      }),
    ).toThrow();
    expect(() =>
      orderImportMessageSchema.parse({
        ...base,
        orders: [{ ...base.orders[0], lines: [{ productName: "Widget", quantity: 0, sourceLine: 2 }] }],
      }),
    ).toThrow();
  });

  it("accepts a message at or below the queue size target and refuses one above it", () => {
    const envelope = { orgId: "org-1", userId: "user-1", requestId: "request-1" };
    const message = {
      v: 1 as const,
      envelope,
      importId: "00000000-0000-4000-8000-000000000001",
      orders: [{
        ref: "CSV-1",
        customerEmail: "buyer@example.com",
        orderedAt: "2026-03-01",
        status: "pending" as const,
        lines: [{ productName: "Widget", quantity: 2, sourceLine: 2 }],
      }],
    };
    expect(messageTooLarge(message)).toBeNull();

    // The function measures the JSON bytes before the queue rejects them and
    // names the order refs so the model can fix the CSV.
    const oversized = {
      ...message,
      orders: Array.from({ length: 400 }, (_, index) => ({
        ...message.orders[0]!,
        ref: `CSV-ORDER-${index}-${"x".repeat(120)}`,
        lines: [{ productName: "P".repeat(120), quantity: 1, sourceLine: index + 2 }],
      })),
    };
    const error = messageTooLarge(oversized);
    expect(error).toContain("CSV-ORDER-0-");
    expect(error).toContain("too large for one queue message");
  });
});

describe("cached company settings shape", () => {
  it("accepts the documented defaults and a stored settings object", () => {
    expect(companySettingsSchema.parse(DEFAULT_COMPANY_SETTINGS)).toEqual(DEFAULT_COMPANY_SETTINGS);
    expect(
      companySettingsSchema.parse({
        currency: "EUR",
        fiscalYearStartMonth: 12,
        salesThreshold: "1250.00",
        updatedAt: "2026-12-21T00:00:00.000Z",
      }),
    ).toBeTruthy();
  });

  it("rejects a cached value that would misstate a company's settings", () => {
    for (const bad of [
      { ...DEFAULT_COMPANY_SETTINGS, currency: "usd" },
      { ...DEFAULT_COMPANY_SETTINGS, fiscalYearStartMonth: 13 },
      { ...DEFAULT_COMPANY_SETTINGS, salesThreshold: 100 },
      { ...DEFAULT_COMPANY_SETTINGS, salesThreshold: undefined },
    ]) {
      expect(() => companySettingsSchema.parse(bad)).toThrow();
    }
  });
});
