# Tenancy decision record: Stockroom sales assistant

**Status:** decision made and implemented: the tenant module, router,
per-company settings, company/member tools, the multi-company company picker and
the full cross-tenant suite. The deployed-server checks are recorded as they are
run.
**Date:** 2026-12-06 (step 07), updated 2026-12-08 (company picker).
**Owner:** the learner (FDE for Stockroom).

This record answers two questions before any code changes:

1. How is one deployment kept safe for many companies, and which isolation model
   does each kind of customer get?
2. Which places in this server touch company data today, and how does each one
   get the verified company?

It is a living document. Later prompts for this step add the test results and
the limits found (for example the invitation email limit) to the sections marked
*to be filled in*.

---

## 1. The decision in one paragraph

Most companies share one set of tables in one Neon database, with row-level
security forced on every business table and the company set for one transaction
at a time. A company on the **enterprise** tier gets its own Neon database behind
its own Hyperdrive config, with the same numbered migrations applied to it.
A company moves to the enterprise tier only for a reason that can be written in
a contract: data residency, an independent restore point, or sustained size that
would slow the shared tier. Nothing in a tool knows which tier it is serving: one
tenant context is resolved from the verified token and handed to every handler,
and a tenant router picks the database. A person may belong to several companies;
each connection chooses one at consent, and the token stays bound to that company
for its lifetime.

## 2. Stockroom's situation

Stockroom sells AI-native back-office software to small distributors and
retailers, and this server is its sales assistant. Two kinds of customer matter
for this decision:

- **Many small distributors** on a shared plan. They need isolation from each
  other, but not their own infrastructure. Cost and time-to-onboard decide here.
- **One large retailer** that insists on its own database and its own sign-in.
  The contract, not the data volume, is the driver.

Constraints that shape the choice:

- One Worker, one `/mcp` deployment, tested in Claude and ChatGPT.
- The bootcamp runs on Cloudflare's and Neon's free plans, so the number of
  projects, branches and Hyperdrive configs is finite.
- Every later step (Worker state, queues, Workflows, tasks, events, billing)
  must reuse whatever naming and context rules are chosen here.

## 3. The three models

