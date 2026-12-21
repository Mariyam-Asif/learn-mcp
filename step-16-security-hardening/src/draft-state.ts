/**
 * The shape of a draft order and the limits it obeys.
 *
 * The Durable Object stores a draft; the draft tools expose it. Both import this
 * one file, so the schema and the stored value cannot drift apart, and neither
 * module has to import `cloudflare:workers` to share it.
 */

import type { CreatableOrderStatus, CreatedOrder } from "./order-commands";

/** A draft untouched for this long is removed by the object's own alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The same maximum one order accepts, checked before the draft grows larger. */
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 100_000;

/** One line of the draft. Prices are deliberately absent: they come from the catalog at submit. */
export type DraftLine = { productName: string; quantity: number };

/** The draft order as it is stored in the user's object. */
export type Draft = {
  /** Stable id for this draft, stored on the order so a retried submit is safe. */
  draftId: string;
  customerEmail: string | null;
  orderedAt: string | null;
  status: CreatableOrderStatus;
  lines: DraftLine[];
  /** Epoch milliseconds of the last change, used by the alarm. */
  updatedAt: number;
};

/** One call's changes to the draft; every field is optional. */
export type AddToDraftInput = {
  customerEmail?: string;
  orderedAt?: string;
  status?: CreatableOrderStatus;
  lines?: DraftLine[];
};

/** A draft change the model can fix by changing its arguments and retrying. */
export type AddToDraftResult =
  | { ok: true; draft: Draft }
  | { ok: false; message: string };

/** The order a draft was already submitted as, kept so a retry can return it. */
export type SubmissionRecord = {
  draftId: string;
  order: Omit<CreatedOrder, "outboxEventIds">;
  submittedAt: number;
};

/** Everything a draft tool needs in one round trip to the object. */
export type DraftSnapshot = {
  draft: Draft | null;
  lastSubmission: SubmissionRecord | null;
};

/**
 * Reject bad input here too, so a caller that skips the tool schema cannot
 * corrupt a draft. The tool schema narrows the type, not the value.
 */
export function isValidLine(line: DraftLine): boolean {
  return (
    typeof line.productName === "string" &&
    line.productName.trim().length > 0 &&
    Number.isInteger(line.quantity) &&
    line.quantity >= 1 &&
    line.quantity <= MAX_LINE_QUANTITY
  );
}
