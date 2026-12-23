# Verification: Step 17 Testing and observability, 2026-12-23, commit 1ef1abc (working tree)

The Step 17 files are still uncommitted on top of base commit `1ef1abc`, so this is a draft for the commit that will be tagged `step-17-done`. Update the short hash when the work is committed.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck`; `bash scripts/check-architecture.sh`; deliberate Rule 1a violation test | pass: typecheck passed (widget builds and both TypeScript checks); architecture check passed 19 of 19 rules; the deliberate import failed with `[FAIL] Rule 1a: only src/database.ts may import pg at runtime` at `src/sales.ts:1` and was undone | `ARCHITECTURE.md`, `scripts/check-architecture.sh`, `NOTES.md`, `.github/workflows/step-17-tests.yml` (CI run not available yet because the files are uncommitted) |
| 2. Automated tests | `npm run test:worker` and `npm run test:db` | Worker tests: 203 passed (199 in 25 files plus 4 workflow tests run in separate pools); database tests: 137 passed in 8 files with Docker Desktop running | `NOTES.md`, `test/`, `vitest.config.ts`, `vitest.db.config.ts`. Live automated evals and the 30-prompt manual pass are not run yet. |
| 3. Browser | Claude in Chrome on claude.ai with the deployed `/mcp`, signed in by the learner as Company A; 5 widget prompts (`get_sales_summary` and `list_orders`) | 5 of 5 rendered the expected widgets. Observed: 2025 monthly revenue chart with total 7,589.95 and December 240.95; top-five products chart with all five labels; December 2025 OrdersTable with 2 orders (SO-2025-0021 78.75, SO-2025-0020 162.20, total 240.95); 31 Dec 2025 table with SO-2025-0021; January 2020 table empty with "No orders matched those filters." No widget or `/mcp` console errors; the console showed only Claude.ai host-side messages. | `verification/browser/checklist.md`, `verification/browser/01-monthly-sales-2025.png` to `05-orders-empty-2020.png` |
| 4. Domain | `npm run verify:oracle` over the deployed `/mcp` as Company A and Company B; 12 oracle cases; money exact to two decimal places; rankings in order with alphabetical tie-breaking; UTC calendar date boundaries; empty results require zero rows and the clear server message; separate expected-to-fail control | 12 of 12 passed, 0 mismatches; control caught the intentional mismatch (`1.00` expected against actual `7589.95`) | `verification/oracle.md`, `verification/oracle-results.md`, `scripts/verify-oracle.ts` |

## Live observability check (Task 7)

- Worker `learn-mcp-step-17`, version `43196778-6fc4-41bf-90ed-df8fe040e1b8`.
- Stored logs query over the last 48 hours returned 27 `mcp.tool.audit` events, all `result: "success"`, with `tool`, `durationMs`, `orgId` and `userId`; no tool arguments, results, emails or tokens were present in the audit records.
- Trace `e77d48ebd16513de0f57103838ad8ca3` for `POST https://learn-mcp-step-17.mariyam-dev.workers.dev/mcp` took 2,364 ms, contained 20 spans, and reported no trace errors. Its logs included `tenant.route` (`tier: "shared"`, `databaseKey: "shared"`, `binding: "HYPERDRIVE"`) and the `mcp.tool.audit` event for `answer_business_question`.
- The telemetry count query for the service returned 422 stored events in the last hour.
- The same trace also logged two error-level `PostgreSQL client connection error` entries while the request still returned HTTP 200 and the tool reported success. This is recorded as an observation; no application code was changed.

## What failed and what I changed

- The deliberate architecture violation failed as intended and was removed. The check passed again after the edit was undone.
- The first `verify-oracle.ts` attempt failed to launch `npx` from Node on Windows (`spawnSync npx.cmd EINVAL`). I changed the script to run the vendored `node_modules/cf/bin/cf` with the current Node executable. The script then ran and passed.
- All 12 oracle cases passed on the first run. I added a separate expected-to-fail control case (`1.00` expected against the measured `7589.95`), and the comparison caught it.
- The browser console showed only Claude.ai host-side messages (Datadog RUM 403, a Claude settings 404, favicon 404s for the connector domain, a CSP warning, preload warning, and host MCP Apps handler notices). No widget or `/mcp` error appeared, so no change was made.
- No mismatches were found, so no application code was changed in response to the oracle comparison.

## What this does not prove

- The 30-prompt automated eval and the manual pass in claude.ai/Claude Desktop and ChatGPT are not complete; only earlier informal client checks were reported. 
- CI has not run for this working tree because the Step 17 files are not committed and pushed yet.
- The browser check covers only the signed-in test user's company; cross-tenant isolation is proven at the MCP level by case 12, not in a second browser sign-in.
- The oracle comparison proves agreement with the learner's independently calculated answers on the seed data, not correctness of untested edge cases or real customer volumes.
- Observability was checked on recent requests and one trace; it does not prove long-term retention, alerting, or behaviour under production load.
