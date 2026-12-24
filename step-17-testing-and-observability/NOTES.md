https://learn-mcp-step-17.mariyam-dev.workers.dev/mcp

# Step 17 notes

## Status

The Step 17 Worker was deployed on 2026-12-22 and redeployed on 2026-12-24 (version `17abb3d1-9bb0-4fe0-ad1d-abab8cb59f2a`) with a fix to the no-elicitation confirmation fallback. Levels 1, 2, 3 and 4 of verification pass and the live observability check was repeated on 2026-12-23. The 30-prompt manual pass in claude.ai and ChatGPT is recorded in `evals/manual-pass.md`: final results are claude.ai 29/30 and ChatGPT 30/30, with Claude Desktop not checked. The only remaining final failure is claude.ai row 8 (web search instead of `find_products` on retest); ChatGPT passed row 8 on retest. All widgets were shown (OrderForm, OrdersTable, SalesChart); TaskStatus did not render because neither client supports MCP Tasks yet. The CI run after committing and `claude.png`/`chatgpt.png` screenshots are still pending.

## What was built

- Copied Step 16 into the Step 17 folder and updated resource names and configuration.
- Added Worker-runtime, MCP integration and Node/Postgres tests. The Postgres suites use a test-owned Docker container.
- Added `evals/tool-choice.json` with 30 prompts, expected tools, arguments and widgets. `evals/manual-pass.md` records manual results. The retrieval eval remains in `evals/retrieval.json`.
- Added `scripts/eval-tools.ts` and `npm run evals` for a choice-only pass and a read-only connector pass. Automated live evals could not run: `.dev.vars` has an `ANTHROPIC_API_KEY`, but the Anthropic account has no API credits, so API requests are refused. The `npm run evals` script is still in place; the manual 30-prompt pass in claude.ai and ChatGPT replaces the automated run for Step 17, as allowed by the submission checklist.
- Ran the manual cross-client eval pass in claude.ai and ChatGPT (Claude Desktop not checked). Results are in `evals/manual-pass.md`: final results claude.ai 29/30 and ChatGPT 30/30. The pass found that claude.ai writes failed at the sealed-confirmation step because the no-elicitation fallback text did not include the sealed `confirmationToken` (it was only in `structuredContent`, which claude.ai did not show to the model). Fixed `src/confirmations.ts` so the fallback text includes the token and tells the model to ask the user to confirm first; added an assertion in `test/confirmations.test.ts`; redeployed version `17abb3d1-9bb0-4fe0-ad1d-abab8cb59f2a`. Retests after the fix passed rows 12, 19, 23, 25 and 30 in claude.ai and showed the confirmation summaries in both clients. The one remaining final failure is claude.ai row 8: on retest it web-searched and recommended a WHO-listed cold box instead of calling `find_products` (ChatGPT passed on retest). All widgets rendered (OrderForm, OrdersTable, SalesChart); TaskStatus did not render because neither client supports MCP Tasks yet.
- Added `scripts/verify-oracle.ts` and `npm run verify:oracle` to compare the deployed server's structured MCP results with `verification/oracle.md`.
- Clarified descriptions for overlapping tools while retaining their schemas.
- Added structured `mcp.tool.audit` events, custom spans, and `OBSERVABILITY.md`.
- Added `ARCHITECTURE.md` and `scripts/check-architecture.sh`. The earlier deliberate import check failed with `[FAIL] Rule 1a: only src/database.ts may import pg at runtime` at `src/sales.ts:1`. The temporary edit was removed and the check passed again.

## Verification status

