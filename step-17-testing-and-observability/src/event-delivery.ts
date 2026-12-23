import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext, TenantEnvelope } from "./tenant";
import { tenantEnvelope, tenantEnvelopeSchema } from "./tenant";
import { EVENT_NAMES, EVENT_PAYLOAD_SCHEMAS, type EventName } from "./events";
import { withDatabaseSpan, withQueueSpan } from "./telemetry";
import { withTenantDatabase } from "./tenant-router";

export const EVENT_QUEUE = "learn-mcp-step-17-events";
export const eventQueueMessageSchema = z.object({
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  eventId: z.uuid(),
}).strict();
export type EventQueueMessage = z.infer<typeof eventQueueMessageSchema>;

/** Queue committed outbox rows after commit. A send error leaves the row pending. */
export async function publishOutboxEvents(env: Env, ctx: TenantEnvelope, onlyIds?: string[]): Promise<void> {
  try {
    const pending = await withTenantDatabase(env, ctx, async (client) => {
      const result = await client.query<{ event_id: string }>(
        `SELECT event_id::text FROM public.event_outbox
         WHERE org_id = $1 AND published_at IS NULL
           AND ($2::uuid[] IS NULL OR event_id = ANY($2::uuid[]))
         ORDER BY cursor_position LIMIT 100`, [ctx.orgId, onlyIds ?? null]);
      return result.rows.map((row) => row.event_id);
    });
    for (const eventId of pending) {
      const message: EventQueueMessage = { v: 1, envelope: ctx, eventId };
      try {
        await withQueueSpan(EVENT_QUEUE, "send", () => env.EVENTS.send(message));
        await withTenantDatabase(env, ctx, (client) => client.query(
          `UPDATE public.event_outbox SET published_at = now(), publish_attempts = publish_attempts + 1,
             last_publish_error = NULL WHERE org_id = $1 AND event_id = $2 AND published_at IS NULL`,
          [ctx.orgId, eventId]));
      } catch (error) {
        await withTenantDatabase(env, ctx, (client) => client.query(
          `UPDATE public.event_outbox SET publish_attempts = publish_attempts + 1,
             last_publish_error = $3 WHERE org_id = $1 AND event_id = $2 AND published_at IS NULL`,
          [ctx.orgId, eventId, "The event queue send failed."],
        )).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    // The committed outbox remains the source of truth. A later publishing
    // attempt can safely enqueue it; queue consumer inserts are deduplicated.
    console.error("event.outbox_publish_pending", { orgId: ctx.orgId, failure: "operation_failed" });
  }
}

export async function consumeEvent(env: Env, value: unknown): Promise<"ack" | "retry"> {
  const parsed = eventQueueMessageSchema.safeParse(value);
  if (!parsed.success) return "ack";
  const { envelope, eventId } = parsed.data;
  return withQueueSpan(EVENT_QUEUE, "process", async (span) => {
    try {
      // The original actor may since have left; delivery is a service action for
      // the company, and each recipient is checked before its inbox is written.
      await withTenantDatabase(env, { orgId: envelope.orgId }, async (client) => {
        const event = await client.query<{ event_name: EventName; payload: unknown }>(
          `SELECT event_name, payload FROM public.event_outbox WHERE org_id = $1 AND event_id = $2`, [envelope.orgId, eventId]);
        const row = event.rows[0];
        if (!row || !EVENT_NAMES.includes(row.event_name)) return;
        const payload = EVENT_PAYLOAD_SCHEMAS[row.event_name].parse(row.payload);
        const subscribers = await client.query<{ user_id: string }>(
          `SELECT user_id FROM public.event_subscriptions WHERE org_id = $1 AND event_name = $2`, [envelope.orgId, row.event_name]);
        for (const subscriber of subscribers.rows) {
          const member = await withDatabaseSpan(
            "membership_lookup",
            () => env.learn_mcp_step_17_auth.prepare(
              'SELECT 1 AS active FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
            ).bind(envelope.orgId, subscriber.user_id).first(),
            { "db.system": "d1" },
          );
          if (!member) continue;
          await client.query(
            `INSERT INTO public.event_deliveries (org_id, event_id, user_id)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [envelope.orgId, eventId, subscriber.user_id]);
        }
        void payload;
      });
      span.setAttribute("messaging.outcome", "ack");
      return "ack";
    } catch (error) {
      span.setAttribute("messaging.outcome", "retry");
      console.error("event.delivery_retry", { orgId: envelope.orgId, eventId, failure: "operation_failed" });
      return "retry";
    }
  });
}

function toolError(message: string) { return { isError: true, content: [{ type: "text" as const, text: message }] }; }

/** Register tenant-bound subscribe and inbox tools. */
export function registerEventTools(server: McpServer, env: Env, ctx: TenantContext): void {
  server.registerTool("subscribe_events", {
    title: "Subscribe to company events",
    description: "Subscribe the signed-in user to one Stockroom event in the verified company. Company and user IDs are taken from sign-in, never tool arguments.",
    inputSchema: z.object({ eventName: z.enum(EVENT_NAMES) }).strict(),
    outputSchema: z.object({ subscribed: z.boolean(), eventName: z.enum(EVENT_NAMES) }),
  }, async ({ eventName }) => {
    try {
      await withTenantDatabase(env, ctx, (client) => client.query(
        `INSERT INTO public.event_subscriptions (org_id, user_id, event_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [ctx.orgId, ctx.userId, eventName]));
      await publishOutboxEvents(env, tenantEnvelope(ctx));
      return { content: [{ type: "text", text: `Subscribed to ${eventName}.` }], structuredContent: { subscribed: true, eventName } };
    } catch { return toolError("Could not save the event subscription. Retry shortly."); }
  });
  server.registerTool("unsubscribe_events", {
    title: "Unsubscribe from company events",
    description: "Remove the signed-in user's subscription in the verified company.",
    inputSchema: z.object({ eventName: z.enum(EVENT_NAMES) }).strict(),
    outputSchema: z.object({ subscribed: z.boolean(), eventName: z.enum(EVENT_NAMES) }),
  }, async ({ eventName }) => {
    try {
      await withTenantDatabase(env, ctx, (client) => client.query(
        `DELETE FROM public.event_subscriptions WHERE org_id = $1 AND user_id = $2 AND event_name = $3`,
        [ctx.orgId, ctx.userId, eventName]));
      return { content: [{ type: "text", text: `Unsubscribed from ${eventName}.` }], structuredContent: { subscribed: false, eventName } };
    } catch { return toolError("Could not remove the event subscription. Retry shortly."); }
  });
  server.registerTool("list_recent_events", {
    title: "List recent subscribed events",
    description: "Read events delivered to the signed-in user in this company. Use this when the client does not support MCP Events push. A cursor from nextCursor can page through the user's inbox.",
    inputSchema: z.object({ after: z.string().max(20).regex(/^\d+$/).optional().describe("Opaque cursor returned as nextCursor."), limit: z.number().int().min(1).max(50).default(20) }).strict(),
    outputSchema: z.object({ events: z.array(z.object({ eventId: z.string(), eventName: z.enum(EVENT_NAMES), occurredAt: z.string(), payload: z.record(z.string(), z.unknown()) })), nextCursor: z.string().nullable() }),
  }, async ({ after, limit }) => {
    try {
      await publishOutboxEvents(env, tenantEnvelope(ctx));
      const rows = await withTenantDatabase(env, ctx, async (client) => client.query<{
        event_id: string; event_name: EventName; occurred_at: string; payload: unknown; cursor_position: string;
      }>(`SELECT o.event_id::text, o.event_name, o.occurred_at::text, o.payload, o.cursor_position::text
         FROM public.event_deliveries d JOIN public.event_outbox o USING (org_id, event_id)
         WHERE d.org_id = $1 AND d.user_id = $2 AND ($3::bigint IS NULL OR o.cursor_position > $3::bigint)
         ORDER BY o.cursor_position LIMIT $4`, [ctx.orgId, ctx.userId, after ?? null, limit + 1]));
      const page = rows.rows.slice(0, limit);
      return { content: [{ type: "text", text: `${page.length} event(s) in your inbox.` }], structuredContent: {
        events: page.map((row) => ({ eventId: row.event_id, eventName: row.event_name, occurredAt: row.occurred_at, payload: EVENT_PAYLOAD_SCHEMAS[row.event_name].parse(row.payload) })),
        nextCursor: rows.rows.length > limit ? page.at(-1)?.cursor_position ?? null : null,
      } };
    } catch { return toolError("Could not read recent events. Retry shortly."); }
  });
}

export function eventEnvelopeFor(ctx: TenantContext): TenantEnvelope { return tenantEnvelope(ctx); }