The book names them in [19.7 Shared tables, or a database per
company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/);
Neon describes the same three in its [multitenancy
guide](https://neon.com/docs/guides/multitenancy).

| | Shared schema with RLS | Schema per tenant | Database (or project) per tenant |
| --- | --- | --- | --- |
| What it is | One set of tables; every row carries `org_id` | One Postgres schema per company in one database | One database, or one Neon project, per company |
| What keeps companies apart | The policy on every row, evaluated against the company set for the transaction | Which schema the connection's `search_path` points at | Which database the connection opened |
| Who is responsible | The database (RLS) **and** the app (setting the company) | The app (setting the schema on every connection) | The app (routing to the right connection) |
| A forgotten `WHERE` | Still sees only the current company's rows | Sees the current schema's rows | Sees the current database's rows |
| A wrong tenant setting | No rows (fail closed, because `current_setting` is empty) | Another company's tables (wrong `search_path`) | Another company's database (wrong routing) |

All three are legitimate. They differ in where a mistake has to happen before
data crosses a line, and in what each company costs to operate.

## 4. Comparison on the six axes

### 4.1 Isolation

| Model | Strength | Weak point |
| --- | --- | --- |
| Shared + RLS | The database refuses other companies' rows even when a query forgets its filter (19.8, 19.9). One code path, one set of policies. | A role with `BYPASSRLS`, a `SECURITY DEFINER` function, a view without `security_invoker`, or `TRUNCATE` steps around the policies. Step 6 already closes these: the connector is `NOBYPASSRLS`, `TRUNCATE` and function `EXECUTE` are revoked, and only base tables are granted. | 
| Schema per tenant | A query cannot reach another schema unless the connection is pointed there. | `search_path` is connection state, so a pooled connection that keeps the previous tenant's path leaks (the same failure 19.9 fixes for `app.tenant_id`); migrations and grants multiply per schema. |
| Database per tenant | Strongest: a connection is the boundary. A shared-table bug cannot reach another company. | One routing mistake (or one cached connection string) still crosses the line, and there is no RLS backstop unless the same policies are also applied there. |

The enterprise database in this step still gets the same RLS policies as the
shared one. Isolation is layered, not swapped: routing decides *which* database,
and RLS decides *which* rows inside it.

### 4.2 Cost

| Model | What grows per company | What it costs on the free plans |
| --- | --- | --- |
| Shared + RLS | A few rows and one `org_id` index entry | Nothing at bootcamp size: one Neon compute, one Hyperdrive config, one D1 database for sign-in. |
| Schema per tenant | A full set of tables plus catalog entries | No price break against a database: same compute, more catalog, more migration runs. |
| Database per tenant | A database (and, for independent compute, a project) plus one Hyperdrive config per database | A Neon project per enterprise customer is the expensive part; empty projects scale to zero, but plan limits on projects and Hyperdrive configs still apply. |

The shared tier is what lets Stockroom onboard a small distributor for
essentially nothing. Charging for isolation (enterprise) rather than absorbing
it for everyone is the commercial reason the tiers exist.

### 4.3 Migrations

| Model | What one schema change means | Risk |
| --- | --- | --- |
| Shared + RLS | One run of one numbered migration | One bad migration touches every company at once; it must be tested first and wrapped in a transaction. |
| Schema per tenant | The same file run once per schema, inside a loop | A schema missed by the loop drifts silently; the catalog also grows with every company. |
| Database per tenant | The same file run once per database (shared + each enterprise database) | Drift between databases; needs a script, a per-database migration ledger, and a check that every database is at the same version. |

This repo already numbers migrations (`db/migrations/001` to `008`) and records
them in `public.schema_migrations`. The plan is to keep exactly that mechanism
for every tenant database and add one script that applies pending migrations to
all of them, then compares ledgers. Neon's guide reaches the same conclusion for
database-per-tenant: automate the fan-out, never migrate by hand.

### 4.4 Noisy neighbours

| Model | Effect of one heavy company | Mitigation |
| --- | --- | --- |
| Shared + RLS | Its queries compete for the same compute; everyone waits. | Pagination and small responses (already in `list_orders`), indexes on `(org_id, …)`, per-company rate limits and quotas (step 11), statement timeouts, and moving the offender to the enterprise tier. |
| Schema per tenant | Same compute, and catalog pressure as schema count grows. | Nothing structural; the model does not separate compute. |
| Database per tenant | Its own compute endpoint, so it mostly hurts itself. | Still cap it: a dedicated database is not a licence to run unbounded queries. |

The book's rule (18.12, rule 5) is that limits are counted **per company**, with a
smaller per-person limit inside, so fifty people at one company cannot use up the
floor's allowance. That belongs to step 11 here, but the tenant context built in
this step is what makes it possible.

### 4.5 Backups and restore

| Model | Restore granularity | Notes |
| --- | --- | --- |
| Shared + RLS | Whole database / branch | Restoring one company means restoring the database and then exporting that company's rows. A bad write by one company can force a fleet-wide restore point. |
| Schema per tenant | Whole database | A schema is not an independent restore unit. |
| Database per tenant in the same Neon project | Still the project's branches and history | Better isolation for export and deletion, not independent restore. **Chosen for the enterprise demo (2026-12-06).** |
| Database per tenant as its own Neon project | Per-customer point-in-time restore | This is the reason Neon recommends project-per-tenant: restore one customer without touching the fleet, and place it in its own region (Neon guide; 19.7 "a reason you can write down"). |

So the enterprise tier has two steps, not one: a dedicated **database** for
isolation and cost separation, and a dedicated **project** when the contract
requires independent restore or a specific region. Both use the same migrations.

### 4.6 Compliance

| Model | What it can promise | What it cannot |
| --- | --- | --- |
| Shared + RLS | Logical isolation, access control, audit fields, per-company export and deletion through the policies | Data-residency promises (one project lives in one region) and "your data is physically separate" wording |
| Schema per tenant | The same as shared, with a stronger story about table separation | Region, independent restore, or protection from catalog-level mistakes |
| Database per tenant | Physical separation and per-company export and deletion evidence; region choice and independent restore only when the tenant gets its own Neon project | Nothing by itself: the app must still prove no cross-routing, and backups must be handled per project |

The contractual answer for most customers is shared tables plus a data processing
agreement. The enterprise contract is what pays for physical separation, and it
should name the region and the restore objective, because those force a dedicated
project rather than just a dedicated database.

## 5. Decision

**Default for every new company: shared schema with row-level security.**

- All business tables stay in one Neon database behind the `HYPERDRIVE` binding.
- Every table keeps `org_id`, forced RLS, and a policy on
  `current_setting('app.tenant_id', true)` with both `USING` and `WITH CHECK`
  (step 6, migration 008).
- The company is set per transaction, with
  `set_config('app.tenant_id', $1, true)`, and never on the pooled connection
  (19.9).
- Hyperdrive query caching stays **off**. A cached response never sees the
  transaction's company setting, so a cache hit could return another company's
  rows (the step 6 README and book 19.9 make the same point).

**Enterprise tier: a second database in the existing Neon project, with its own
Hyperdrive config and the same migrations and policies (decided 2026-12-06).**

- The database lives in the same Neon project as the shared database, reached
  through its own Hyperdrive binding. The tools do not know the difference.
- The same numbered migrations and the same forced RLS policies are applied to
  it, and the fan-out migration script checks both ledgers.
- **It shares the project's point-in-time restore history.** A restore of the
  enterprise database restores the project's branches together; this is recorded
  as a known limit of the demo tier, not presented as independent restore.
- A separate Neon **project** (and therefore an independent restore history and
  a chosen region) remains the documented option when a contract requires it.
  The code path does not change; only the resource setup and the connection
  string behind the binding do.
- Its sign-in can be its own (Better Auth SSO per organization, optional in this
  step); the company still comes from the token.

**Rejected: schema per tenant.** It adds a second kind of schema to migrate,
strains the database catalog as companies grow, does not reduce cost against a
database, and does not improve restore granularity. Neon explicitly advises
against it for SaaS, and the `search_path` failure mode is a connection-state
leak of the same family that 19.9 exists to prevent. It gives no benefit here
that shared tables plus RLS do not already give.

### Multiple companies per person (decided 2026-12-06)

A person may belong to several companies. A connection still speaks for exactly
one company for its whole life, and the company still comes only from the
verified token.

- **At consent**, the connection flow lists only the companies where the person
  has a membership and requires an explicit choice. There is no default and no
  "first membership" fallback: a request without a choice is refused.
- **At token issuance**, the server re-checks that the person is still a member
  of the chosen company, then seals that one company into the token. A choice
  that is missing, expired, tampered with, or no longer a membership refuses the
  token; it never falls back to a company.
- **For the token's life**, that company is fixed. Switching companies means
  reconnecting and choosing another company; there is no switch-company tool and
  no `activeOrganizationId` on the session is trusted.
- **On every request**, membership and the current role are re-read from D1, so
  a removal or demotion takes effect on the next call even though the token is
  still valid.
- `list_my_companies` becomes meaningful: it lists the caller's companies and
  tells them to reconnect to work in another one.

Implementing this touched four places together; removing any one of them would
silently break the rule:

| Place | Implemented change |
| --- | --- |
| `organizationLimit: 1` (`src/auth.ts`) | Stayed. It limits how many companies a person can *create*, not how many they may belong to, so it does not block invitations. |
| Unique membership index (`better-auth_migrations/2026-12-04_members_one_company.sql`) | Dropped by `2026-12-08_multi_company_membership.sql`; the original migration stays in history so a fresh database applies both in order. |
| `customAccessTokenClaims` (`src/auth.ts`) | Reads the grant's `referenceId` and re-checks it as a current membership in D1 before sealing `org_id`. A missing or stale reference refuses the token. |
| Company picker (`src/pages.ts` at `/choose-company`, `postLogin` in `src/auth.ts`) | Lists only the person's own memberships, requires a choice, writes it to the session with Better Auth's permission-checked `organization/set-active`, then resumes with `/oauth2/continue`. |

**How the choice reaches the token.** The chosen company travels as the OAuth
grant's `referenceId`: `postLogin.consentReferenceId` returns the company the
session now names (re-checked against D1), the consent record and authorization
code store it, and `customAccessTokenClaims` receives it when the access token is
issued. The session's `activeOrganizationId` is only the picker's scratch field;
nothing on the tool path reads it. The helpers live in `src/company-selection.ts`,
and `test/company-selection.test.ts` proves the fail-closed cases.

**Built in this step.** A person may now belong to several companies; an
invitation to an existing account adds a membership instead of being refused.
Every new connection asks which company it works in, so a connection can never
inherit the last one's choice.

**Using one browser for two people.** The company page (`/company`, the admin's
invitation screen) now names the signed-in person and offers **Sign out**, so a
demo or a shared classroom machine can hand the browser from one person to
another without clearing cookies. Signing out ends the browser session only: a
connector keeps the tokens it already holds, which is why reconnecting is the
only way to change a connection's company.

**Deployed demo.** `DEMO.md` is the runbook for the deployed server: two
companies, one on each tier, one person in both, the prompts to run in Claude
and ChatGPT, the expected refusals, and three ways to see which database served
each call. It is kept beside this record because section 12 holds results, not
instructions.

### When a company moves out

| Trigger (must be written down) | Action |
| --- | --- |
| Contract requires data in a named region | Dedicated Neon project in that region, same migrations |
| Contract requires its own restore point or backup schedule | Dedicated Neon project (independent PITR), same migrations |
| Sustained load that degrades the shared tier after indexing and limits | Dedicated database (or project) for compute separation |
| A regulator or customer audit requires physical separation | Dedicated project, with the evidence recorded here |
| "The customer is big" with none of the above | No move; revisit when one of the triggers is true |

Every move is recorded in this file with the trigger, the date and who approved
it. *To be filled in when the enterprise database is created.*

## 6. How the tier is stored and routed

- A small `tenants` table in the shared database holds `org_id`, `tier`
  (`shared` or `dedicated`) and `database_key` (an allowlisted name, not a
  connection string). It is business data, so it carries `org_id` and the same
  RLS policy; the router reads the caller's own row inside the tenant
  transaction.
- The router resolves the route on every data call, inside the company's
  transaction, so a tier change takes effect on the next call. The *tier route*
  has no KV cache: one small indexed read is cheaper than a cache that can send a
  company to its old database. (A cache with `org:<orgId>:tier` and explicit
  invalidation is the change to make if this read ever shows up in latency.
  Per-company settings have their own cache; see section 7.3.)
- A Worker can only use bindings declared in `wrangler.jsonc`, so `database_key`
  is mapped by an allowlist in `src/tenant-router.ts` to a fixed binding. It is
  never interpolated into a connection string, and an unknown key throws.
- `withTenantDatabase(env, ctx, fn)` is the only place that chooses a database.
  Tools call it; they never import the driver or read a binding directly.
- The tier is deliberately **not** part of `TenantContext`. The context describes
  who is calling and for which company; the router decides where the data lives.
  That keeps every handler tier-agnostic and stops code from growing a
  "if dedicated, do something else" branch.
- A company with no `tenants` row uses the shared database. That is the default
  for every new company; promotion writes a row first.
- Failure is closed: an unknown tier, an unknown database key or a failed lookup
  is an error, never a silent fallback to the shared database.

Migrations: `npm run migrate:all` applies pending numbered migrations to the
shared database and every dedicated database, then compares each
`schema_migrations` ledger. A database that is behind fails the check.

Promoting a company is an owner action, in this order: copy its rows into the
dedicated database (inside one `forTenant` transaction per side, so the company
is set), then write its routing row in the shared database:

```sql
BEGIN;
SELECT set_config('app.tenant_id', 'org_the_company', true);
INSERT INTO public.tenants (org_id, tier, database_key)
VALUES ('org_the_company', 'dedicated', 'enterprise')
ON CONFLICT (org_id) DO UPDATE
  SET tier = EXCLUDED.tier, database_key = EXCLUDED.database_key, updated_at = now();
COMMIT;
```

Do the copy first. A routing row written before the data arrives points the
company at an empty database. `stockroom_connector` has `SELECT` only on
`tenants`, so the Worker cannot move a company by itself.

## 7. Every place this server touches company data

"Today" describes the copied step 6 code. "Plan" is what this step changes; the
company picker, tools, router and suite are built, and the only parts still to
build are the bound order cursor and the deployed-server checks.

### 7.1 Sign-in, token and request context

| Place | Company data it touches | Today | Plan | If it goes wrong |
| --- | --- | --- | --- | --- |
| Access-token issuance (`src/auth.ts`, `customAccessTokenClaims`) | Reads the grant's reference id in D1 and seals `org_id` into the token | Built: binds the company chosen for this connection, re-checks it as a current membership, and never reads the mutable `activeOrganizationId` | A token that names a company the user does not belong to, or a token issued with no choice |
| Token verification (`@better-auth/mcp` `requireMcpAuth`) | Confirms signature, issuer, audience and resource | Done before any handler | Keep; resource stays this deployment's exact `/mcp` URL | A token minted for another server or another company's deployment |
| Identity resolution (`src/tenant.ts`) | `{ userId, orgId, role, requestId }` | Reads `org_id` and `sub` from verified claims, then re-reads the membership row on **every** request | Built: `resolveTenantContext` is the only resolver; `src/identity.ts` is deleted | A removed member or demoted admin keeps access until the token expires (18.14) |
| Personal company creation (`src/auth.ts`, user `after` hook) | Creates `organization` + `member` rows | Runs after sign-up; invitees are exempted when a valid pending invitation exists | Kept (open question 2): the created company is one of the companies the picker lists, so every new account has a choice | A user with no company and no way to choose one at consent |
| Invitations (`src/auth.ts` hooks, `/company`, `/accept-invitation`, `invite_member` / `remove_member` in `src/company.ts`) | `invitation`, `organization`, `member` rows | Inviter must still be admin; acceptance only by the matching signed-in email | Built: the tools write through Better Auth's database adapter inside the tenant context after re-checking the caller's admin role. An invitation to an existing account adds a membership (section 5); the picker then offers both companies | An invitation that grants admin, or a membership created without a valid invitation |
| Sign-in, consent and company pages (`src/pages.ts`) | Browser session, organization list, invitation link | `/choose-company` lists only the person's own memberships and requires a choice; `/consent` shows scopes and client name | Built. Company context on these pages comes from the Better Auth session, **never** from the tool path; the tool path keeps using the token | A consent page that offers a company the person is not in, defaults to one, or trusts an `organizationId` in the URL |
| MCP request entry (`src/index.ts`, `/mcp`) | Builds `createServer(env, ctx)` once per request | The tenant context is resolved before the server is created, so no handler can run without it | Built. The router resolves the tier later, on the way to the database | A handler created without a context, or with a shared default |

Note: the step 6 design allowed **one company per user**, which made the step's
`list_my_companies` tool almost meaningless and blocked the book's "switch
company by reconnecting". Section 5 now decides to allow several companies per
person, with an explicit choice at consent and one company sealed into each
token. The four dependent places are listed there; the rule that the company
comes only from the token does not change.

### 7.2 What the model can call

| Surface | Company data it touches | Today | Plan | If it goes wrong |
| --- | --- | --- | --- | --- |
| `describe_schema` | None (schema only), but it runs inside `forTenant` | Already tenant-scoped, returns no rows | Keep; it stays schema-only so it cannot become a data dump | A future "sample rows" feature that ignores the tenant |
| `answer_business_question` | `public.*` and `staging.flat_sales` rows | `forTenant` + `org_id = $1` in every query | Keep; queries move behind the router unchanged | A named query with no `org_id` filter (RLS still hides rows, but the query check must catch it — 19.12, bug 3) |
| `list_orders` | Orders, customers, products; returns customer email | `forTenant` + `org_id`; page size capped at 50; cursor is base64 `{ orderedAt, orderId }` | Bind and version the cursor to the company **and** user; refuse a mismatch with "start again from page one" (18.12, rule 4) | A cursor replayed by another person, or one company's position hinting at another's data |
| `get_sales_summary` | Same tables, aggregated | `forTenant` + `org_id` | Keep; read per-company settings in the same transaction when thresholds matter (19.11) | A shared default rule silently applied to every company |
| `create_order` | `orders` + `order_items`, catalog prices | `forTenant`; header and lines in one transaction; prices from the catalog | Keep; writes go through the router; no price or company from input | A cross-company order, or a price supplied by the model |
| `compare_designs` | Flat and normalized staging tables | `forTenant` + `org_id` in both sides | Keep | A comparison that reads one side without the tenant |
| `list_company_members` and the company tools | D1 `member`, `user`, `organization`, `invitation`; Neon `company_settings`; KV settings cache | Filters by `identity.orgId`; admin-only | Built: `list_company_members`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member` and `remove_member`; the role comes from the context resolved on this request, and settings live in Neon behind RLS with the KV key `org:<orgId>:settings` | A members list that ignores the company, or an admin check read from the token |
| **Resources** | None registered today | The notes resource example ended when data moved to Neon; no `registerResource` call remains | If a resource is added: the URI is a lookup key only; identity comes from the request, never from the URI, and the result is marked `cacheScope: "private"` | A resource URI that encodes a company and is trusted, or a shared cache answering across companies |
| **Prompts** | None registered today | No `registerPrompt` call remains | If a prompt is added: rendered per request with data resolved under the caller's tenant; nothing company-specific baked into a shared template | A prompt that embeds one company's data in a cached response |
| Tool text and `structuredContent` | Rows and customer PII go into the model's context | Returned only for the verified company | Keep responses small (pagination, summaries); never add another company's rows "for context" | Secret or cross-company data entering a model's context and being echoed |

### 7.3 Data access and stores

| Place | Company data it touches | Today | Plan | If it goes wrong |
| --- | --- | --- | --- | --- |
| Query modules (`sales-queries.ts`, `order-queries.ts`, `order-commands.ts`) | Every business table | Every statement takes `orgId` as `$1`; composite `(org_id, id)` joins | Keep both locks: explicit `org_id` **and** RLS; add the query check that fails a business query with no `org_id` | A query that relies on RLS alone (correct rows, but the query check should still fail — 19.12) |
| `forTenant` (`src/database.ts`) | Sets `app.tenant_id` | One transaction, `set_config(..., true)`, commit/rollback clears it | Built: kept unchanged as the inner half of the router; never set at session level | A setting left on a pooled connection showing the previous company's rows (19.9) |
| Hyperdrive bindings | The shared database, and each dedicated database | One `HYPERDRIVE` binding, query caching off | Built: `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE`, caching off for both | Query caching handing one company's cached rows to another |
| `tenants` table (new) | Which database each company uses | Does not exist | Built: `org_id`, `tier`, `database_key`; RLS; read in the tenant transaction (no KV cache yet) | A wrong tier sends a company to the shared database, where RLS still limits it to its own (empty) rows — fail visibly, not silently |
| Workers KV | Per-company settings cache | No KV binding today | Built: `learn_mcp_step_07_settings`, key `org:<orgId>:settings` with a 60-second TTL, written after a database read and deleted after an update; a failed delete only risks a minute of staleness | A key without the company prefix serving one company's settings to another |
| Logs and errors | Company, user, tool, outcome | Generic messages only; no tenant fields; no tokens or rows | Add `orgId`, `userId`, `requestId`, tool and duration to each tool log; never tokens, inputs or result rows (18.12, rule 6; step 17 adds traces) | A log line that either leaks data or cannot tell which company was affected |
| Tool errors | Whether a row exists in another company | "Not found" is identical for missing and other-company rows | Keep identical replies; keep the 403 messages role-based, not company-based (19.10) | An error that reveals another company's order exists |
| Operator scripts (`scripts/migrate.ts`, `migrate-all.ts`, `seed-demo-company.ts`, `check-connector-role.ts`, `tenant-query-check.ts`) | Owner access to every row | `MIGRATION_ORG_ID` sets the company; migration and seed run as the owner | Built: `npm run migrate:all` applies pending files to the shared and enterprise databases, then fails if their ledgers differ; the owner role stays out of the Worker | An owner-run script that forgets the company setting sees nothing (FORCE RLS) or writes to the wrong one |
| Test fixtures (`test/support.ts`, `test/database/`) | Two test companies, D1 memberships | D1 tests already cover removal, demotion and wrong-company tokens; DB tests cover the RLS matrix | Add `test/tenancy/` with one shared and one dedicated company and every route in section 12 | A suite that only tests the happy company proves nothing (19.12) |

### 7.4 Not present yet, but must carry the company when added

These are later steps; listing them now fixes the rule before the code exists.

- **Durable Objects** (step 11): object name from `tenantObjectName(ctx)`, for
  example `org:<orgId>:user:<userId>` or `org:<orgId>`, never from tool input.
- **Queues** (step 12): every message carries `TenantEnvelope`
  `{ orgId, userId, requestId }`; the consumer re-checks membership before
  acting.
- **Workflows, tasks, events** (steps 13 to 15): same envelope; the handler
  re-checks the user's current role before each consequential action.
- **Rate limits and quotas** (step 11): counted per company, with a smaller
  per-person limit inside (18.12, rule 5).
- **Confirmations** (steps 16 and 20): `requestState` sealed and bound to
  company and user, so a retry from anyone else is refused.
- **Billing** (step 20): plans and usage counted per company.
- **Audit log** (step 16): company, user, action, outcome; no rows or secrets.

## 8. The tenant context contract

One value, resolved once per request, before any handler is created:

```ts
type TenantContext = {
  orgId: string;   // from the verified token's org_id claim
  userId: string;  // from the verified token's sub claim
  role: string;    // re-read from D1 membership on this request
  requestId: string; // for logs, envelopes and confirmations
};
```

The database tier is not in the context. `withTenantDatabase` resolves it; no
handler can branch on it.

Rules:

- The company comes only from the token, and only after the token is verified.
  Never from a tool argument, a header, the URL, a resource URI, a cursor, or
  the model's words (18.10).
- Membership and role are re-checked against D1 on every request, so a removal
  or demotion takes effect on the next call (18.14).
- No tool, resource or prompt takes a company or user ID as input.
- There is no switch-company tool. A different company means a different
  connection and a new token.
- Every handler receives the context as an argument; nothing reads `env` for a
  company, and nothing keeps it in module scope.

## 9. Helpers and names

| Helper | Purpose | Example |
| --- | --- | --- |
| `tenantKey(ctx, ...parts)` | Every KV key | `org:org_123:settings` |
| `tenantObjectName(ctx)` | Every Durable Object name | `org:org_123:user:user_9` |
| `TenantEnvelope` | Queue messages, Workflow params, tasks, events | `{ orgId, userId, requestId }` |
| `withTenantDatabase(env, ctx, fn)` | The only place that picks shared or dedicated | Passes a client already set to the company |
| `forTenant(client, ctx, fn)` | Existing step 6 helper: one transaction, company set, cleared on commit | Kept as the inner half of the router |

## 10. What this step changes

Built in Tasks 3 to 6:

- `src/tenant.ts` (new): the context type, resolution, and the helpers above.
- `src/identity.ts`: removed; `src/tenant.ts` replaces it, so there is one way to
  resolve a caller.
- `src/database.ts`: `forTenant` stays the inner transaction helper; the
  shared-only stub is gone.
- `src/tenant-router.ts` (new): the `tenants` lookup, the binding allowlist and
  `withTenantDatabase`. This is now the only module that picks a database.
- `src/index.ts`: resolves the tenant once, then passes the context and the
  request's Better Auth instance to every registration function.
- `src/company-settings.ts` (new): the settings schema, Neon read/write
  statements and the tenant-scoped KV cache helpers.
- `src/company.ts` (new): `list_my_companies`, `list_company_members`,
  `get_company_settings`, `update_company_settings`, `invite_member` and
  `remove_member`.
- `db/migrations/009_tenants.sql` (new): `tenants` table + RLS policy, connector
  read-only.
- `db/migrations/010_company_settings.sql` (new): `company_settings` table + RLS
  policy, connector read/insert/update but no delete.
- `wrangler.jsonc`: a second `HYPERDRIVE_ENTERPRISE` binding and a KV binding for
  the settings cache, both with placeholder ids until the real resources exist.
- `scripts/migrate-all.ts` (new): `npm run migrate:all` applies pending numbered
  migrations to the shared and enterprise databases and compares the ledgers.
- `src/sales.ts`: accepts `TenantContext` and calls `withTenantDatabase`.
- `src/company-selection.ts` (new): reads the chosen company from the session at
  consent and from the grant's reference id at token issue, re-checking the
  membership in D1 each time.
- `src/pages.ts`: `/choose-company` lists only the person's memberships and
  requires a choice, writes it with `organization/set-active`, then resumes the
  flow. `/consent` is unchanged.
- `src/auth.ts`: the company picker is wired through `postLogin`, and
  `customAccessTokenClaims` seals the grant's company; the one-company refusal in
  `beforeAcceptInvitation` is gone and `invite_member` may invite an existing
  account.
- `better-auth_migrations/2026-12-08_multi_company_membership.sql` (new): drops the
  unique one-company index; the original migration stays in history.
- `test/company-selection.test.ts` (new): proves the picker's rules fail closed.
- `test/tenancy/` (new): the cross-tenant suite. `isolation.worker.test.ts`
  covers the request boundary, D1 company tools and KV; `isolation.node.test.ts`
  runs two real databases (shared and dedicated) in Docker and drives all twelve
  tool handlers, raw RLS queries and the settings cache.

Still planned:

- `src/sales.ts`: bind and version the order cursor to the company and user.
- Live-server checks: repeat the suite's two-company checks against the deployed
  Worker and the real Neon branches, which the local suite cannot replace.

## 11. Out of scope for this step

- No automation for creating a Neon project per customer (manual at this size;
  Neon's API is the documented path when it is needed).
- No email sending. `invite_member` (and the `/company` page) returns a private
  acceptance link; nothing is mailed. Acceptance is refused unless the signed-in
  account's email matches the invitation exactly. Because this step has no email
  verification, the server cannot prove the person owns that mailbox: anyone who
  has the link and can sign in with that address can join. Admins must share the
  link privately, and a real deployment should add verified email or a
  single-use link before treating it as proof of identity.
- No in-chat company switching: changing company means reconnecting and choosing
  another one.
- No separate Neon project for the enterprise demo: it is a second database in
  the existing project and shares its restore history (section 5).
- No per-company custom domains.
- No billing, rate limits, queues or Durable Objects yet; section 7.4 fixes the
  rules they will follow.

## 12. Acceptance checks (planned, to be recorded with results)

The cross-tenant suite uses two companies: **A** on the shared tier and **B** on
the dedicated tier. Each attempt must fail, and the failure must be the clear,
non-revealing one.

**Task 3 result (2026-12-06):** the tenant module and request-level tests pass
for a removed member's token (403 before any tool runs), a demoted admin calling
`list_company_members` (403 on the next call), and a company or user ID passed
as a tool argument (ignored; the token's company is used). The cross-tenant
database checks, the dedicated tier and the cursor checks are still to come.

**Task 4 result (2026-12-06):** the router and the migration fan-out pass against
two real PostgreSQL databases in the test container. A shared-tier company (and
one with no `tenants` row) reads from the shared database; a `dedicated` company
reads the same rows from its own database; the shared database holds none of that
company's rows. An unknown `database_key` stops the call, and a hand-written row
that contradicts itself (`shared` + a dedicated key) is rejected by the table.
`npm run migrate:all` applies pending files to both and fails when the ledgers
differ. The tier never reaches a handler: `TenantContext` has no `tier` field and
no tool imports a binding.

**Task 5 result (2026-12-06):** the company tools pass in the Workers runtime
(49 worker tests) and against two real PostgreSQL databases (27 database tests).
A member is refused with a clear `Forbidden (403)` on `list_company_members`,
`update_company_settings`, `invite_member` and `remove_member`, before any row is
written. `list_my_companies` returns exactly the caller's membership and marks
the company this connection speaks for. An invitation is written through Better
Auth's adapter with the member role and a 48-hour expiry; a second call reuses the
pending invitation, the invitee's sign-up skips the personal company, and the
existing acceptance page joins them to the company. A removed member's still-valid
token is refused on the next request (403). Settings are read from
`org:<orgId>:settings` when present, so a cached answer needs no database read;
the key is per company, the update clears it, and a failed clear only leaves one
minute of staleness. The database tests prove partial upserts keep omitted
fields, the connector sees only its own settings row, a write for another company
fails `WITH CHECK`, and an update for another company affects zero rows. The
query check includes `public.company_settings` and still passes.

**Company picker result (2026-12-08):** `test/company-selection.test.ts` (6
Workers-runtime tests) proves the rules the picker depends on. A user with two
memberships resolves each company and its current role; another person's company
and a company that does not exist resolve to nothing; consent with no choice or a
foreign company is refused (never defaulted); a token reference names its company
and a foreign or missing reference is refused; and removing one membership leaves
the other working while the removed company is refused at issuance. The last test
drives the picker's own calls through the Worker: `organization/set-active`
writes the chosen company to the session (`activeOrganizationId`), refuses a
company the person does not belong to, and `companyForConsent` then accepts the
choice. The invitation tests were rewritten for the new rule: accepting a second
invitation adds a membership and leaves the first untouched, and one company's
admin can invite another company's member without learning or changing anything
about that membership.

**Deployed-server check (2026-12-08):** the Worker
`learn-mcp-step-07.mariyamasif.workers.dev` was deployed with the real D1, KV and
two Hyperdrive bindings. A scripted OAuth probe then signed up two accounts,
invited the second into the first company through Better Auth's
`organization/invite-member`, accepted it, and made **two connections as the
second person**, choosing a different company each time. Both connections were
sent to `/choose-company` (no loop), `organization/set-active` accepted the
choice, and each access token carried the chosen company as `org_id`.
`list_my_companies` reported that company as `current` on each connection, and
`list_orders` / `get_company_settings` reached the production shared Neon
database through Hyperdrive with row-level security. The probe accounts and
their OAuth clients were deleted afterwards, so the deployed D1 is empty and
ready for the demo identities. The Worker was then redeployed with the
account-page sign-out control (version `d0ed81dc-2ce9-41a6-9bb0-3723c204eaa2`).
The dedicated tier's `tenants` row and enterprise seed were added for the manual
demo below; `DEMO.md` carries the check, the seed and the demo script.

**Manual deployed demo (2026-12-09):** two real companies were created on the
deployed server, with one person invited into the other: Ayesha Khan's company
(shared) and Bilal Abbas's company (dedicated, promoted by one `tenants` row).
Claude connected as Ayesha (admin, shared) and ChatGPT as Bilal (member of
Ayesha's company, admin of his own). `list_my_companies` showed one company for
Ayesha and two for Bilal with the current one marked; `list_orders` returned only
each company's own rows (`NW-1001`–`NW-1003`, 1,663.50 together; `PS-9001`–
`PS-9002`, 2,653.50); `update_company_settings` was refused for the member and
allowed for the admin; a settings read after the refusal still showed the old
values; asking for the other company's order returned no match in both
directions, including when the person administered that other company; and the
picker appeared on every fresh authorization, listed both companies, accepted
each in turn and did not loop. `wrangler tail` logged `shared`/`shared`/
`HYPERDRIVE` for Ayesha's company and `dedicated`/`enterprise`/
`HYPERDRIVE_ENTERPRISE` for Bilal's. At rest, `neondb` held Ayesha's three orders
and her `PKR`/July settings row and zero rows for Bilal's company; the
enterprise database held Bilal's two orders and his `EUR`/July/7500.00 row and
zero for Ayesha's; `public.tenants` held exactly one row, Bilal's. The clients
paraphrased the tool's 403 instead of printing it, so the refusal was confirmed
by the unchanged settings rather than by the wording.

**Cross-tenant suite result (2026-12-08):** `test/tenancy/` runs with
`npm test`. The full run is **66 Workers-runtime tests and 45 database tests (111 total)**, all passing; the suite contributes 10 worker tests and 18 database tests, and the picker adds 6 worker tests, with one page test pinning the account page's sign-out control. Company **A** is on the shared tier and
company **B** is on the dedicated tier. Both companies' rows are seeded in
**both** test databases, so a routing mistake still meets row-level security.

*Workers runtime (`isolation.worker.test.ts`):*

- All twelve tools are enumerated. None accepts `orgId`, `org_id`,
  `organizationId`, `organization_id`, `userId`, `user_id`, `companyId`,
  `company_id`, `tenantId`, `tenant_id` or `sql`.
- The server publishes **no resources and no prompts** at this step: both lists
  are empty (or the method is absent), and a guessed `note://<uuid>` read and a
  guessed `summarize_notes` prompt are refused without resolving a tenant. The
  old `stockroom:notes:` KV prefix is absent.
- `list_my_companies` returns exactly A's membership; B's company never appears.
- B's company and user IDs passed beside `list_company_members` are ignored; the
  result contains only A's two people.
- `get_company_settings` returns A's cached `AAA` values for A and B's `BBB`
  values for B, even when the other company's key is present. Clearing A's entry
  leaves B's entry intact.
- A member gets `Forbidden (403)` on all four admin tools.
- B's admin can list only B's people, cannot remove A's member
  (`No member of this company`), and inviting A's member writes one invitation in
  B only, naming neither A's company nor the invitee's other membership. A's
  membership and B's rows are unchanged.
- A token for A's user claiming B is refused with **403** on `tools/list` and
  `tools/call`; a token with no company is refused with 403; a token for another
  audience is refused with 401 before the tenant check.
- After A's admin removes A's member, that member's next `tools/list` and
  `tools/call` are refused with **403**, while B's connection still works and
  B's membership is untouched.

*Two real databases (`isolation.node.test.ts`, Docker PostgreSQL 17):*

- The router sends A to `shared` and B to `dedicated` / `enterprise`.
- With the `WHERE` clause removed, `public.orders` returns only A's order for A
  and only B's two orders for B. The same holds in the **other** database: A's
  context in the enterprise database sees only A, and B's context in the shared
  database sees only B. `customers`, `categories`, `products`, `orders`,
  `order_items`, `company_settings` and `staging.flat_sales` each return only
  the caller's `org_id`.
- A guessed B order ID, B order number or B `org_id` returns **0 rows** for A,
  identical to a value that exists nowhere. B's own context resolves its order,
  and B guessing A's ID also returns 0.
- A, then B, then A again run on **one reused connection**; each transaction sees
  only its own company's orders, so the transaction-local setting does not
  survive the commit.
- The `tenants` registry returns no row for A and exactly B's own routing row
  for B.
- Every sales tool is driven through its real handler: `describe_schema` (schema
  only), all ten `answer_business_question` enum values, all three
  `get_sales_summary` groupings, all ten `compare_designs` questions, and
  `list_orders` with B's customer name, email and product as filters and with a
  cursor forged from B's order. None returns a B marker for A (or an A marker
  for B).