- `npm run typecheck` passed on 2026-12-24 after the confirmation fallback fix, including widget builds and TypeScript checks.
- `bash scripts/check-architecture.sh` passed all 19 checks on 2026-12-24 using Git Bash (WSL bash is unavailable).
- Worker tests passed on 2026-12-24: 199 tests in 25 files, plus the workflow retry test and three workflow authority tests (203 total).
- Node/Postgres tests passed: 137 tests across 8 files on 2026-12-23 with Docker Desktop running.
- Deployment succeeded using `npm run deploy -- --profile third-account`. The latest deploy on 2026-12-24 is version `17abb3d1-9bb0-4fe0-ad1d-abab8cb59f2a`; the earlier deploy on 2026-12-23 was version `43196778-6fc4-41bf-90ed-df8fe040e1b8`.
- Level 4 oracle comparison: `npm run verify:oracle` passed 12 of 12 cases on 2026-12-23 with 0 mismatches. Results are in `verification/oracle-results.md`. The expected-to-fail control (`1.00` expected against `7589.95`) was caught.
- Live observability check on 2026-12-23: 27 `mcp.tool.audit` events in the last 48 hours, all successful; trace `e77d48ebd16513de0f57103838ad8ca3` had 20 spans, 2,364 ms duration and no trace errors; the telemetry count query returned 422 events for the service in the last hour. Two `PostgreSQL client connection error` log entries appeared in that trace while the request still returned HTTP 200.
- Claude and ChatGPT returned the expected 2025 sales displays earlier. December 2026 had no sales in the demo data. The learner reported that widgets appeared as expected and that live audit logs showed tool names, durations and results.
- The reported POST trace `f0914db31c7a25018b2fa739a374a943` lasted 1.22 seconds with 20 spans and no errors shown.
- A Cloudflare telemetry query returned 68 fetch requests, 1,217.93 ms average wall time and 6,134 ms p99 wall time for 11:50:15–12:50:15 UTC. These aggregates include all fetch invocations in the window.
- Level 3 browser verification completed on 2026-12-23 with Claude in Chrome as Company A: all five widget prompts rendered the expected widgets, with screenshots saved as `verification/browser/01-monthly-sales-2025.png` to `05-orders-empty-2020.png`. Observed values included 2025 total revenue 7,589.95, December 2025 revenue 240.95 and two orders SO-2025-0021 (78.75) and SO-2025-0020 (162.20), the 31 December order SO-2025-0021, and the clear empty message for January 2020. Details are in `verification/browser/checklist.md`. No widget or `/mcp` console errors appeared; console messages came from the Claude.ai host page.
- Workers Vitest, CI and agent-driven browser testing were earlier reported as tested. The CI run link and browser evidence still need to be collected in the submission.
- Live automated evals could not run: `.dev.vars` has an `ANTHROPIC_API_KEY`, but the Anthropic account has no API credits. The manual pass in `evals/manual-pass.md` is the substitute required by the submission checklist: all 30 prompts in claude.ai and ChatGPT, with first-pass and final results. Final results are claude.ai 29/30 and ChatGPT 30/30; the remaining failure is claude.ai row 8.
- Manual-pass write side effects on the demo company: because confirmations were accepted instead of declined during the retest, order `SO-2026-0131` was created from the draft (Amina Khan, 4 × Basmati Rice 5kg at 12.50 and 24 × Paper Cups 500ct at 13.50, total 374.00, status pending) and the draft was cleared. Two CSV imports were also queued (ChatGPT `f133659e-1a6c-4e62-96e1-0e8d25f8b033`, claude `37a07997-4768-4919-bec4-5426d56870de`), each for external_ref PO-100 (Basmati Rice 5kg × 3, 2026-10-20, paid); a later import does not skip an order an earlier import already created. No policy document or member invite was confirmed, and no report was approved (that report ID was not found).
- Confirmation fallback fix details: `src/confirmations.ts` now returns the sealed token in the fallback text with an explicit instruction to ask the user to confirm before calling `confirm_action`; `test/confirmations.test.ts` asserts the fallback text contains both the instruction and the token. No tool descriptions were changed. The learner chose to leave the `find_products` description unchanged for now and keep row 8 recorded as an honest claude.ai failure with the suggested wording in `evals/manual-pass.md`; the description review (including the short text summaries for `describe_schema` and `list_company_members`) waits for a future whole-tool-set review.
- Submission screenshots `claude.png` and `chatgpt.png` for this step are not present in the step folder yet (the five Level 3 widget screenshots are in `verification/browser/`).

## Task 8 details

- Oracle cases and match rule are in `verification/oracle.md` (questions 1 to 11 plus cross-tenant case 12).
- Level 4 test users: Company A (`5vf8zBuHvqgmZ0UW5sqKfbrJDmqmLGW9`, full seed data) and Stockroom Test Company B (`stockroom-test-company-b`, empty, with test user `stockroom-test-user-b` in D1). The script mints short-lived tokens from the deployed D1 signing key and never prints tokens or secrets.
- The draft evidence package is `VERIFICATION.md`. Update its short commit hash after committing and tag `step-17-done` in GitHub Desktop.
- The reflection lines still need to be added at the end in the learner's own words.
