import type { Client } from "pg";
import { forTenant, withHyperdriveClient } from "./database";
import { setSpanAttributes, withDatabaseSpan } from "./telemetry";
import type { TenantScope } from "./tenant";

/**
 * The tenant router: the only place that turns a company into a database
 * connection.
 *
 * The registry lives in the shared Neon database (`public.tenants`). It is read
 * once per data call, inside the company's transaction, so row-level security
 * returns at most that company's own row. The router then chooses one of the
 * bindings declared in `cloudflare.config.ts`; the stored key is never used to build a
 * connection string.
 *
 * Tools call `withTenantDatabase` and never read a binding, so no tool code
 * knows, or can branch on, which tier is serving the request.
 */

/** Which kind of database serves a company. */
export type TenantTier = "shared" | "dedicated";

/** The routing decision for one company. */
export type TenantRoute = {
  tier: TenantTier;
  /** An allowlisted name from `public.tenants`, mapped to a fixed binding. */
  databaseKey: string;
};

/** Which tenant database a company's data lives in when it has no registry row. */
const DEFAULT_ROUTE: TenantRoute = { tier: "shared", databaseKey: "shared" };

/** The bindings a stored `database_key` may name. */
function databaseFor(env: Env, databaseKey: string): Hyperdrive {
  switch (databaseKey) {
    case "shared":
      return env.HYPERDRIVE;
    case "enterprise":
      return env.HYPERDRIVE_ENTERPRISE;
    default:
      // A key the deployment does not know is a configuration error, not a
      // reason to guess a database.
      throw new Error(`Unknown tenant database key "${databaseKey}".`);
  }
}

/**
 * Read a company's routing row from the shared registry.
 *
 * A company with no row uses the shared database: that is the documented
 * default for every new company, and promotion writes a row first. A failed
 * query, an unknown tier or an unknown database key throws, so the request
 * stops instead of quietly reading the wrong database.
 */
export async function resolveTenantRoute(
  env: Env,
  ctx: TenantScope,
): Promise<TenantRoute> {
  return withDatabaseSpan("resolve_tenant_route", async (span) =>
    withHyperdriveClient(env.HYPERDRIVE, (client) =>
      forTenant(client, ctx, async (transaction) => {
        const { rows } = await transaction.query<{
          tier: string;
          database_key: string;
        }>(
          "SELECT tier, database_key FROM public.tenants WHERE org_id = $1",
          [ctx.orgId],
        );
        const row = rows[0];
        const route: TenantRoute = (() => {
          if (!row) return DEFAULT_ROUTE;

          if (row.tier !== "shared" && row.tier !== "dedicated") {
            throw new Error(`Unknown tenant tier "${row.tier}".`);
          }
          // Shared data must stay in the shared database, and a dedicated company
          // must name a different one. The table has the same rule; checking here
          // keeps a hand-edited row from routing a company inconsistently.
          if (row.tier === "shared" && row.database_key !== "shared") {
            throw new Error("A shared-tier company cannot use a dedicated database.");
          }
          if (row.tier === "dedicated" && row.database_key === "shared") {
            throw new Error("A dedicated-tier company needs its own database key.");
          }

          return { tier: row.tier, databaseKey: row.database_key };
        })();
        setSpanAttributes(span, {
          "tenant.tier": route.tier,
          "tenant.database": route.databaseKey,
        });
        return route;
      }),
    ),
  );
}

/**
 * Run an operation against the database that holds this company's data.
 *
 * Shared-tier companies run on the shared Hyperdrive binding with the company
 * set for one transaction (as in step 6). A dedicated company runs on its own
 * binding, against its own Neon database, with the same transaction-local
 * company and the same row-level security policies.
 */
export async function withTenantDatabase<T>(
  env: Env,
  ctx: TenantScope,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  return withDatabaseSpan("tenant_transaction", async (span) => {
    const route = await resolveTenantRoute(env, ctx);
    const hyperdrive = databaseFor(env, route.databaseKey);
    const binding = route.databaseKey === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE";
    setSpanAttributes(span, {
      "tenant.tier": route.tier,
      "tenant.database": route.databaseKey,
      "db.binding": binding,
    });

    // One line per data call, so an operator can see which database served a
    // company without any tool knowing its tier. No inputs or result rows.
    console.log("tenant.route", {
      event: "tenant.route",
      orgId: ctx.orgId,
      tier: route.tier,
      databaseKey: route.databaseKey,
      binding,
    });

    return withHyperdriveClient(hyperdrive, (client) =>
      forTenant(client, ctx, operation),
    );
  });
}
