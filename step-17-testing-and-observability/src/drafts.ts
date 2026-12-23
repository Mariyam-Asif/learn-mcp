import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createOrder,
  CREATABLE_ORDER_STATUSES,
  OrderValidationError,
} from "./order-commands";
import type { TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-router";
import {
  MAX_DRAFT_LINES,
  MAX_LINE_QUANTITY,
  type Draft,
} from "./draft-state";
import type { UserState } from "./user-state";
import { writeLimitError } from "./write-limit";
import { eventEnvelopeFor, publishOutboxEvents } from "./event-delivery";

/**
 * Draft-order tools: one order built over several messages.
 *
 * The draft lives in the user's Durable Object, not in Neon, so it survives
 * between calls but never becomes a business record until submit_draft writes
 * it through create_order. Every tool acts for the verified company and person;
 * none accepts a company or user ID.
 */

const draftLineSchema = z.object({
  productName: z.string(),
  quantity: z.number().int(),
});

/** The draft as a tool returns it; the stored epoch becomes an ISO string. */
const draftResultSchema = z.object({
  draftId: z.string(),
  customerEmail: z.string().nullable(),
  orderedAt: z.string().nullable(),
  status: z.enum(CREATABLE_ORDER_STATUSES),
  lines: z.array(draftLineSchema),
  updatedAt: z.iso.datetime(),
});

const lastSubmissionSchema = z.object({
  draftId: z.string(),
  orderNumber: z.string(),
  submittedAt: z.iso.datetime(),
});

const addToDraftInput = z.object({
  customerEmail: z.email().max(320)
    .transform((value) => value.trim().toLowerCase())
    .optional()
    .describe("Email of an existing customer in this company. Sets or replaces the draft's customer."),
  orderedAt: z.iso.date().optional()
    .describe("Order date as YYYY-MM-DD. Defaults to today when the draft is submitted."),
  status: z.enum(CREATABLE_ORDER_STATUSES).optional()
    .describe("New orders start as pending or paid; pending is the default."),
  lines: z.array(z.object({
    productName: z.string().trim().min(1).max(120)
      .describe("Exact product name from this company's catalog."),
    quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY)
      .describe("Whole units to add. The same product again adds to its line."),
  }).strict()).min(1).max(MAX_DRAFT_LINES).optional()
    .describe("Lines to add to the draft."),
}).refine(
  (value) =>
    value.customerEmail !== undefined ||
    value.orderedAt !== undefined ||
    value.status !== undefined ||
    value.lines !== undefined,
  { message: "Send at least one of customerEmail, orderedAt, status or lines." },
).strict();

