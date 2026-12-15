https://learn-mcp-step-12.mariyamasif-dev.workers.dev/mcp

## Step 12 plan

### What I'm building
I am building Stockroom's background order-import service to accept a small CSV, process its rows safely through Cloudflare Queues, and report what succeeded or failed.

### How I'll know it's done
- `npm run typecheck` passes, the deployed `/mcp` endpoint completes OAuth, and the Step 12 connector works in Claude and ChatGPT.
- The queue consumer imports valid rows idempotently, records invalid rows with clear reasons, and refuses remaining work if the person who started an import is removed or loses the required role.
- Cross-company isolation and mid-import removal/demotion checks pass. The isolated PostgreSQL-backed suite passed **41/41 tests** in `test/tenancy/isolation.node.test.ts`.
- My live import finished as `done_with_errors`: 4 rows processed, 2 imported, 2 failed with the expected missing-customer and missing-product reasons, and 0 pending. It created 2 orders.
- After the import, both the order-import queue and its dead-letter queue reported a backlog count of 0. Queue metrics are best-effort and may be approximate.
- I keep the Claude and ChatGPT screenshots, the import status and failed-row details, the passing isolation-suite result, and the queue metrics as proof.
- Grade target: **9.5 out of 10**. Any failed required check means the step is not done.

### What the AI may do
- Without asking me: read files, edit files in this step's folder, and run the checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money.
- Never: commit or push, show or copy passwords and keys, or touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money, or another company's data.

### The plan
1. Copy Step 11 into an independent Step 12 Worker and use Step 12's own Cloudflare resources and Neon branch, so earlier steps remain separate.
2. Bind the order-import queue as both producer and consumer, with a separate dead-letter queue consumer. This lets the MCP tool return quickly while the Worker processes batches and reports messages that exhaust their retries.
3. Add `bulk_import_orders` to validate the CSV structure and size, record an import for the signed-in company, send tenant-enveloped batches, and return an import ID.
4. Make each order write idempotent using the import ID and source row/reference. Re-check the import's company and the starter's current membership and role before writing; record row-level failures instead of retrying permanent data errors.
5. Add `get_import_status`, scoped to the signed-in person's own imports. It reports done, failed and pending rows, gives failure reasons, and limits how many failures it returns.
6. Deploy and test with a small CSV containing valid rows plus one missing customer and one missing product. Check the finished status and both queue backlogs.

I chose whole-order queue messages and a bounded CSV because the file travels through the model's context. A retry must not create a duplicate order, and a new import intentionally does not deduplicate against an earlier import, so I only re-import corrected failed rows.

### Problems and fixes
- I began in OpenCode and continued in Codex after the OpenCode usage limit. The implementation was reviewed against the existing Step 12 code and prompts before deployment.
- The first deployment stopped with `The following required secrets have not been set: BETTER_AUTH_SECRET`. Because the Worker did not exist yet, Cloudflare required the secret during first deployment. I supplied it from my local `.dev.vars` through the temporary secrets-file flow in my own terminal; I did not paste the value into chat.
- My first `list_orders` call returned 0. A read-only check of the database used by the seed command found 21 orders and 7 customers for the supplied organization, with no tenant routing override (the shared database is the default). I then tested the import through the authenticated Step 12 server and it processed the expected rows.
- An earlier full Worker test run hit Miniflare D1 `internal error` failures. A combined database-suite run later had `Connection terminated unexpectedly` during the isolation suite. I reran the isolation suite alone with its test-owned PostgreSQL container; all **41/41** tests passed, including the cross-company and mid-import membership checks. I do not claim that the entire test suite passed in one run.

### Done by hand or skipped
- I created the Step 12 Cloudflare queues and bindings, prepared the Step 12 Neon branch and Hyperdrive resources, and supplied the deployment secret from my own terminal.
- I ran the demo seed for my organization and deployed `learn-mcp-step-12` at the endpoint on line 1.
- I connected the server to Claude and ChatGPT, ran the four-row import smoke test, captured the client screenshots, and checked that both queue backlogs returned to zero.
- I skipped optional Workers AI policy embedding because it is not needed to smoke-test the queue import.
- I handle the final review, commit, tag, push, and hackathon submission myself in GitHub Desktop and the submission form.

### Reflection
What I learned: I learned how at-least-once queue delivery, idempotent writes, tenant checks, and a dead-letter consumer work together to make a background import safe to retry.

What was hard and how I got past it: It was hard to distinguish a test-environment failure from a code failure; I isolated the PostgreSQL-backed tenant suite and confirmed its 41 checks passed.

What I will learn next on my own: I will learn how Cloudflare Workflows handle jobs with ordered, durable steps, and when that model is a better fit than a queue.
