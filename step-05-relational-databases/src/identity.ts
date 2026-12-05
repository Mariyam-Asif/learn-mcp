import type { JWTPayload } from "jose";

/**
 * The caller's identity, resolved from the verified access token and the
 * database, never from tool arguments.
 */
export type McpIdentity = {
  /** Better Auth user ID from the token's `sub` claim. */
  userId: string;
  /** The company the user connected with, from the token's `org_id` claim. */
  orgId: string;
  /** The user's role in that company, read from the membership table now. */
  role: string;
};

/**
 * Turn verified token claims into the identity a tool handler acts for.
 *
 * The company comes only from the token, so a model cannot pick another one by
 * passing an argument. The role is looked up on every request instead of being
 * read from the token, so a promotion or demotion takes effect on the next
 * call.
 *
 * Returns null when the token is not usable for this server: a missing user or
 * company claim, or a membership that has since been removed. Callers must
 * refuse the request; nothing is ever defaulted.
 */
export async function resolveMcpIdentity(
  env: Env,
  claims: JWTPayload,
): Promise<McpIdentity | null> {
  const { sub, org_id: orgId } = claims;
  if (typeof sub !== "string" || sub.length === 0) return null;
  if (typeof orgId !== "string" || orgId.length === 0) return null;

  // One parameterised query, scoped to both IDs, so a token for company A can
  // never resolve a membership in company B. The role is intentionally read
  // verbatim: this step uses "admin" and "member", and a later step can add
  // more roles without changing the token format.
  const membership = await env.learn_mcp_step_05_auth
    .prepare(
      'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
    .bind(orgId, sub)
    .first<{ role: string }>();

  if (!membership) return null;

  return { userId: sub, orgId, role: membership.role };
}
