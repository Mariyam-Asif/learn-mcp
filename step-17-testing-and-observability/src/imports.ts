import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ImportValidationError,
  IMPORT_CSV_HEADER,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  packImportBatches,
  parseOrderImport,
  type ParsedImport,
} from "./import-csv";
import {
  messageTooLarge,
  orderImportMessageSchema,
  type OrderImportMessage,
} from "./import-queue";
import { mayImportOrders, recordImport, refuseImport } from "./import-commands";
import { withQueueSpan } from "./telemetry";
import { tenantEnvelope, type TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-router";
import { ORDER_IMPORT_QUEUE } from "./import-consumer";
import type { UserState } from "./user-state";
import { writeLimitError } from "./write-limit";

/**
 * The bulk order import's producer side: one tool that turns CSV text into
 * queued work and answers immediately.
 *
 * The work itself (looking up customers and products, writing orders, reporting
 * failed rows) happens in the Worker's `queue()` handler, so a slow import never
 * holds a tool call open and a failure can be retried without the person sending
 * the file again.
 */

/** The most messages one `sendBatch` call may carry. */
const MAX_MESSAGES_PER_SEND = 100;

const bulkImportInput = z.object({
  csv: z
    .string()
    .min(1)
    .max(MAX_IMPORT_BYTES)
    .describe(
      `The whole CSV as text, header line first. The header must name these columns in this order: ${IMPORT_CSV_HEADER} (case does not matter). ` +
        "Each row is one order line; rows that share external_ref are one order, and its customer_email, " +
        "ordered_at and status must match. ordered_at is YYYY-MM-DD, status is pending or paid, quantity is a whole number. " +
        `At most ${MAX_IMPORT_ROWS} data rows and ${MAX_IMPORT_BYTES} bytes.`,
    ),
  sourceName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("A short label for the file, such as a report period. Never a path, credential or personal note."),
}).strict();

const bulkImportOutput = z.object({
  importId: z.string(),
  status: z.literal("queued"),
  rowCount: z.number().int(),
  orderCount: z.number().int(),
  messageCount: z.number().int(),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

type ImportPlan =
  | { ok: true; parsed: ParsedImport; importId: string; messages: OrderImportMessage[] }
  | { ok: false; error: string };

/**
 * Check the file and shape the messages, or explain why it cannot be imported.
 *
 * Nothing is written or queued here, so a rejected file has no side effects. The
 * messages are parsed with the consumer's own schema before they are sent.
 */
function planImport(csv: string, ctx: TenantContext): ImportPlan {
  try {
    const parsed = parseOrderImport(csv);
    const importId = crypto.randomUUID();
    const messages: OrderImportMessage[] = packImportBatches(parsed.orders).map((batch) => ({
      v: 1,
      envelope: tenantEnvelope(ctx),
      importId,
      orders: batch.orders,
    }));

    for (const message of messages) {
      // A mistake in the shapes above should fail this call, not leave a
      // message in the queue that the consumer cannot read.
      orderImportMessageSchema.parse(message);
      const tooLarge = messageTooLarge(message);
      if (tooLarge) throw new ImportValidationError(tooLarge);
    }

    return { ok: true, parsed, importId, messages };
  } catch (error) {
    if (error instanceof ImportValidationError) return { ok: false, error: error.message };
    throw error;
  }
}

/** Register the bulk import producer for the verified company and person. */
export function registerImportTools(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
  userState: DurableObjectStub<UserState>,
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Use this when a person supplies a CSV export of orders and asks for a bulk import; never invent rows. " +
        `The header must be exactly ${IMPORT_CSV_HEADER}, one row per order line, with rows sharing external_ref forming one order. ` +
        "The tool checks the header, the size limits and every row first: a file with any bad row is refused with the line numbers, and nothing is queued. " +
        "Valid rows are queued in the background, so the call returns an import ID straight away instead of waiting for the orders; " +
        "customers are matched by email (case-insensitively) and products by exact name as the queue is consumed, and rows that match nothing are reported as failures. " +
        "The company and user come from the verified sign-in, so never send a company or user ID. Starting an import counts towards the write limit.",
      inputSchema: bulkImportInput,
      outputSchema: bulkImportOutput,
      annotations: {
        title: "Import orders from CSV",
        // It writes an import row and queues work.
        readOnlyHint: false,
        // It adds orders; it never replaces or deletes anything.
        destructiveHint: false,
        // Two calls with the same file are two imports, on purpose.
        idempotentHint: false,
        // Everything it needs is in the file and the database.
        openWorldHint: false,
      },
    },
    async ({ csv, sourceName }) => {
      if (!mayImportOrders(ctx.role)) {
        return toolError(
          `Forbidden (403): the role "${ctx.role}" may not import orders. Ask a company admin for a role that can create orders.`,
        );
      }

      const limited = await writeLimitError(userState);
      if (limited) return limited;

      const plan = planImport(csv, ctx);
      if (!plan.ok) return toolError(plan.error);
      const { parsed, importId, messages } = plan;

      try {
        await withTenantDatabase(env, ctx, (client) =>
          recordImport(client, ctx.orgId, {
            importId,
            createdBy: ctx.userId,
            sourceName: sourceName ?? null,
            rowCount: parsed.rowCount,
            orderCount: parsed.orders.length,
            messageCount: messages.length,
          }),
        );
      } catch (error) {
        console.error("Could not record an order import.", {
          importId,
          failure: "operation_failed",
        });
        return toolError(
          "The import was not started: its header could not be saved, so nothing was queued. Retry in a moment.",
        );
      }

      // Send outside the database transaction: a queue call is network work, and
      // holding a Neon transaction open while it waits would tie up a connection.
      let sent = 0;
      try {
        for (let index = 0; index < messages.length; index += MAX_MESSAGES_PER_SEND) {
          const chunk = messages.slice(index, index + MAX_MESSAGES_PER_SEND);
          await withQueueSpan(
            ORDER_IMPORT_QUEUE,
            "send_batch",
            () => env.ORDER_IMPORTS.sendBatch(chunk.map((body) => ({ body }))),
            { "messaging.batch.message_count": chunk.length },
          );
          sent += chunk.length;
        }
      } catch (error) {
        console.error("Could not queue an order import.", {
          importId,
          sent,
          messageCount: messages.length,
          failure: "operation_failed",
        });
        // Some batches may already be queued. Marking the import refused makes
        // the consumer discard them, so the person never ends up with half a
        // file imported and no way to tell which half.
        await withTenantDatabase(env, ctx, (client) =>
          refuseImport(
            client,
            ctx.orgId,
            importId,
            "Cloudflare Queues did not accept the import's messages.",
          ),
        ).catch(() => undefined);
        return toolError(
          `The import was not queued: Cloudflare Queues refused a batch (${sent} of ${messages.length} sent). ` +
            "It is marked refused, so any batches already queued will be discarded and no orders from this file will be created. Retry in a moment.",
        );
      }

      const summary =
        `Queued ${parsed.rowCount} order line(s) as ${parsed.orders.length} order(s) in ` +
        `${messages.length} message(s). Import ID: ${importId}. The orders appear as the queue is consumed in the background.`;
      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: {
          importId,
          status: "queued" as const,
          rowCount: parsed.rowCount,
          orderCount: parsed.orders.length,
          messageCount: messages.length,
        },
      };
    },
  );
}
