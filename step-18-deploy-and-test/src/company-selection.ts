import { APIError } from "better-auth";

/**
 * Which company a connection works in.
 *
 * The company is chosen once, on the picker page, right after sign-in and
 * before consent. It is then frozen into the OAuth grant: the consent record,
 * the authorization code and the refresh token all carry it as the grant's
 * `referenceId`, so the access token names it as `org_id`. Changing the
 * session's active company later cannot move an existing connection to another
 * company; it only affects the next connection, which asks again.
 *
 * Every read here re-checks the membership in the database, so a removed
 * member is refused at consent time and at token time, not only at the next
 * tool call.
 */

export type CompanyMembership = {
  organizationId: string;
  name: string;
  role: string;
};

/** The caller's current membership in one company, or null. */
export async function findCompanyMembership(
  db: D1Database,
  userId: string,
  orgId: string | null | undefined,
): Promise<CompanyMembership | null> {
  if (!orgId) return null;
  return db
    .prepare(
      `SELECT m."organizationId" AS organizationId, o."name" AS name, m."role" AS role
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."userId" = ? AND m."organizationId" = ?
       LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<CompanyMembership>();
}

/**
 * The company this authorization is for, read from the session the picker page
 * just updated. Fails closed when the choice is missing or no longer valid.
 */
export async function companyForConsent(
  db: D1Database,
  userId: string,
  activeOrganizationId: string | null | undefined,
): Promise<string> {
  const membership = await findCompanyMembership(db, userId, activeOrganizationId);
  if (!membership) {
    throw new APIError("FORBIDDEN", {
      message:
        "Choose a company you still belong to. Your membership may have been removed; sign in again or ask a company admin.",
    });
  }
  return membership.organizationId;
}

/**
 * The company frozen into a grant at consent, checked against the person's
 * current memberships. A token is never issued for a company the person has
 * left, even if the grant is still valid.
 */
export async function companyForToken(
  db: D1Database,
  userId: string,
  referenceId: string | null | undefined,
): Promise<string> {
  const membership = await findCompanyMembership(db, userId, referenceId);
  if (!membership) {
    throw new Error(
      referenceId
        ? "This connection's company is no longer available to this person. Reconnect and choose a company."
        : "This connection has no company. Reconnect and choose one.",
    );
  }
  return membership.organizationId;
}