- `create_order` with B's customer email, B's product name or the reverse
  returns the same clear `No matching customer` / `No matching product` error as
  a nonexistent value, and A's order count is unchanged.
- `get_company_settings` / `update_company_settings` read and write only the
  caller's row (`AAA`/`BBB` → `CCC` for A, B still `BBB`). KV keys are
  `org:tenancy-a:settings` and `org:tenancy-b:settings`; an unprefixed
  `settings` key and the other company's key are never read.
- Two companies' `list_orders` and `get_company_settings` calls run concurrently
  and each answer holds only its own company's data.

**Limits this suite records rather than hides:**

- The order cursor is still not bound to a company or user (section 12). A
  forged B cursor cannot switch tenant, because the query is tenant-scoped, but
  another user in A could still replay A's cursor. Binding and signing it is
  planned.
- There are no resources or prompts to test at this step; the resource/prompt
  item is an absence test. A future resource must be registered with `ctx` and
  added here.
- The Workers half cannot reach PostgreSQL, so the settings **database refill**
  path is tested only in the Node half; cached reads are tested in both.
- The suite uses two databases in one local PostgreSQL container, not two Neon
  branches. The deployed Worker against the real branches still needs its own
  pass.
- Consent, the full two-token flow per person and the per-request log contents
  are only partly covered: the picker's database rules are tested, but the
  browser flow through `/choose-company` is exercised by the deployed demo, not by
  a test. Docker Desktop must be running for `npm test`.

