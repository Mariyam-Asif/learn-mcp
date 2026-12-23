import type { Client } from "pg";
import { createOrder, OrderValidationError } from "./order-commands";
import {
  lockImport,
  markImportRunning,
  mayImportOrders,
  readImport,
  recordLineDone,
  recordLineFailed,
  recordedSourceLines,
  refreshImportProgress,
  refuseImport,
  type RecordedLine,
} from "./import-commands";
import { orderImportMessageSchema, type OrderImportMessage } from "./import-queue";
import { readMemberRole } from "./tenant";
import { withQueueSpan } from "./telemetry";
import { withTenantDatabase } from "./tenant-router";
import { publishOutboxEvents } from "./event-delivery";

/**
 * The bulk order import's consumer side: the Worker's `queue()` handler.
 *
 * Each message carries whole orders and the tenant envelope of the person who
 * started the import. The consumer re-reads everything it is about to trust:
 * the import row proves the message belongs to the company, and the auth
 * database proves the person may still import for it. Orders are written
 * through the tenant router, so row-level security applies exactly as it does
 * for a tool call.
 *
 * What is safe to repeat: writing an order is keyed by `(import_id, source_ref)`
 * on the order and by `(import_id, source_line)` on its report row. A message
 * delivered twice, or two invocations overlapping, therefore creates nothing a
 * second time. That is what makes a retry safe.
 *
 * Which failures retry the message:
 * - A thrown error (a Neon connection reset, a statement timeout, or a bug) is
 *   returned as "retry", so Queues delivers the message again and the
 *   idempotency above makes the repeat harmless. After `maxRetries` the message
 *   moves to the dead-letter queue, whose consumer records the rows as failed.
 * - Anything the consumer can explain (bad rows, an unknown customer or product,
 *   a missing or refused import, a member who has left or been demoted) is
 *   recorded once and acknowledged, because a retry would fail the same way.
 */

/** The dead-letter queue declared in `cloudflare.config.ts`. */
export const ORDER_IMPORT_DLQ = "learn-mcp-step-17-order-imports-dlq";

/** The queue the `bulk_import_orders` tool produces to. */
export const ORDER_IMPORT_QUEUE = "learn-mcp-step-17-order-imports";

/** What the dead-letter consumer writes when Queues could not process a batch. */
const DLQ_FAILURE_REASON =
  "Cloudflare Queues could not process this batch after all of its retries, " +
  "so the order was not imported. Fix the cause and import the file again.";

export type ConsumeOutcome = "ack" | "retry";

/** Check current authority immediately before each queued order is written. */
export async function runOrdersWithAuthority<T>(
  items: readonly T[],
  mayActNow: (item: T, index: number) => Promise<boolean>,
  process: (item: T, index: number) => Promise<void>,
): Promise<{ processed: number; refusedAt: number | null }> {
  for (let index = 0; index < items.length; index += 1) {
    if (!(await mayActNow(items[index]!, index))) return { processed: index, refusedAt: index };
    await process(items[index]!, index);
  }
  return { processed: items.length, refusedAt: null };
}

function log(event: string, fields: Record<string, unknown>): void {
  console.log(event, { event, ...fields });
}

/** The lines of one order as rows the report can record. */
function recordableLines(
  order: OrderImportMessage["orders"][number],
): RecordedLine[] {
  return order.lines.map((line) => ({
    sourceLine: line.sourceLine,
    externalRef: order.ref,
    productName: line.productName,
    quantity: line.quantity,
  }));
}

/**
 * Write one order, or record why it could not be written.
 *
 * The attempt runs in a savepoint. PostgreSQL marks a transaction as failed
 * after any error, so without one a single bad order would abort every order
 * after it; rolling back to the savepoint clears the error and keeps the rest
 * of the message's work. An order and its lines succeed or fail together, so a
 * row is never left describing half an order.
 */
