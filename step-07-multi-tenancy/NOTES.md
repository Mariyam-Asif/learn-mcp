MCP server endpoint: https://learn-mcp-step-07.mariyamasif.workers.dev/mcp

## Step 07 plan

### What I'm building

One Stockroom server that serves many distributor companies from shared tables, and one large retailer that insists on its own database and its own sign-in, with no company ever able to see another's data.

### How I'll know it's done

- `npm test` is green: **66 Workers-runtime tests and 45 database tests (111 total)**, with `npm run typecheck`, `npm run check:tenant-queries` and `npm run check:role` clean.
- The cross-tenant suite in `test/tenancy/` is green: **10 Workers-runtime tests and 18 database tests**. Every attempt by company A to reach company B must fail, and fail with a clear, non-revealing error.
- On the **deployed** server, as a real client: a member is refused every admin tool, an admin is allowed, a person in two companies reconnects and picks each company in turn, and a connection cannot reach the other company's order — including when that person administers the other company.
- The figures match the source data: Ayesha's company returns `NW-1001` 561.00, `NW-1002` 420.00 and `NW-1003` 682.50 (1,663.50 together); Bilal's returns `PS-9001` 1,032.00 and `PS-9002` 1,621.50 (2,653.50 together).
- Each company's rows, settings and routing live on one side only: on `neondb`, 3 orders for Ayesha's company and 0 for Bilal's; on `stockroom_enterprise`, 0 and 2; exactly one `tenants` row, for Bilal's company; one `company_settings` row per database, for its own company.
- What I keep as proof: the test output, `TENANCY.md` section 12, `DEMO.md`, the `tenant.route` lines from `wrangler tail`, the Neon query results, and the two screenshots I save here as `claude.png` and `chatgpt.png`.
- Grade target: 9.5 out of 10, but any failed check means not done.

**Result (2026-12-09):** every check above passed, locally and on the deployed server. The full run is 111 tests; the deployed demo used two real companies, one per tier, and the at-rest queries returned 3|0 and 0|2 with one settings row per database. The evidence, including the picker and refusal results, is recorded in `TENANCY.md` section 12, with the repeatable script in `DEMO.md`.

### What the AI may do

- **Without asking:** read files, edit files in this step's folder, run the checks.
- **Ask me first:** install anything, change a database, publish anything (including `wrangler deploy`), anything that costs money.
- **Never:** commit or push, show or copy passwords and keys, touch another step's folder.
- **Stop and tell me if:** a check fails twice in a row, or a change touches sign-in, money or another company's data.

### The plan

1. **Resolve the tenant once per request.** A `TenantContext` carries `{ orgId, userId, role }`, built only from the verified access token's `org_id` and `sub`, with the membership and current role re-read from D1 every time. No tool takes a company or user id as input, and the context has no `tier` field, so handlers cannot branch on isolation.
2. **Write the registry.** `public.tenants` (`009_tenants.sql`) holds one row per promoted company with `tier` (`shared`/`dedicated`) and an allowlisted `database_key`. A company with no row is shared, which keeps every new sign-up working without an operator step.
3. **Route in one place.** `src/tenant-router.ts` reads the registry inside the caller's transaction (so RLS returns at most their own row), maps `database_key` to a fixed Hyperdrive binding, and logs one `tenant.route` line per data call with `orgId`, `tier`, `databaseKey` and `binding`. A key the deployment does not know throws rather than guessing; a hand-written row that contradicts itself is rejected by the table and by the router.
4. **Keep one schema everywhere.** `npm run migrate:all` applies the same numbered files to the shared and every dedicated database and fails when the ledgers differ. Migrations run as the owner; the Worker and Hyperdrive use `stockroom_connector`, which is not a member of `neon_superuser` and therefore cannot bypass RLS.
5. **Give each company its settings.** `010_company_settings.sql` stores currency, fiscal year start month and sales threshold with forced RLS. Reads and writes go through the router; the KV cache uses `org:<orgId>:settings`, so one company's answer can never be served to another, and an update clears the key.
6. **Build the company tools.** `list_my_companies` lists only the caller's memberships and marks the current one; `get_company_settings` returns that company's row or documented defaults; `update_company_settings`, `list_company_members`, `invite_member` and `remove_member` are admin-only and return `Forbidden (403): …` before writing anything. Invitations go through Better Auth's database adapter, no email is sent, and the private `/accept-invitation?id=…` link only works for a signed-in account whose email matches.
7. **Allow several companies per person without weakening the token.** A person may now belong to more than one company (the one-company unique index is dropped by `better-auth_migrations/2026-12-08_multi_company_membership.sql`, with the original migration kept in history). `organizationLimit: 1` stays: it limits how many companies a person can *create*, not how many they may belong to.
8. **Make the choice explicit on every connection.** `postLogin` sends a fresh authorization to `/choose-company`, which lists only the person's memberships and requires a choice; the choice is written to the session with Better Auth's permission-checked `organization/set-active` and then travels as the OAuth grant's `referenceId`. `customAccessTokenClaims` re-checks that reference against D1 and seals it as `org_id`; the session's `activeOrganizationId` is only the picker's scratch field. A missing, stale or foreign choice refuses the token instead of defaulting.
9. **Prove isolation, then deploy and test in the clients.** The cross-tenant suite (below) runs in CI; then the deployed Worker is exercised end to end against two real companies, one per tier, with `wrangler tail` and Neon queries as the evidence.

**The cross-tenant suite (`test/tenancy/`).** Two companies are used throughout: **A** on the shared tier and **B** on the dedicated one, both seeded in **both** databases so a routing mistake still meets row-level security instead of passing by accident. `support.ts` starts a throwaway PostgreSQL 17 container (Docker), applies the migrations and mints real access tokens; nothing is mocked at the database boundary.

