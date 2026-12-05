import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError, betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-transport";

/**
 * Build the Better Auth instance for one request.
 *
 * The instance is built per request because three of its options depend on the
 * request: the D1 binding comes from the Worker `env`, `resource` must be this
 * environment's exact `/mcp` URL, and workerd provides no ambient origin for
 * `baseURL`. Building it is cheap; the expensive work happens lazily behind
 * `auth.$context`.
 */
export function createAuth(env: Env, resource: string, baseURL?: string) {
  const auth = betterAuth({
    appName: "Stockroom sales assistant",
    // At runtime index.ts passes this request's own baseURL, because workerd
    // has no ambient origin to derive one from. The CLI passes a placeholder
    // URL because it has no request at all.
    ...(baseURL ? { baseURL } : {}),
    // Signs sessions and tokens. Store it as a secret, never in the repo.
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth stores users, sessions, OAuth clients and tokens in D1
    // through its built-in Kysely adapter; a D1 binding is a supported value.
    database: env.learn_mcp_step_05_auth,

    // The JWT plugin signs access tokens and exposes /jwks, which the resource
    // server uses to verify tokens. Its /token route and `set-auth-jwt` header
    // would also mint a session JWT with the same signing key, and a resource
    // server that checked only issuer and audience could accept one, so both
    // are switched off as the MCP plugin docs require.
    disabledPaths: ["/token"],

    emailAndPassword: {
      // Email and password is the only sign-in method here. There is no
      // sendVerificationEmail hook, so accounts are usable immediately.
      enabled: true,
    },

    plugins: [
      jwt({ disableSettingJwtHeader: true }),

      organization({
        // The creator of a company is its admin, matching the member/admin
        // roles this step teaches.
        creatorRole: "admin",
        // A user may create only one company, so the personal company made at
        // sign-up is the one they create. The claims hook below still checks
        // memberships, because organizationLimit does not stop a user from
        // accepting an invitation to another company.
        organizationLimit: 1,
        // An invitation is a single-company membership. Better Auth's
        // membershipLimit counts seats in a company; this hook below enforces
        // one company per user, and the D1 unique index closes the race.
        organizationHooks: {
          beforeCreateInvitation: async ({ invitation }) => {
            if (invitation.role !== "member") {
              throw new APIError("FORBIDDEN", {
                message: "Invitations may only grant the member role.",
              });
            }
          },
          beforeAcceptInvitation: async ({ invitation, user }) => {
            // Better Auth checks the invitation ID, pending status, expiry and
            // exact recipient email before running this hook. Recheck that the
            // inviter still administers this same company before accepting.
            if (invitation.role !== "member") {
              throw new APIError("FORBIDDEN", {
                message: "This invitation does not grant the allowed member role.",
              });
            }

            const inviter = await env.learn_mcp_step_05_auth
              .prepare(
                'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
              )
              .bind(invitation.organizationId, invitation.inviterId)
              .first<{ role: string }>();
            if (inviter?.role !== "admin") {
              throw new APIError("FORBIDDEN", {
                message:
                  "This invitation is no longer valid because its company admin changed.",
              });
            }

            const existingMembership = await env.learn_mcp_step_05_auth
              .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1')
              .bind(user.id)
              .first<{ organizationId: string }>();
            if (existingMembership) {
              throw new APIError("FORBIDDEN", {
                message:
                  "This account already belongs to a company. Its membership and role were left unchanged; one account can belong to only one company in this step.",
              });
            }
          },
        },
      }),

      mcp({
        // The protected resource identifier (RFC 8707 / RFC 9728). Must be the
        // exact /mcp URL of the environment this request arrived on.
        resource,
        // Where an MCP client sends a user to sign in and to approve the
        // connection. Both are plain HTML pages rendered by this Worker.
        loginPage: "/sign-in",
        consentPage: "/consent",
        // Dynamic client registration is the fallback for clients that cannot
        // use Client ID Metadata Documents (Claude and ChatGPT both use CIMD).
        // All three flags belong together: without the unauthenticated flag the
        // registration endpoint would demand an initial access token that no
        // MCP client can obtain, and "infer" registers older native clients
        // that omit application_type without loosening web redirect rules.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // Better Auth's stable hook for extra access-token claims. The company
        // is bound into the token once, at issuance, so tools read it from the
        // verified token rather than from a tool argument or a mutable
        // "active organization" on the session.
        customAccessTokenClaims: async ({ user }) => {
          if (!user) {
            // A token with no user would be a machine token; this server does
            // not enable the client_credentials grant.
            throw new Error("Access tokens are only issued for signed-in users.");
          }

          // The token endpoint does not hand this hook an endpoint context, so
          // we read the membership row straight from D1. Column names come from
          // the schema the Better Auth CLI generated (see better-auth_migrations).
          const { results: memberships } = await env.learn_mcp_step_05_auth
            .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?')
            .bind(user.id)
            .all<{ organizationId: string }>();

          // Fail closed. Exactly one company, or no token: never guess between
          // several memberships and never read session.activeOrganizationId,
          // which the user can change at will.
          if (memberships.length !== 1) {
            throw new Error(
              `Cannot issue a token for user ${user.id}: expected exactly one company, found ${memberships.length}.`,
            );
          }

          return { org_id: memberships[0].organizationId };
        },
      }),

      cimd({
        // The Workers-safe metadata transport from src/cimd-transport.ts.
        // It is not Better Auth's full hardened contract: see the notes at the
        // top of that file and in NOTES.md.
        fetchClientMetadataResource,
        // MCP 2026-07-28 pins CIMD draft-00 and requires client_name and
        // redirect_uris in the client's document.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],

    databaseHooks: {
      user: {
        create: {
          after: async (user, context) => {
            // A user's first sign-in creates their personal company and makes
            // them its admin. This runs after the user row exists. If it fails,
            // the sign-up request fails; the account then has no company and
            // cannot receive a token (customAccessTokenClaims fails closed), so
            // an operator must repair it. See NOTES.md.
            //
            // The endpoint context gives us the auth instance's own database
            // adapter, so dates and defaults are written exactly the way Better
            // Auth expects instead of us duplicating the column format.
            if (!context) {
              throw new Error(
                `Cannot create a personal company for user ${user.id}: no request context.`,
              );
            }

            // A new invitee must not get a separate personal company before
            // accepting a valid member invitation. Invalid or elevated-role
            // invitations must follow the normal personal-company path.
            const pendingInvitation = await env.learn_mcp_step_05_auth
              .prepare(
                `SELECT i."id"
                 FROM "invitation" i
                 JOIN "organization" o ON o."id" = i."organizationId"
                 JOIN "member" inviter
                   ON inviter."organizationId" = i."organizationId"
                  AND inviter."userId" = i."inviterId"
                 WHERE lower(i."email") = lower(?)
                   AND i."status" = 'pending'
                   AND i."expiresAt" > ?
                   AND i."role" = 'member'
                   AND inviter."role" = 'admin'
                 LIMIT 1`,
              )
              .bind(user.email, new Date().toISOString())
              .first<{ id: string }>();
            if (pendingInvitation) return;

            const { adapter } = context.context;
            const createdAt = new Date();

            // Do not pass an id: Better Auth generates one and ignores any id
            // we supply (unless forceAllowId is set). Use the row it returns so
            // the member row points at the company that was actually written.
            const organization = await adapter.create<
              { name: string; slug: string; createdAt: Date },
              { id: string }
            >({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${crypto.randomUUID()}`,
                createdAt,
              },
            });

            await adapter.create({
              model: "member",
              data: {
                organizationId: organization.id,
                userId: user.id,
                role: "admin",
                createdAt,
              },
            });
          },
        },
      },
    },
  });

  return auth;
}
