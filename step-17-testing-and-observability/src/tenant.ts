import type { JWTPayload } from "jose";
import { z } from "zod";
import { withDatabaseSpan } from "./telemetry";

/**
 * The tenant module: one place that turns a verified access token into the
 * company, person and role a request acts for.
 *
 * Everything a handler needs is resolved here, once, before the handler is
 * created. Tools, resources and prompts receive this value as an argument; none
 * of them reads a company or user ID from its own input.
 */

/**
 * The verified tenant a request acts for.
 *
 * Membership decides which company's data a call may touch; the role decides
 * what the call may do there. The database tier is deliberately absent: the
 * tenant router resolves it on the way to the database and no handler needs to
 * know, or branch on, which tier is serving the request. `requestId` is not
 * authorization data: it ties one request's logs, background messages and
 * confirmations together.
 */
export type TenantContext = {
  /** The company the connection was made for, from the token's `org_id` claim. */
  orgId: string;
  /** Better Auth user ID from the token's `sub` claim. */
  userId: string;
  /** The user's role in that company, read from the membership table now. */
  role: string;
  /** One value per request, for logs, envelopes and confirmations. */
  requestId: string;
};

/** The part of a tenant context that scopes data: enough for keys and queries. */
export type TenantScope = Pick<TenantContext, "orgId">;

/**
 * The company and person carried with background work (a queue message, a
 * Workflow's parameters, a task or an event), then re-checked when it is
 * handled, because that may be long after the request that started it.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

/** Validate the identity envelope before queued or durable work uses it. */
export const tenantEnvelopeSchema = z.object({
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
}).strict();

/**
 * Read one person's current role in one company, or null when they are not a
 * member.
 *
 * The request boundary uses this on every call, and the queue consumer uses it
 * again before it writes: background work can run long after the request that
 * started it, so the role captured then is never trusted later.
 */
export async function readMemberRole(
  env: Env,
  orgId: string,
  userId: string,
): Promise<string | null> {
  return withDatabaseSpan(
    "membership_lookup",
    async () => {
      const membership = await env.learn_mcp_step_17_auth
        .prepare(
          'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
        )
        .bind(orgId, userId)
        .first<{ role: string }>();

      return membership?.role ?? null;
    },
    { "db.system": "d1" },
  );
}

/**
 * Resolve the tenant for one request from verified token claims.
 *
 * The company comes only from the token, so a model cannot pick another one by
 * passing an argument. Membership and role are re-read from D1 on every request,
 * so a removal or a demotion takes effect on the next call instead of when the
 * token expires.
 *
 * Returns null when the token is not usable for this server: a missing user or
 * company claim, or a membership that has since been removed. Callers must
 * refuse the request; nothing is ever defaulted.
 */
export async function resolveTenantContext(
  env: Env,
  claims: JWTPayload,
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const { sub, org_id: orgId } = claims;
  if (typeof sub !== "string" || sub.length === 0) return null;
  if (typeof orgId !== "string" || orgId.length === 0) return null;

  // One parameterised query, scoped to both IDs, so a token for company A can
  // never resolve a membership in company B. The role is intentionally read
  // verbatim: this step uses "admin" and "member", and a later step can add
  // more roles without changing the token format.
  const role = await readMemberRole(env, orgId, sub);
  if (role === null) return null;

  return {
    orgId,
    userId: sub,
    role,
    requestId,
  };
}

const SEPARATOR = ":";

/**
 * Reject a segment that would let a caller forge the key's shape. A colon would
 * shift the meaning of every part after it, so it is refused rather than
 * escaped: the server builds keys from verified IDs, never from free text.
 */
function safePart(value: string, label: string): string {
  if (value.length === 0) {
    throw new Error(`${label} must not be empty.`);
  }
  if (value.includes(SEPARATOR)) {
    throw new Error(`${label} must not contain "${SEPARATOR}".`);
  }
  return value;
}

/**
 * Build a Workers KV key that can only belong to the context's company, for
 * example `tenantKey(ctx, "settings")` → `org:org_123:settings`.
 *
 * Every KV key in the server is built with this function. The company is the
 * first segment and never comes from input, so two companies cannot share an
 * entry, and forgetting the prefix is a visible mistake rather than a
 * cross-company read.
 */
export function tenantKey(ctx: TenantScope, ...parts: string[]): string {
  const segments = ["org", safePart(ctx.orgId, "orgId")];
  for (const part of parts) {
    segments.push(safePart(part, "key part"));
  }
  return segments.join(SEPARATOR);
}

/**
 * Build the name of a Durable Object that belongs to this company and user, for
 * example `org:org_123:user:user_9`. Never build an object name from tool input.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
): string {
  return [
    "org",
    safePart(ctx.orgId, "orgId"),
    "user",
    safePart(ctx.userId, "userId"),
  ].join(SEPARATOR);
}

/**
 * Carry the tenant into background work. The handler that receives it must
 * re-check the membership and current role before it acts.
 */
export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
