MCP server endpoint: https://learn-mcp-step-13.mariyamasif-dev.workers.dev/mcp

## Step 13 plan

### What I'm building

I built Stockroom's durable sales-report workflow so I can generate a report for a company, review its progress, and publish it after an authorized company admin approves it.

### How I'll know it's done

- The deployed MCP server responds at the endpoint above and exposes the sales-report tools.
- A report carries the Step 7 tenant envelope (`orgId`, `userId`, and `requestId`); workflow queries go through the tenant router, and users can access only runs for their own company.
- The workflow waits for an approval event, checks current company authority immediately before publishing, and records a clear refusal if the starter or approver no longer has the required membership or role.
- The Worker tests pass, including a retry test that injects one transient failure into “count the year's orders” and verifies the next attempt succeeds.
- I keep the test output and Cloudflare Workflow instance details as proof. The latest Worker suite run reported 19 test files and 148 tests passed in the main run, then 1 file and 1 test passed in the isolated Workflow run: 20 files and 149 tests in total, with no skipped tests or failures.
- Grade target: 9.5 out of 10, but any failed check means not done.

### What the AI may do

- Without asking: read files, edit files in this step's folder, and run the checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money.
- Never: commit or push, show or copy passwords and keys, or touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money, or another company's data.

### The plan

1. Build on the prior steps' authenticated MCP server and Step 7 tenant context.
2. Start a Cloudflare Workflow for the signed-in user's company and return its run ID immediately. Provide a status tool that reports the current state, errors, and a concise completed-report summary while enforcing company-level run ownership.
3. Run the report's database work through the tenant router. Wait for a company approval event before publishing, and accept approval only from an admin.
4. Immediately before publication, re-check the approver's current admin role and the starter's current company membership in the database. Refuse publication with a recorded reason if either check fails.
5. Add a Worker-runtime retry test using Cloudflare's Workflow test harness. Inject exactly one failure into “count the year's orders”, disable retry delays for that step, and verify that the step succeeds on its next attempt.
6. Deploy the Worker and exercise the report lifecycle through connected MCP clients. The deployed endpoint is listed above.

### Problems and fixes

- Model used: Codex. The exact model version was not recorded. Earlier Step 13 implementation work was continued from OpenCode.
- The first retry-test attempt hit a Miniflare “internal error” during Workflow instance creation. The local Windows temp path was too long for Miniflare's SQLite-backed D1 and Workflow runtime. The test runner now uses the short step-local `.t` directory for temporary files.
- Running the Workflow test in the same Vitest invocation as the rest of the suite also exposed a Miniflare shutdown/isolation problem. The test runner now runs the other Worker tests first and executes the Workflow harness test in a fresh Worker pool. This keeps the test and production Workflow behavior intact while ensuring all test files execute.
- Verified with `npm run test:worker`: main suite 19 files / 148 tests passed; isolated Workflow retry suite 1 file / 1 test passed; aggregate 20 files / 149 tests passed, zero failures and zero skips. The retry assertion checks the real Workflow step result after the one injected error has been consumed.

### Done by hand or skipped

- I supplied the deployed MCP endpoint for this note.
- I deployed the Worker and tested the report lifecycle in connected clients. Cloudflare Workflow instance output showed completed runs with status `complete`, output status `published`, and all six workflow steps successful, including the approval wait and final authority re-check.
- I did not deploy again, commit, or push as part of the retry-test fix.
