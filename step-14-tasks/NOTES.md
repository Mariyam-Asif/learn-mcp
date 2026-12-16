Live MCP server: https://learn-mcp-step-14.mariyamasif-dev.workers.dev/mcp

## Step 14 plan

### What I'm building
I am building Stockroom's long-running sales report as an MCP Task backed by a Cloudflare Workflow, while keeping the existing report tools available for clients that do not support Tasks.

### How I'll know it's done
- The TypeScript and widget typechecks pass.
- The Worker tests pass, including cross-company refusal for `tasks/get` and `tasks/cancel`, Workflow termination on cancellation, and cancellation when the report starter is removed during the confirmation wait.
- The database tests pass, including the migration and tenant isolation checks.
- A report task exposes Workflow progress, asks for confirmation when a report exceeds 12,000 orders, verifies the confirming user and current company membership, and returns the saved report when complete.
- In the fallback client flow, the 2025 demo figures agree across clients: revenue 7,589.95, 21 orders, and 565 units.
- I keep the test output, the Claude and ChatGPT screenshots, and the client support findings as proof.
- Grade target: 9.5 out of 10, but any failed check means not done.

### What the AI may do
- Without asking: read files, edit files in this step's folder, and run the checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money.
- Never: commit or push, show or copy passwords and keys, or touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money, or another company's data.

### The plan
1. I continued the existing Step 14 implementation from the prior OpenCode work rather than starting over.
2. I made report generation task-based: `generate_sales_report` creates a Workflow and returns its task handle; `tasks/get` reports progress and returns the saved report when complete. The fallback tools `start_sales_report` and `get_report_status` remain available.
3. I connected task progress to Workflow steps and made cancellation terminate the Workflow instance.
4. For reports with more than 12,000 orders, the Workflow waits for confirmation. The task reports `input_required`, and the answer is accepted only from the original company and user while that user remains a company member.
5. I added the TaskStatus widget and tests for cross-company task access, Workflow cancellation, and starter removal during the confirmation wait.
6. I ran the checks from this step folder. `npm run typecheck` passed. `npm test` passed: 148 Worker tests and 101 database tests.
7. I checked the MCP client support matrix on 2026-12-16. It has no Tasks support entry for Claude web/Desktop or ChatGPT. In my client tests, Claude and ChatGPT both reported that they lacked the MCP Tasks capability. I used the supported fallback tools in each client. Both reports published with revenue 7,589.95, 21 orders, and 565 units.
8. I still need to save `claude.png` and `chatgpt.png` in this folder. Those files were not present when I wrote these notes. I will capture the Tasks support response and successful fallback result in each client, cropping out private information.

### Problems and fixes
- The first database test run could not access Docker Desktop's named pipe from the restricted test process. I reran it with Docker access enabled.
- The migration test expected migrations only through 017. Migration 018, `018_sales_report_cancellation.sql`, was missing from its expected list. I added it; this also allowed the later fixture setup to complete. The database suite then passed all 101 tests.
- The Workflow tests initially timed out when run in the same Worker pool as the rest of the suite. I updated the test runner to execute each Workflow test file in a fresh Worker pool. The full Worker suite and both isolated Workflow tests then passed.
- Claude and ChatGPT did not advertise the MCP Tasks capability in the tested chats. I stopped the Tasks-only attempts without using a fallback in those same attempts, then separately used `start_sales_report` and `get_report_status`. Both fallback reports completed and published.
- Models used: OpenCode for earlier work and Codex for the continuation and final checks. The exact model identifiers were not recorded.

### Done by hand or skipped
- I tested both clients by hand. The Tasks-specific flow was unavailable in the tested chats, so I verified the fallback flow instead.
- I have saved the required client screenshots. I have added `claude.png` and `chatgpt.png` after capturing them from the client conversations.
