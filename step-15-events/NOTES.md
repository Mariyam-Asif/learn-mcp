https://learn-mcp-step-15.mariyamasif-dev.workers.dev/mcp

## Step 15 plan

### What I'm building
For Stockroom, I'm adding reliable company-scoped events so a manager can see new orders and monthly sales threshold crossings, then use fresh sales tools or start a report task.

### How I'll know it's done
- `npm test` passes: worker tests, workflow tests, and PostgreSQL tests.
- `npm run typecheck` passes.
- Creating an order records `order.created` in the same transaction as the order; rolling the transaction back leaves no event.
- Monthly sales emit `sales.threshold_reached` only when an order crosses the configured threshold, once per company, month, and threshold.
- Event subscribers receive only events for their signed-in company; repeat queue delivery does not duplicate an inbox item.
- `list_recent_events` returns event IDs, types, timestamps, and validated payloads for the signed-in user's inbox.
- Keep the test output, migration ledger results, deployment result, and the client smoke-test observations as proof. The manual flows below are recorded from Claude and ChatGPT; screenshots were not saved.
- Grade target: 9.5 out of 10, but any failed check means not done.

### What the AI may do
- Without asking: read files, edit files in this step's folder, run checks, and perform read-only deployment checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money. I approved the Step 15 database migrations and deployment in this work session.
- Never: commit or push, show or copy passwords and keys, or touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money, or another company's data.

### The plan
1. Define `order.created` and `sales.threshold_reached` with small payloads that omit customer email, address, payment data, and order lines.
2. Add a tenant-scoped transactional outbox and threshold-crossing ledger in Neon. Write order and event rows in one transaction, so rollback cannot leave an event behind.
3. Publish committed outbox rows to the dedicated `learn-mcp-step-15-events` Queue. Keep queue sends and subscriber work outside the order transaction; retain failed sends for later publishing attempts.
4. Store subscriptions and per-user inbox deliveries in Neon, protected by row-level security. The queue consumer checks current membership before writing each recipient's inbox row. The unique inbox key makes duplicate deliveries harmless. This uses shared Postgres state instead of `UserState`: fan-out is a company/event query and does not require locating each user's Durable Object.
5. Add `subscribe_events`, `unsubscribe_events`, and `list_recent_events`. The last tool is the inbox fallback for clients without push support. No webhooks are used, so there are no webhook URLs to validate.
6. Connect the existing report-task and widget tools in the documented flow: the model reads an event, asks before starting a report, then follows the task in TaskStatus or shows fresh sales data in SalesChart.
7. Test locally, apply migrations 019 and 020 to both configured Neon databases after approval, verify Better Auth D1 migration state and Cloudflare resources, and deploy the Worker.

### Problems and fixes
- The first `npm run test:db` attempt could not start because Docker Desktop was unavailable. After Docker was opened, the suite identified a stale expected migration list, stale tool inventory, an RLS fixture with no matching customer, a threshold test affected by a catalog price change in an earlier test, and a cross-company read made as a superuser. Updated the expectations and fixtures, isolated the threshold test, and ran the cross-company assertion as the restricted connector role.
- The final `npm test` passed: 20 worker-test files and 157 tests, both isolated Workflow suites, plus 6 PostgreSQL test files and 102 tests. The final `npm run typecheck` passed.
- The approved migrations `019_events_outbox.sql` and `020_event_subscriptions.sql` applied to both shared and enterprise databases. Their migration ledgers matched. The Better Auth D1 check reported no unapplied migrations; the event and order queues and both Hyperdrive configs were present.
- `cf deploy --dry-run` passed, and the Worker was deployed at the endpoint on the first line. A GET to `/sign-in` returned HTTP 200.
- The initial deploy used `.dev.vars` as the CLI secret source. The CLI reported uploading its other keys as Worker secrets too. I removed every unrelated key from the current Worker and verified that only `BETTER_AUTH_SECRET` remained. Because that deployed key came from local development configuration, I still need to rotate it to a unique production value at the CLI's hidden prompt. I will not put the value in this file, chat, or source control.
- Claude's first inbox response returned only an event count, without event details. ChatGPT's returned event list included IDs, names, payloads, and timestamps. The worker tool returns the full validated event shape; the difference appears to be client presentation, so ChatGPT's event output was used as the detailed smoke-test proof.

### Done by hand or skipped
- I subscribed to both event types in Claude and ChatGPT.
- In Claude, I submitted orders for Bilal Traders ($2.80) and Crescent Corner Shop ($189.00). The inbox count increased, but Claude did not render the event details, so I could not verify the event names there.
- In ChatGPT, I submitted an order for Farah Foods ($150.00). The event list showed `order.created` for order SO-2026-0087 and `sales.threshold_reached` for December 2026 at the $150 threshold, with a monthly total of $191.80.
- I then raised the threshold to $200 and submitted Dawn Market's $236.25 order, SO-2026-0088. ChatGPT showed its `order.created` event. The same event list did not show a new threshold alert for the $200 threshold. Under the implemented once-per-month/exact-threshold key, this may be because that threshold was already crossed by the Dawn Market order, but no matching alert appeared. This threshold-change scenario remains unverified and should be checked before treating every threshold case as done.
- I did not save screenshots, run a new end-to-end test against the deployed Worker, commit, or push. The local automated test suite and the client smoke-test observations above are the available proof.
- I still need to rotate the deployed Better Auth secret manually. In the Step 15 terminal, run `npx cf workers secrets update BETTER_AUTH_SECRET --worker learn-mcp-step-15` and enter a newly generated secret at its hidden prompt. Keep the new value in a password manager; do not reuse the local development value or send it in chat.
