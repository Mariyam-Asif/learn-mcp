import { describe, expect, it } from "vitest";
import {
  consumeEvent,
  eventEnvelopeFor,
  eventQueueMessageSchema,
} from "../src/event-delivery";

/**
 * The event queue's message contract and its boundary handling. These tests
 * need no PostgreSQL: malformed messages are acknowledged before any tenant
 * transaction is opened, exactly as a poison queue message must be.
 */
describe("event queue messages", () => {
  const valid = {
    v: 1,
    envelope: {
      orgId: "org-1",
      userId: "user-1",
      requestId: "request-1",
    },
    eventId: "00000000-0000-4000-8000-000000000001",
  };

  it("accepts the versioned envelope and event id", () => {
    expect(eventQueueMessageSchema.parse(valid)).toEqual(valid);
  });

  it("rejects messages without a tenant envelope or with a non-uuid event id", () => {
    for (const bad of [
      { ...valid, v: 2 },
      { ...valid, envelope: undefined },
      { ...valid, envelope: { ...valid.envelope, orgId: "" } },
      { ...valid, envelope: { ...valid.envelope, userId: "u".repeat(201) } },
      { ...valid, eventId: "not-a-uuid" },
      { ...valid, extra: "field" },
    ]) {
      expect(() => eventQueueMessageSchema.parse(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("acknowledges malformed messages without touching a binding", async () => {
    // `{}` has no database, queue or auth binding, so reaching any of them
    // would throw. An acknowledged poison message must return before that.
    const emptyEnv = {} as Env;
    for (const bad of [
      null,
      undefined,
      "message",
      42,
      {},
      { v: 1 },
      { ...valid, eventId: "not-a-uuid" },
      { ...valid, extra: true },
    ]) {
      await expect(consumeEvent(emptyEnv, bad)).resolves.toBe("ack");
    }
  });

  it("carries exactly the verified company, user and request id into the message", () => {
    expect(
      eventEnvelopeFor({
        orgId: "org-1",
        userId: "user-1",
        role: "admin",
        requestId: "request-1",
      }),
    ).toEqual({
      orgId: "org-1",
      userId: "user-1",
      requestId: "request-1",
    });
  });
});
