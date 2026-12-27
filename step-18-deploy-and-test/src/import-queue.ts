import { z } from "zod";
import { CREATABLE_ORDER_STATUSES } from "./order-commands";
import type { TenantEnvelope } from "./tenant";

/**
 * The message one `bulk_import_orders` call puts on the queue.
 *
 * This module is the contract between the tool (the producer) and the Worker's
 * `queue()` handler (the consumer): both validate with the same schemas, so a
 * message that would confuse the consumer is refused before it is queued, and a
 * message that reaches the consumer is checked before any row is written.
 */

/** The queue's hard limit is 128 KB per message; leave room for the envelope. */
export const MAX_MESSAGE_BYTES = 120_000;

/**
 * The tenant envelope: who the work is for, carried with every message.
 *
 * The consumer re-checks this against the database before it writes anything,
 * because it may run long after the request that queued it.
 */
export const tenantEnvelopeSchema = z.object({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
});

export const importLineSchema = z.object({
  productName: z.string().min(1).max(120),
  quantity: z.number().int().min(1).max(100_000),
  sourceLine: z.number().int().min(1),
});

export const importOrderSchema = z.object({
  ref: z.string().min(1).max(120),
  customerEmail: z.email().max(320),
  orderedAt: z.iso.date(),
  status: z.enum(CREATABLE_ORDER_STATUSES),
  lines: z.array(importLineSchema).min(1),
});

export const orderImportMessageSchema = z.object({
  /**
   * The message format version. A later step can add a field and still read
   * messages queued by an older deploy.
   */
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  importId: z.uuid(),
  /** Whole orders only: an order and its lines commit together. */
  orders: z.array(importOrderSchema).min(1),
});

export type OrderImportMessage = {
  v: 1;
  envelope: TenantEnvelope;
  importId: string;
  orders: z.infer<typeof importOrderSchema>[];
};

/**
 * Refuse a message the queue itself would reject.
 *
 * Cloudflare Queues accepts at most 128 KB per message, so one enormous order
 * would fail at `sendBatch` with an error that says nothing about which order it
 * was. Checking first turns that into a message naming the order.
 */
export function messageTooLarge(message: OrderImportMessage): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(message)).length;
  if (bytes <= MAX_MESSAGE_BYTES) return null;
  const refs = message.orders.map((order) => `"${order.ref}"`).join(", ");
  return (
    `Order ${refs} is too large for one queue message (${bytes.toLocaleString("en-US")} bytes; ` +
    `the limit is about ${MAX_MESSAGE_BYTES.toLocaleString("en-US")}). ` +
    "Check that external_ref identifies an order rather than a customer, or split the order across two files."
  );
}