const createdOrderSchema = z.object({
  orderNumber: z.string(),
  orderedAt: z.string(),
  status: z.enum(CREATABLE_ORDER_STATUSES),
  customerName: z.string(),
  customerEmail: z.string(),
  lines: z.array(z.object({
    lineNumber: z.number().int(),
    productName: z.string(),
    quantity: z.number().int(),
    unitPriceAtSale: z.string(),
    lineTotal: z.string(),
  })),
  lineCount: z.number().int(),
  total: z.string(),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function toResult(draft: Draft) {
  return {
    draftId: draft.draftId,
    customerEmail: draft.customerEmail,
    orderedAt: draft.orderedAt,
    status: draft.status,
    lines: draft.lines,
    updatedAt: new Date(draft.updatedAt).toISOString(),
  };
}

/** Describe a draft in plain words, so a text-only client shows the same thing. */
function describeDraft(draft: Draft): string {
  const customer = draft.customerEmail
    ? `customer ${draft.customerEmail}`
    : "customer not set yet";
  const date = draft.orderedAt ?? "today when submitted";
  const lines = draft.lines.length === 0
    ? "It has no lines yet."
    : draft.lines
      .map((line, index) => `${index + 1}. ${line.quantity} × ${line.productName}`)
      .join("\n");
  return (
    `Draft ${draft.draftId} (${customer}; date ${date}; status ${draft.status}).\n` +
    `${lines}\n` +
    "Use add_to_draft to change it, view_draft to review it, submit_draft to save it as an order, " +
    "or clear_draft to throw it away."
  );
}

/** Register the four draft-order tools for the verified tenant and user. */
export function registerDraftTools(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
  userState: DurableObjectStub<UserState>,
): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Use this to build one order over several messages in the chat-managed draft order, not the interactive order form. " +
        "Adds lines to the signed-in user's draft order, or sets its customer, date or status. The draft is kept privately for this user and company between " +
        "calls; nothing is written to the sales database until submit_draft. Adding the same product again " +
        "increases its quantity. Give exact product names and whole quantities only; prices come from the " +
        "catalog at submit. For a new order in the interactive OrderForm, use open_order_form instead. Never send a company or user ID.",
      inputSchema: addToDraftInput,
      outputSchema: draftResultSchema,
      annotations: {
        title: "Add to draft order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const limited = await writeLimitError(userState);
      if (limited) return limited;
      try {
        const result = await userState.addToDraft({
          customerEmail: input.customerEmail,
          orderedAt: input.orderedAt,
          status: input.status,
          lines: input.lines,
        });
        if (!result.ok) return toolError(result.message);
        return {
          content: [{ type: "text", text: describeDraft(result.draft) }],
          structuredContent: toResult(result.draft),
        };
      } catch (error) {
        console.error("Could not update the draft order.", {
          failure: "operation_failed",
        });
        return toolError("Could not update the draft order right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Use this when the user asks what is in their draft order, or before submitting it. Returns the " +
        "signed-in user's draft for this company, or says there is none, plus the last order a draft was " +
        "submitted as. Read-only; it never changes the draft. Never send a company or user ID.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        draft: draftResultSchema.nullable(),
        lastSubmission: lastSubmissionSchema.nullable(),
      }),
      annotations: {
        title: "View draft order",
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const { draft, lastSubmission } = await userState.readDraft();
        const last = lastSubmission
          ? {
            draftId: lastSubmission.draftId,
            orderNumber: lastSubmission.order.orderNumber,
            submittedAt: new Date(lastSubmission.submittedAt).toISOString(),
          }
          : null;
        const text = draft
          ? describeDraft(draft)
          : "There is no draft order for this user in this company. Add lines with add_to_draft first." +
            (last
              ? ` The last draft was submitted as order ${last.orderNumber} at ${last.submittedAt}.`
              : "");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            draft: draft ? toResult(draft) : null,
            lastSubmission: last,
          },
        };
      } catch (error) {
        console.error("Could not read the draft order.", {
          failure: "operation_failed",
        });
        return toolError("Could not read the draft order right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Use this only when the user asks to discard the draft order. Removes the signed-in user's draft for " +
        "this company; orders already submitted are not affected. This cannot be undone, so confirm the " +
        "user really wants to throw the draft away first. Never send a company or user ID.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: {
        title: "Clear draft order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await writeLimitError(userState);
      if (limited) return limited;
      try {
        const { cleared } = await userState.clearDraft();
        return {
          content: [{
            type: "text",
            text: cleared
              ? "Draft cleared. Orders already submitted are unchanged."
              : "There was no draft to clear for this user in this company.",
          }],
          structuredContent: { cleared },
        };
      } catch (error) {
        console.error("Could not clear the draft order.", {
          failure: "operation_failed",
        });
        return toolError("Could not clear the draft order right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Use this when the user is ready to save their draft as a real order. The draft must have a customer " +
        "email and at least one line. The order is created in the sales database through the same logic as " +
        "create_order, prices copied from the catalog in one transaction, and the draft is cleared only " +
        "after the order is saved. Submitting the same draft again returns the order it already created " +
        "instead of making a second one. If the user adds lines while the order is saving, those newer lines " +
        "stay in the draft for a later order instead of being lost. Never send a company, user ID, SQL or a price.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        order: createdOrderSchema,
        reused: z.boolean(),
        // True when the draft changed while the order was saving and is kept.
        draftChanged: z.boolean(),
      }),
      annotations: {
        title: "Submit draft order",
        readOnlyHint: false,
        destructiveHint: false,
        // A retried submit returns the same order, so the call is idempotent.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await writeLimitError(userState);
      if (limited) return limited;

      try {
        const { draft, lastSubmission } = await userState.readDraft();

        if (!draft) {
          // The response from a successful submit may have been lost; the order
          // is already saved, so return it instead of failing or duplicating.
          if (lastSubmission) {
            return {
              content: [{
                type: "text",
                text:
                  `There is no draft to submit. The last draft (${lastSubmission.draftId}) was already ` +
                  `submitted as order ${lastSubmission.order.orderNumber} at ` +
                  `${new Date(lastSubmission.submittedAt).toISOString()}. Nothing new was created.`,
              }],
              structuredContent: { order: lastSubmission.order, reused: true, draftChanged: false },
            };
          }
          return toolError(
            "There is no draft order to submit. Add at least one line with add_to_draft first.",
          );
        }

        const customerEmail = draft.customerEmail;
        if (!customerEmail) {
          return toolError(
            "The draft has no customer yet. Add the customer's exact email with add_to_draft (customerEmail), then submit again.",
          );
        }
        if (draft.lines.length === 0) {
          return toolError(
            "The draft has no lines yet. Add at least one product with add_to_draft before submitting.",
          );
        }

        const created = await withTenantDatabase(env, ctx, (tenantClient) =>
          createOrder(tenantClient, ctx.orgId, {
            customerEmail,
            orderedAt: draft.orderedAt ?? new Date().toISOString().slice(0, 10),
            status: draft.status,
            lines: draft.lines,
            // The draft's id makes the insert idempotent: a retry after a lost
            // response finds the order this draft already created.
            draftId: draft.draftId,
          }, eventEnvelopeFor(ctx)),
        );
        const { outboxEventIds, ...order } = created;
        await publishOutboxEvents(env, eventEnvelopeFor(ctx), outboxEventIds);

        // The order is committed; only now may the draft be cleared.
        const { cleared } = await userState.completeSubmit({
          draftId: draft.draftId,
          order,
          submittedUpdatedAt: draft.updatedAt,
        });

        return {
          content: [{
            type: "text",
            text: cleared
              ? `Submitted draft ${draft.draftId} as order ${order.orderNumber} for ${order.customerName} ` +
                `with ${order.lineCount} line(s), total ${order.total}. The draft has been cleared.`
              : `Submitted draft ${draft.draftId} as order ${order.orderNumber} for ${order.customerName} ` +
                `with ${order.lineCount} line(s), total ${order.total}. The draft changed while the order ` +
                "was saving, so it is still here with the newer lines: review it with view_draft, then " +
                "submit or clear it.",
          }],
          structuredContent: { order, reused: false, draftChanged: !cleared },
        };
      } catch (error) {
        if (error instanceof OrderValidationError) return toolError(error.message);
        console.error("Could not submit the draft order.", {
          failure: "operation_failed",
        });
        return toolError("Could not submit the draft order right now. Retry shortly.");
      }
    },
  );
}
