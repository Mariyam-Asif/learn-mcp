import { z } from "zod";

/**
 * Business events this server publishes with the MCP Events extension
 * (`io.modelcontextprotocol/events`).
 *
 * An event is a small notification that something changed. It carries enough
 * to identify the change and tell the model which tool to call for the full
 * record, never the full record itself. Customer emails, addresses, payment
 * notes and order lines stay behind the tools' usual tenant checks and are
 * never copied into an event payload.
 *
 * The payload schemas below describe each event's `data`. The occurrence's
 * stable `eventId` and `timestamp` sit outside the event-specific data: the ID
 * is generated once when the event is recorded, so a redelivery reuses it and
 * clients can drop duplicates.
 *
 * Subscription arguments never name a company or user. The tenant comes from
 * the verified token on the MCP connection, so these schemas accept only
 * optional event filters (none today) and reject unknown fields.
 */

const moneySchema = z
  .string()
  .regex(/^\d+\.\d{2}$/, "Expected a decimal amount with two decimal places.")
  .describe("A decimal amount in the company's currency, for example 125.00.");

const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "Expected a three-letter currency code such as USD.")
  .describe("The company's three-letter currency code, for example USD.");

const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Expected a calendar month as YYYY-MM.")
  .describe("A calendar month as YYYY-MM.");

/** Stable event name for a newly created order. */
export const ORDER_CREATED_EVENT = "order.created" as const;

/**
 * `order.created` — a new order was saved for this company.
 *
 * Emitted after the order's transaction commits, so a rolled-back order never
 * produces one. An idempotent retry that finds the order already created must
 * not emit a second event.
 *
 * The payload carries only what a manager needs to recognise the order and
 * decide whether to look closer:
 *
 * - `orderId`: the order's internal database ID, as a string, for stable
 *   references across retries.
 * - `orderNumber`: the public order number, such as `SO-2026-0001`, which the
 *   order tools also use.
 * - `orderedAt`: the business date of the order, as `YYYY-MM-DD`.
 * - `total`: the saved order total in the company's currency.
 * - `currency`: the company's currency at the time the event is emitted.
 * - `customerName` (optional): the customer's display name only, so a person
 *   can recognise the order. Never the email, address or payment details.
 *
 * A client that wants line items or customer details calls a sales tool with
 * its normal sign-in, so the event never widens what the reader may see.
 */
export const orderCreatedPayloadSchema = z
  .object({
    orderId: z
      .string()
      .regex(/^\d+$/, "Expected a numeric order ID as a string.")
      .describe("The order's internal database ID as a string."),
    orderNumber: z
      .string()
      .regex(/^SO-\d{4}-\d+$/, "Expected an order number such as SO-2026-0001.")
      .describe("The order's public ID, for example SO-2026-0001."),
    orderedAt: z.iso
      .date()
      .describe("The order's business date, as YYYY-MM-DD."),
    total: moneySchema,
    currency: currencySchema,
    customerName: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe(
        "The customer's display name only; no email, address or payment details.",
      ),
  })
  .strict();

export type OrderCreatedPayload = z.infer<typeof orderCreatedPayloadSchema>;

/** `order.created` accepts no subscription arguments; the tenant is verified. */
export const orderCreatedSubscriptionSchema = z.object({}).strict();

/** Stable event name for monthly sales reaching the company's threshold. */
export const SALES_THRESHOLD_REACHED_EVENT = "sales.threshold_reached" as const;

/**
 * `sales.threshold_reached` — a calendar month's sales reached or crossed the
 * company's configured sales threshold.
 *
 * This is a company-wide event. The payload is the four values a manager
 * reacts to:
 *
 * - `month`: the calendar month as `YYYY-MM`.
 * - `total`: the month's sales total at the moment the threshold is crossed.
 * - `threshold`: the configured threshold that was reached or crossed.
 * - `currency`: the company's currency for both amounts.
 *
 * Crossing rules (the contract for emitters and tests):
 *
 * - A threshold of `0.00` (the default when a company has saved none) disables
 *   alerts; a company must set a positive threshold to receive this event.
 * - A crossing is identified by company, calendar month and the threshold
 *   value. Once that combination has produced an event, later orders in the
 *   same month with the same threshold do not repeat it.
 * - Changing the threshold creates a new crossing key for that month. Raising
 *   it waits for a later order to reach the new value; lowering it to or below
 *   the month's current total emits once for the new value on the next
 *   crossing check. Returning to a threshold already announced for that month
 *   does not emit again.
 *
 * The event is detected inside the transaction that writes an order for the
 * month; it never announces a total from a rolled-back order. A client that
 * wants the orders behind the total calls a sales tool.
 */
export const salesThresholdReachedPayloadSchema = z
  .object({
    month: monthSchema,
    total: moneySchema.describe(
      "The month's sales total when the threshold was reached, in the company's currency.",
    ),
    threshold: moneySchema.describe(
      "The company's configured sales threshold that was reached or crossed.",
    ),
    currency: currencySchema,
  })
  .strict();

export type SalesThresholdReachedPayload = z.infer<
  typeof salesThresholdReachedPayloadSchema
>;

/** `sales.threshold_reached` accepts no subscription arguments today. */
export const salesThresholdReachedSubscriptionSchema = z.object({}).strict();

/** All event names this server defines, in discovery order. */
export const EVENT_NAMES = [
  ORDER_CREATED_EVENT,
  SALES_THRESHOLD_REACHED_EVENT,
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export type EventPayloads = {
  [ORDER_CREATED_EVENT]: OrderCreatedPayload;
  [SALES_THRESHOLD_REACHED_EVENT]: SalesThresholdReachedPayload;
};

/** Payload schema for each event name, for validation and schema publication. */
export const EVENT_PAYLOAD_SCHEMAS = {
  [ORDER_CREATED_EVENT]: orderCreatedPayloadSchema,
  [SALES_THRESHOLD_REACHED_EVENT]: salesThresholdReachedPayloadSchema,
} as const satisfies { [Name in EventName]: z.ZodType<EventPayloads[Name]> };

/** Subscription argument schema for each event name. */
export const EVENT_SUBSCRIPTION_SCHEMAS = {
  [ORDER_CREATED_EVENT]: orderCreatedSubscriptionSchema,
  [SALES_THRESHOLD_REACHED_EVENT]: salesThresholdReachedSubscriptionSchema,
} as const satisfies { [Name in EventName]: z.ZodType<Record<string, never>> };

/**
 * Discovery metadata for each event type: its name, a short description an
 * agent can understand, the schema of its subscription arguments, and the
 * schema of its payload. `events/list` publishes these definitions.
 */
export const EVENT_DEFINITIONS = [
  {
    name: ORDER_CREATED_EVENT,
    description:
      "A new order was created. Carries the order ID and number, date, total, currency and optionally the customer name; call a sales tool for details.",
    inputSchema: orderCreatedSubscriptionSchema,
    payloadSchema: orderCreatedPayloadSchema,
  },
  {
    name: SALES_THRESHOLD_REACHED_EVENT,
    description:
      "The company's sales for a calendar month reached or crossed its configured threshold. Carries the month, total, threshold and currency.",
    inputSchema: salesThresholdReachedSubscriptionSchema,
    payloadSchema: salesThresholdReachedPayloadSchema,
  },
] as const satisfies ReadonlyArray<{
  name: EventName;
  description: string;
  inputSchema: z.ZodType<Record<string, never>>;
  payloadSchema: z.ZodType<EventPayloads[EventName]>;
}>;
