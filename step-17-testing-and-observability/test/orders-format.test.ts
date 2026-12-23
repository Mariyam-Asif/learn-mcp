import { describe, expect, it } from "vitest";
import {
  asOrderPage,
  formatOrderDate,
  formatTotal,
  statusLabel,
} from "../widgets/orders-table/format";

const row = {
  orderNumber: "SO-1001",
  orderedAt: "2026-12-03",
  status: "paid",
  customerName: "Acme Supply",
  customerEmail: null,
  total: "1234.50",
  lineCount: 3,
};

describe("orders widget: reading a page", () => {
  it("accepts the shape list_orders returns", () => {
    expect(asOrderPage({ orders: [row], nextCursor: "cursor-2" })).toEqual({
      orders: [row],
      nextCursor: "cursor-2",
    });
  });

  it("treats a missing or null cursor as the last page", () => {
    expect(asOrderPage({ orders: [row] })?.nextCursor).toBeNull();
    expect(asOrderPage({ orders: [row], nextCursor: null })?.nextCursor).toBeNull();
  });

  it("refuses a page it could not render whole", () => {
    expect(asOrderPage(null)).toBeNull();
    expect(asOrderPage({})).toBeNull();
    expect(asOrderPage({ orders: "none" })).toBeNull();
    expect(asOrderPage({ orders: [{ ...row, status: "refunded" }] })).toBeNull();
    expect(asOrderPage({ orders: [{ ...row, total: 1234.5 }] })).toBeNull();
    expect(asOrderPage({ orders: [row, {}] })).toBeNull();
  });

  it("labels every status the server can send", () => {
    expect(statusLabel("pending")).toBe("Pending");
    expect(statusLabel("paid")).toBe("Paid");
    expect(statusLabel("shipped")).toBe("Shipped");
    expect(statusLabel("cancelled")).toBe("Cancelled");
  });
});

describe("orders widget: formatting", () => {
  it("gives a total two decimals and grouping", () => {
    const formatted = formatTotal("1234.5");
    expect(formatted).toMatch(/234/);
    expect(formatted.endsWith("50")).toBe(true);
  });

  it("leaves a total it cannot read alone", () => {
    expect(formatTotal("")).toBe("");
    expect(formatTotal("n/a")).toBe("n/a");
  });

  it("keeps the calendar day of a date", () => {
    const formatted = formatOrderDate("2026-12-03");
    expect(formatted).toContain("2026");
    expect(formatted).not.toBe("2026-12-03");
  });

  it("passes through anything that is not a calendar date", () => {
    expect(formatOrderDate("2026-12-03T10:00:00Z")).toBe("2026-12-03T10:00:00Z");
  });
});