async function importOrder(
  client: Client,
  message: OrderImportMessage,
  orderIndex: number,
): Promise<void> {
  const { envelope, importId } = message;
  const order = message.orders[orderIndex]!;
  const lines = recordableLines(order);

  // Whole orders are recorded at once, so any line with a result means the
  // order already ran. This is the normal retry path, before any write.
  const alreadyRecorded = await recordedSourceLines(
    client,
    envelope.orgId,
    importId,
    lines.map((line) => line.sourceLine),
  );
  if (alreadyRecorded.size > 0) {
    log("order_import.order_already_recorded", {
      orgId: envelope.orgId,
      importId,
    });
    return;
  }

  await client.query("SAVEPOINT import_order");
  try {
    const created = await createOrder(client, envelope.orgId, {
      customerEmail: order.customerEmail,
      orderedAt: order.orderedAt,
      status: order.status,
      importId,
      sourceRef: order.ref,
      // Each imported order's outbox event keeps the import's verified actor
      // and request envelope, even though delivery happens later.
      lines: order.lines.map((line) => ({
        productName: line.productName,
        quantity: line.quantity,
      })),
    }, envelope);
    for (const line of lines) {
      await recordLineDone(client, envelope.orgId, importId, line, created.orderNumber);
    }
    await client.query("RELEASE SAVEPOINT import_order");
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT import_order");
    if (!(error instanceof OrderValidationError)) {
      // Not something the file can fix (a connection error, a bug), so give the
      // failure back to Queues and let it retry the message.
      throw error;
    }
    const refusalReason = "The order data did not pass server validation. Check its customer, product, date, status and quantity fields.";
    for (const line of lines) {
      await recordLineFailed(client, envelope.orgId, importId, line, refusalReason);
    }
    await client.query("RELEASE SAVEPOINT import_order");
    log("order_import.order_refused", {
      orgId: envelope.orgId,
      importId,
      reason: "validation_failed",
    });
  }
}

/**
 * Handle one import message inside one tenant transaction, or explain why it
 * must be ignored.
 */
async function handleMessage(env: Env, message: OrderImportMessage): Promise<void> {
  const { envelope, importId } = message;

  await withTenantDatabase(env, { orgId: envelope.orgId }, async (client) => {
    // One message per import at a time, so progress is computed from every
    // earlier message's committed rows.
    await lockImport(client, envelope.orgId, importId);
    const importRecord = await readImport(client, envelope.orgId, importId);

    // A missing row means the message names an import this company cannot see.
    // Retrying would never make it visible, so the message is acknowledged and
    // no order is written.
    if (!importRecord) {
      log("order_import.import_not_found", { orgId: envelope.orgId, importId });
      return;
    }

    // A refused import was already stopped, for example because the tool could
    // not queue every message. Its queued messages are discarded on purpose.
    if (importRecord.status === "refused") {
      log("order_import.import_refused", { orgId: envelope.orgId, importId });
      return;
    }

    // The import names the person who started it. The envelope must name the
    // same person, or a bug (or a forged message) is trying to write under
    // someone else's import.
    if (importRecord.createdBy !== envelope.userId) {
      await refuseImport(
        client,
        envelope.orgId,
        importId,
        "This import message named a different person from the one who started the import.",
      );
      log("order_import.creator_mismatch", { orgId: envelope.orgId, importId });
      return;
    }

    // Re-check membership and role now, not when the import was queued: a
    // person removed or demoted since then must not keep writing orders.
    const role = await readMemberRole(env, envelope.orgId, envelope.userId);
    if (role === null || !mayImportOrders(role)) {
      const reason =
        role === null
          ? "The person who started this import is no longer a member of this company, so no more rows will be imported."
          : `The person who started this import now has the role "${role}", which may not import orders, so no more rows will be imported.`;
      await refuseImport(client, envelope.orgId, importId, reason);
      log("order_import.membership_refused", {
        orgId: envelope.orgId,
        importId,
        role,
      });
      return;
    }

    await markImportRunning(client, envelope.orgId, importId);
    let currentRole: string | null = role;
    const run = await runOrdersWithAuthority(
      message.orders,
      async () => {
        currentRole = await readMemberRole(env, envelope.orgId, envelope.userId);
        return currentRole !== null && mayImportOrders(currentRole);
      },
      async (_order, index) => importOrder(client, message, index),
    );
    if (run.refusedAt !== null) {
      const reason = currentRole === null
        ? "The person who started this import is no longer a member of this company, so no more rows will be imported."
        : `The person who started this import now has the role "${currentRole}", which may not import orders, so no more rows will be imported.`;
      await refuseImport(client, envelope.orgId, importId, reason);
      log("order_import.mid_run_authority_refused", { orgId: envelope.orgId, importId, processedOrders: run.processed, role: currentRole });
      return;
    }
    const status = await refreshImportProgress(client, envelope.orgId, importId);
    log("order_import.message_done", {
      orgId: envelope.orgId,
      importId,
      orderCount: message.orders.length,
      status,
    });
  });
}

