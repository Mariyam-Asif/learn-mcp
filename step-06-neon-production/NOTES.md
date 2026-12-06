Live `/mcp` URL: https://learn-mcp-step-06.mariyamasif.workers.dev/mcp

## Step 06 plan

### What I'm building
Stockroom needs staff to page through orders, summarize sales and create orders while each company’s data stays private.

### How I'll know it's done
- `npm run typecheck`: passed.
- `npm run check:tenant-queries`: passed.
- `npm run test:worker`: 27/27 passed.
- `npm run test:db`: 19/19 passed after Docker Desktop started.
- The database suite exercises multiple organizations, all business and staging tables, the planted RLS-policy and missing-tenant-context cases, and the query-level org filter check.
- Claude and ChatGPT can page orders, summarize sales, create a valid order and reject an invalid product without creating an order.
- Local `npm run dev` can call a database tool through the `HYPERDRIVE` binding and its local connection string.
- Proof: test results, MCP client results and the Cloudflare Hyperdrive activity metrics recorded below.

### What the AI may do
- Without asking: read files, edit files in this step's folder, run the checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money.
- Never: commit or push, show or copy passwords and keys, or touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money or another company's data.

### The plan
1. Use the Step 05 schema and Step 06 migrations to build tenant-scoped sales tools on Neon.
2. Use Hyperdrive for Worker database access, with query caching off, and set the verified company inside each transaction through `forTenant`.
3. Force row-level security on all business and staging tables. Add the data matrix, planted-policy check, tenant-query check and role/object privilege checks.
4. Add paginated order listing, sales summaries and transactional order creation with catalog prices.
5. Verify production and local behavior, then test with Claude, ChatGPT and MCP Inspector.

### Problems and fixes
- I used OpenCode for the earlier work and switched to Codex for the local test work. Claude and ChatGPT were the MCP clients; exact model versions were not recorded.
- The first database test run skipped all 19 database tests because Docker could not start. After Docker Desktop was running, I reran the suite: 19/19 passed.
- Seeding first failed with `The normalized demo company is incomplete. Apply all migrations first.` I applied the remaining approved migration before seeding.
- Seeding then failed with `invalid input syntax for type numeric: "18.50; 6.25"`. The flat source stores multiple prices as semicolon-delimited text; the seed script now preserves that text and casts individual values after splitting.
- PowerShell initially joined separate commands and parsed `1if` as the value for `Select-Object -First`. I reran them as one-line commands separated with semicolons.
- Wrangler once showed repeated `Starting tunnel` / `Closing tunnel` messages and shut down. I restarted it in a fresh terminal; it reached the local ready URL and I completed the local sign-in and Inspector check.
- Claude initially received a summary-only response for `list_orders`, then later returned the rows. Its first pagination report said 29 orders and 15 calls before correcting itself to 23 orders across 12 pages. ChatGPT returned 23 orders across 12 pages.
- Both clients returned 12 monthly sales rows. Their arithmetic summaries did not always match: the monthly values add to 7,589.95 across 21 orders; January was highest at 932.75 and October lowest at 220.15. I use the returned rows as the source, not a client’s inconsistent calculated total.
- Claude and ChatGPT each created a pending order for 2 Organic Apples at 2.80 per item (SO-2026-0085 and SO-2026-0086, total 5.60 each). The nonexistent-product request returned the recoverable validation error and did not create an order.

### Done by hand or skipped
- I applied migration 008 to the approved Neon `step-06` production branch, verified all eight migrations in the ledger, and deployed only `learn-mcp-step-06`. No Step 05 database was changed; I did not commit or push.
- I seeded the signed-in production company and, for local testing, a separate local organization on `step-06-dev`.
- In local development, MCP Inspector successfully called a read-only sales tool through the Worker’s `HYPERDRIVE` binding. Wrangler used the local connection string to connect directly to Neon; this verified local binding behavior, not Cloudflare’s remote pool or cache.
- In Cloudflare Hyperdrive activity, I observed query count increase from 94 to 163 after tool calls, 33.3 kB uncached result bytes, 0 cached result bytes, 26 ms query latency, 0 ms connection latency, 5 open connections and 0 waiting clients. These are observed activity metrics, not a per-call trace.