- `isolation.worker.test.ts` (10 tests, Workers runtime): all twelve tools are enumerated and none accepts `orgId`, `organizationId`, `userId`, `companyId`, `tenantId` or `sql`; the server publishes no resources or prompts, and a guessed `note://…` and a guessed prompt are refused; `list_my_companies` shows only A; company and user ids sent beside a tool call are ignored; settings caching stays inside the caller's company; a member gets a clear 403 on all four admin tools; B's admin can list, invite and remove only inside B; a token switched to a company the person does not belong to is refused at `tools/list` and `tools/call`; a removed member's next call is refused while their other company still works; a token minted for another resource is refused with 401 before the tenant check.
- `isolation.node.test.ts` (18 tests, two real databases): routing sends A to `shared` and B to `dedicated`/`enterprise`; with every `WHERE` clause removed, `customers`, `categories`, `products`, `orders`, `order_items`, `company_settings` and `staging.flat_sales` still return only the caller's `org_id`; a guessed order id, order number or `org_id` from B returns zero rows for A and looks the same as a value that exists nowhere; the `tenants` registry returns only the caller's own row; A, then B, then A again on one reused connection each see only their own company, proving the transaction-local setting does not survive a commit; the real handlers for `list_orders`, `create_order`, `answer_business_question`, `get_sales_summary`, `compare_designs`, `describe_schema` and the settings tools are driven and return only the caller's company's rows, with the other company's customer, product and order refused; tenant keys are distinct and an unprefixed or foreign KV key is never read; two companies' concurrent answers stay apart.

The suite runs with `npm test`, so a regression fails the step rather than being found later by a client.

### Problems and fixes

I built this step with the coding agent in OpenCode (**DeepSeek V4.1 Flash Free**) and used **Claude** and **ChatGPT** as the clients under test. What failed, and what fixed it:

- **A second company could not be added.** The step 4 schema had a unique index on `member.userId`, so accepting a second invitation collided. Fixed with a new migration (`2026-12-08_multi_company_membership.sql`) that drops only that index; the original migration stays in history so a fresh database still applies both in order.
- **The picker's choice could not reach the token.** Consent had no field for it. Fixed by carrying the chosen company as the OAuth grant's `referenceId` (`postLogin.consentReferenceId`) and re-checking it in `customAccessTokenClaims`; `activeOrganizationId` is never trusted on the tool path.
- **The picker could loop once deployed.** A continuation would resume with no company and be sent back to the picker. Fixed by refusing to continue unless the session names a company the person still belongs to; the deployed probe then showed `/choose-company` once per authorization, not repeatedly.
- **The first deployed OAuth probe was rejected.** Exact error: `invalid_redirect_uri` / "web clients require https redirect URIs on non-loopback hosts: http://127.0.0.1:5555/callback". Fixed by registering a native client on a `localhost` redirect. The probe then hit two protocol errors — missing envelope keys (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities`) and missing `Mcp-Method` / `Mcp-Name` headers — both fixed by sending what the 2026-07-28 transport requires.
- **`wrangler d1 execute --command` on Windows split the SQL.** It read `WHERE`, `email`, `LIKE`… as separate arguments. Fixed by writing the statements to a `.sql` file and using `--file`.
- **The production Neon branch could not be migrated from this machine.** No owner connection string is kept here (deliberately), and `neonctl` was not signed in. Fixed by verifying and seeding through the Neon SQL editor instead: both databases already had `001`–`010` in `schema_migrations`, and owner inserts with an explicit `org_id` bypass RLS, so `migrate:all` was not needed. The `migrate:all` fallback is documented in `DEMO.md` for a database that is behind.
- **The dedicated demo had no routing row.** Fixed by inserting one `tenants` row for Bilal's company (`dedicated` / `enterprise`) and seeding that company's orders in `stockroom_enterprise`, not in `neondb`.
- **A routing line was missing after a settings read.** `get_company_settings` answered from `org:<orgId>:settings` and said `cached: true`; the cache lives for up to 60 seconds. Fixed by using `list_orders` whenever I wanted a fresh `tenant.route` line, and by noting the caveat in `DEMO.md`.
- **The member's refusal looked like advice, not an error.** ChatGPT paraphrased the tool's `Forbidden (403)` into an explanation. I checked the real outcome instead of the wording: re-reading the settings still showed `USD`, so the server had refused before any write.

### Done by hand or skipped

- **By hand:** creating the two accounts (Bilal first, because an account created through an invitation skips its personal company), sending and accepting the invitation, signing in and out between the two people, adding and re-adding both connectors, running every client prompt, and the Neon verification and seeding. The Neon work is by hand on purpose: production owner credentials stay off this machine, and the SQL editor is the owner.
- **By hand, in GitHub Desktop:** reviewing, committing, tagging `step-07-done` and pushing. The AI never commits or pushes.
- **Still to do by hand:** saving `claude.png` and `chatgpt.png` into this folder from the client pass.
- **Skipped:** per-company single sign-on (optional prompt 6) — the step's required core does not need it, and SSO would add a provider to configure without proving anything about isolation; a dedicated **Neon project** for the enterprise company — a second database in the same branch proves the routing and the separate schema, and a project per customer is a cost decision recorded in `TENANCY.md` section 11; automated evals — they arrive in step 17; and a second-model review of this step was not part of this pass.
- **Skipped by design:** sending invitation email. Better Auth's link is returned to the inviter and shared privately; the limit is written down in `TENANCY.md`.