**Known limits at this point:** the picker keeps the choice in the OAuth grant's
reference id, so it is only as strong as the session that made it; a person with
the session cookie can choose any of *their own* companies, and no other. The KV
namespace and the two Hyperdrive config ids are in `wrangler.jsonc`; the database
half simulates KV in memory and the Worker half uses Miniflare's KV. A deploy
still needs the production migrations, the remote D1 schema (including
`2026-12-08_multi_company_membership.sql`) and the Worker secret from the setup
guide. The router logs one `tenant.route` line per data call with `orgId`, tier
and database key so an operator can prove which database served a company; it does
not log the user id yet.

The Neon enterprise database and its Hyperdrive config exist, but this suite
does not prove the deployed Worker: it runs against a local PostgreSQL container
and Miniflare. Repeat the two-company checks against the real branches before
calling the step deployed.

- [x] A guessed order ID from B, through `list_orders` / raw query → 0 rows;
      identical to an ID that exists nowhere. *(database suite, 2026-12-08;
      deployed demo, 2026-12-09: `PS-9001` was not found in Ayesha's company and
      `NW-1001` was not found in Bilal's, in both directions)*
- [x] A guessed customer email in `create_order` that belongs to B → the same
      validation error as a nonexistent customer. *(database suite)*
- [x] A resource URI (if any) that names B's data → refused; identity is not read
      from the URI. *(no resources/prompts exist at this step; guessed
      `note://<uuid>` and `summarize_notes` are refused)*
- [x] A KV key without the tenant prefix, or with B's prefix, read with A's
      context → refused or empty; keys are always built by `tenantKey`.
      *(both suites)*
- [x] A tool query with its `org_id` predicate removed → RLS still returns 0
      rows (this is the planted bug from 19.12, bug 3, and it must also fail the
      query check, because RLS alone is not proof). *(database suite; the query
      check also passes)*
- [x] A token for A used to call a tool after A's membership is removed → 403 on
      the next call. *(Workers suite)*
- [x] A demoted admin calling an admin-only tool → 403. *(existing
      `sales-tools.test.ts`, 2026-12-06)*
- [x] A token whose `org_id` names B, for a user who is not a member of B → 403.
      *(Workers suite, plus a no-company token)*
- [ ] A cursor issued to A replayed with B's token, and with another user in A →
      refused with "start again". **Still open:** a B cursor cannot switch tenant
      (tested), but the cursor is not yet bound or signed.
- [x] Two companies' calls interleaved on one pooled connection → each answer
      holds only its own company's rows (19.12, group 3). *(database suite: A,
      B, A again on one client, plus concurrent A/B tool calls)*