/**
 * Process one message body and say whether Queues should acknowledge it.
 *
 * A body that does not match the producer's schema is acknowledged: it can only
 * come from a version mismatch or a bug, and retrying it can never help.
 */
export async function consumeOrderImport(
  env: Env,
  body: unknown,
): Promise<ConsumeOutcome> {
  const parsed = orderImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("order_import.invalid_message", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
    return "ack";
  }

  return withQueueSpan(ORDER_IMPORT_QUEUE, "process", async (span) => {
    try {
      await handleMessage(env, parsed.data);
      await publishOutboxEvents(env, parsed.data.envelope);
      span.setAttribute("messaging.outcome", "ack");
      return "ack";
    } catch (error) {
      // The message is retried: the work is idempotent, so repeating whatever was
      // written before the error is harmless, and the dead-letter queue catches
      // it when the retries run out.
      span.setAttribute("messaging.outcome", "retry");
      console.error("order_import.message_retry", {
        orgId: parsed.data.envelope.orgId,
        importId: parsed.data.importId,
        failure: "operation_failed",
      });
      return "retry";
    }
  });
}

/**
 * Record the rows of a message that ran out of retries, so its import can
 * finish.
 *
 * A dead-letter queue with no consumer keeps messages for four days and then
 * deletes them, leaving the import looking unfinished forever. This consumer
 * writes a failure reason for every line that is not already recorded and
 * re-reads the import's progress. It writes only a report row: no order is
 * created, and a line that succeeded earlier is left alone by the same
 * `(import_id, source_line)` key the main consumer uses.
 */
export async function consumeDeadLetter(
  env: Env,
  body: unknown,
): Promise<ConsumeOutcome> {
  const parsed = orderImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    log("order_import.invalid_dead_letter", {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
    return "ack";
  }

  const { envelope, importId } = parsed.data;
  return withQueueSpan(ORDER_IMPORT_DLQ, "process_dead_letter", async (span) => {
    try {
      await withTenantDatabase(env, { orgId: envelope.orgId }, async (client) => {
        await lockImport(client, envelope.orgId, importId);
        const importRecord = await readImport(client, envelope.orgId, importId);
        // Nothing to report to: the import is gone from this company, or it was
        // already stopped. The message is acknowledged instead of retried.
        if (!importRecord || importRecord.status === "refused") {
          log("order_import.dead_letter_ignored", {
            orgId: envelope.orgId,
            importId,
            status: importRecord?.status ?? "missing",
          });
          return;
        }

        for (const order of parsed.data.orders) {
          for (const line of recordableLines(order)) {
            await recordLineFailed(
              client,
              envelope.orgId,
              importId,
              line,
              DLQ_FAILURE_REASON,
            );
          }
        }

        const status = await refreshImportProgress(client, envelope.orgId, importId);
        log("order_import.dead_letter_recorded", {
          orgId: envelope.orgId,
          importId,
          orderCount: parsed.data.orders.length,
          status,
        });
      });
      span.setAttribute("messaging.outcome", "ack");
      return "ack";
    } catch (error) {
      span.setAttribute("messaging.outcome", "retry");
      console.error("order_import.dead_letter_retry", {
        orgId: envelope.orgId,
        importId,
        failure: "operation_failed",
      });
      return "retry";
    }
  });
}

/**
 * The main queue's batch handler. Messages are handled one at a time so the
 * database sees a steady pace, and each one is acknowledged or retried on its
 * own: one bad message must not hold up the rest of the batch.
 */
export async function handleOrderImportBatch(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  for (const message of batch.messages) {
    const outcome = await consumeOrderImport(env, message.body);
    if (outcome === "ack") message.ack();
    else message.retry();
  }
}

/** The dead-letter queue's batch handler, with the same per-message outcome. */
export async function handleDeadLetterBatch(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  for (const message of batch.messages) {
    const outcome = await consumeDeadLetter(env, message.body);
    if (outcome === "ack") message.ack();
    else message.retry();
  }
}
