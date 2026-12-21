import { describe, expect, it } from "vitest";
import {
  EVENT_DEFINITIONS,
  EVENT_NAMES,
  EVENT_PAYLOAD_SCHEMAS,
  EVENT_SUBSCRIPTION_SCHEMAS,
  ORDER_CREATED_EVENT,
  orderCreatedPayloadSchema,
  orderCreatedSubscriptionSchema,
  SALES_THRESHOLD_REACHED_EVENT,
  salesThresholdReachedPayloadSchema,
  salesThresholdReachedSubscriptionSchema,
} from "../src/events";

describe("event definitions", () => {
  it("defines the two step 16 events with discovery metadata", () => {
    expect(EVENT_NAMES).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    expect(EVENT_DEFINITIONS.map((definition) => definition.name)).toEqual(
      EVENT_NAMES,
    );
    for (const definition of EVENT_DEFINITIONS) {
      expect(definition.description.length).toBeGreaterThan(20);
      expect(definition.payloadSchema).toBe(
        EVENT_PAYLOAD_SCHEMAS[definition.name],
      );
      expect(definition.inputSchema).toBe(
        EVENT_SUBSCRIPTION_SCHEMAS[definition.name],
      );
    }
  });

  it("uses the exact event names from the step contract", () => {
    expect(ORDER_CREATED_EVENT).toBe("order.created");
    expect(SALES_THRESHOLD_REACHED_EVENT).toBe("sales.threshold_reached");
  });
});

describe("subscription arguments", () => {
  it("accepts no arguments, so a caller cannot name a company or user", () => {
    expect(orderCreatedSubscriptionSchema.parse({})).toEqual({});
    expect(salesThresholdReachedSubscriptionSchema.parse({})).toEqual({});
    expect(() =>
      orderCreatedSubscriptionSchema.parse({ orgId: "other-company" }),
    ).toThrow();
    expect(() =>
      salesThresholdReachedSubscriptionSchema.parse({ userId: "someone" }),
    ).toThrow();
  });
});

describe("order.created payload", () => {
  const valid = {
    orderId: "42",
    orderNumber: "SO-2026-0001",
    orderedAt: "2026-12-17",
    total: "125.50",
    currency: "USD",
  };

  it("accepts the small identity, date and summary fields", () => {
    expect(orderCreatedPayloadSchema.parse(valid)).toEqual(valid);
    expect(
      orderCreatedPayloadSchema.parse({
        ...valid,
        customerName: "Ayesha Khan",
      }),
    ).toEqual({ ...valid, customerName: "Ayesha Khan" });
  });

  it("refuses extra personal or order fields", () => {
    expect(() =>
      orderCreatedPayloadSchema.parse({
        ...valid,
        customerEmail: "ayesha@example.com",
      }),
    ).toThrow();
    expect(() =>
      orderCreatedPayloadSchema.parse({
        ...valid,
        lines: [{ productName: "Widget", quantity: 2 }],
      }),
    ).toThrow();
  });

  it("rejects malformed identifiers, dates, amounts and currency", () => {
    expect(() =>
      orderCreatedPayloadSchema.parse({ ...valid, orderId: "order-42" }),
    ).toThrow();
    expect(() =>
      orderCreatedPayloadSchema.parse({ ...valid, orderNumber: "125" }),
    ).toThrow();
    expect(() =>
      orderCreatedPayloadSchema.parse({ ...valid, orderedAt: "17-12-2026" }),
    ).toThrow();
    expect(() =>
      orderCreatedPayloadSchema.parse({ ...valid, total: "125.5" }),
    ).toThrow();
    expect(() =>
      orderCreatedPayloadSchema.parse({ ...valid, currency: "usd" }),
    ).toThrow();
  });
});

describe("sales.threshold_reached payload", () => {
  const valid = {
    month: "2026-12",
    total: "10000.00",
    threshold: "10000.00",
    currency: "USD",
  };

  it("accepts the month, total, threshold and currency", () => {
    expect(salesThresholdReachedPayloadSchema.parse(valid)).toEqual(valid);
  });

  it("refuses extra fields", () => {
    expect(() =>
      salesThresholdReachedPayloadSchema.parse({
        ...valid,
        customerEmail: "ayesha@example.com",
      }),
    ).toThrow();
  });

  it("rejects an invalid month, amount or currency", () => {
    expect(() =>
      salesThresholdReachedPayloadSchema.parse({ ...valid, month: "2026-13" }),
    ).toThrow();
    expect(() =>
      salesThresholdReachedPayloadSchema.parse({ ...valid, threshold: "10000" }),
    ).toThrow();
    expect(() =>
      salesThresholdReachedPayloadSchema.parse({ ...valid, currency: "US" }),
    ).toThrow();
  });
});