- [ ] Every tool call's log line names the company and user, and holds no token,
      no inputs and no result rows. *(The router's `tenant.route` line names the
      company, tier and database; the user id and tool name are not added yet.)*
- [ ] A company with no data gets the clear "no data" message, not an empty
      result that looks like "no orders" (18.12, rule 7).
- [x] A person who belongs to A and B gets a token for A in one connection and a
      different token for B in another; neither connection returns the other's
      rows. *(company-selection tests; deployed demo, 2026-12-09: Bilal held one
      connection to Ayesha's company and, after reconnecting, one to his own, and
      each returned only its own orders and settings)*
- [x] Consent with no company selected is refused, and a choice for a company the
      person is not a member of is refused; no default company is used.
      *(company-selection tests)*
- [x] A token issued for a company the person later left is refused on the next
      request, even though the person still belongs to another company.
      *(company-selection tests refuse issuance, and the Workers suite refuses
      the stale token per request)*
- [x] A second membership for one user can be created after the unique index is
      dropped, and the first membership is unchanged. *(auth test and Workers
      suite; each connection still uses only its own company's rows)*
- [x] `list_my_companies` returns exactly the caller's companies and nothing else.
      *(Workers suite)*

## 13. Open questions

Closed on 2026-12-06: several companies per person, with an explicit choice at
consent (section 5); the enterprise demo as a second database in the existing
project, sharing its restore history (section 5); the `tenants` record in the
shared Neon database (section 6); and the shared-only tier stub for Task 3
(section 6).

Closed on 2026-12-08: **1. How the consent choice reaches token issuance** — the
grant's `referenceId` (section 5). **2. A personal company at sign-up** — kept:
every new account has at least one company to choose, and the empty state remains
for a person whose only membership was removed.

Still open:

1. **Cursor format.** A versioned, HMAC-signed cursor (which needs a secret) or a
   server-side store. Needed before the cursor work in prompt 8.
2. **Settings cache staleness.** KV can serve a stale read for up to a minute;
   decide whether settings reads tolerate that or read Neon directly.

## 14. References

- Book: [18.9 How does one connector serve many companies?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/)
- Book: [18.10 Which company is this request for?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)
- Book: [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)
- Book: [18.14 How does a company come in, change and leave?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)
- Book: [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)
- Book: [19.9 What if the last call's company is still set?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)
- Book: [19.10 What can still leak when the rows are safe?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/)
- Book: [19.11 How does each company keep its own rules and data?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/)
- Book: [19.12 How do you prove the data stays apart?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/)
- Neon: [Multitenancy](https://neon.com/docs/guides/multitenancy)
- PostgreSQL: [Row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [Schemas](https://www.postgresql.org/docs/current/ddl-schemas.html)
- Cloudflare: [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/)
- Better Auth: [Organization plugin](https://better-auth.com/docs/plugins/organization)
