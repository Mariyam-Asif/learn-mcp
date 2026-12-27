https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp

# Step 18 notes

## Live server URLs and environments

- **Production `/mcp`:** `https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp` (Worker `learn-mcp-step-18`, mode `production`, issuer `https://learn-mcp-step-18.mariyam-dev.workers.dev/api/auth`)
- **Staging `/mcp`:** `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp` (Worker `learn-mcp-step-18-staging`, mode `staging`, issuer `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/api/auth`)
- **Custom domain:** not used. Both environments use Cloudflare's free `workers.dev` hostnames because no custom domain is available; this is the approved fallback recorded in `plan.md` section 3. A later custom domain needs clients to reconnect because the OAuth audience changes.
- **Tooling:** Cloudflare resources are in the `third-account` account; the CLI profile is `third-account`.

## Environments and resources

| | Development | Staging | Production |
| --- | --- | --- | --- |
| Mode | `development` (`test` maps here) | `staging` | `production` |
| Worker | `learn-mcp-step-18-dev`, local only | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| D1 | local Miniflare | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV | local Miniflare | `learn-mcp-step-18-staging-settings` | `learn-mcp-step-18-settings` |
| Queues | local simulated | `learn-mcp-step-18-staging-events`, `-order-imports`, `-order-imports-dlq` | `learn-mcp-step-18-events`, `-order-imports`, `-order-imports-dlq` |
| Workflow | `learn-mcp-step-18-dev-sales-report` | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Hyperdrive | local connection strings | `learn-mcp-step-18-staging-shared`, `-staging-enterprise` | `learn-mcp-step-18-shared`, `-enterprise` |
| Neon branch | `step-18-dev` | `step-18-staging` | `step-18` |

All Worker secret values are distinct per environment and are never written in this file. They are set with `cf workers secrets update` by the learner.

## Evidence on staging

- `npm run verify:tenancy -- --env staging`: 6/6 live cross-tenant checks passed, saved in `verification/staging-tenancy-results.md` (rerun 2026-12-26 against staging version `8e5d6c81-01ae-4387-b3e3-e110f4f1c866`).
- `npm run verify:oracle -- --env staging`: 12/12 oracle cases passed with the expected-to-fail control caught, saved in `verification/oracle-results.md` (rerun 2026-12-26 against staging version `8e5d6c81-01ae-4387-b3e3-e110f4f1c866` on clean staging seed data: 21 orders, 2025 total 7589.95).
- `npm run smoke:staging`: listed 32 tools and returned 12 summary rows (rerun 2026-12-26 after deploying staging version `8e5d6c81-01ae-4387-b3e3-e110f4f1c866`).
- Local verification on 2026-12-26: `npm run typecheck` passed; `bash scripts/check-architecture.sh` passed all rules; `npm run test:worker` passed 199 tests in 25 files plus 1 and 3 workflow tests. Database tests: `npm run test:db` passed 144 tests in 9 files on 2026-12-26 (includes the free-route eval gate tests).

## Plan and review approvals

- The learner approved `plan.md`'s CI token addendum and the release review rules in `REVIEW.md` on 2026-12-26. The addendum replaces a stored `EVAL_MCP_TOKEN` GitHub secret with a short-lived 30-minute read-only staging token minted per CI run by `npm run eval:token`, adding `STAGING_BETTER_AUTH_SECRET` as a GitHub Actions secret.
- The learner chose the **free route** for evals because **no Anthropic API credits were available** for the automated eval run. `npm run evals` remains in the repo and the workflow still runs it when `ANTHROPIC_API_KEY` is set; with no key, CI's eval gate runs `npm run evals:check-free-route` against the manual pass evidence in `evals/manual-pass.md` and this note.

## CI/CD and GitHub setup

- Workflow: `.github/workflows/step-18-deploy.yml`.
- GitHub Actions secrets needed on the free route: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGING_BETTER_AUTH_SECRET`. Leave `ANTHROPIC_API_KEY` unset so the free-route manual evidence gate runs (a placeholder value would make the automated eval run and fail). Add `ANTHROPIC_API_KEY` only if API credits become available.
- GitHub `production` environment: required reviewers configured by the learner on 2026-12-27.
- Status: complete (2026-12-27). The learner configured `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGING_BETTER_AUTH_SECRET` and the `production` required reviewers. `ANTHROPIC_API_KEY` stays unset for the free route.

## Release evidence (to complete)

- Staging browser test user (staging-only account created by the learner): `mariyamasif.dev@gmail.com`, added as admin of `demo-stockroom` in staging on 2026-12-26. Staging runs version `8e5d6c81-01ae-4387-b3e3-e110f4f1c866`.
- Staging browser check (`verification/browser/staging-checklist.md`, screenshots in `verification/browser/staging/`): passed 5 of 5 read-only widget prompts on 2026-12-26 in **ChatGPT web in Chrome** (deviation from the planned claude.ai driver); no widget or `/mcp` console errors, only ChatGPT host-page console messages. The five screenshots are saved as `staging-01-monthly-sales-2025.png` through `staging-05-orders-empty-2020.png`. claude.ai widget rendering remains covered by the manual pass.
- Manual cross-client test plan and walkthrough: `evals/manual-pass.md` covers all 30 model-selectable tools (one prompt each) and all four widget resources across claude.ai, Claude Desktop and ChatGPT. The remaining two registered tools are app-only `create_order` (invoked by the OrderForm widget after the human presses Create order) and the `confirm_action` fallback used only when a client has no elicitation. TaskStatus could not be rendered because the tested clients do not support MCP Tasks; row 28 records the documented fallback. The separate Level 3 browser checklist is `verification/browser/checklist.md` (five staging widget prompts).
- Manual 30-prompt cross-client pass (`evals/manual-pass.md`) in claude.ai web, Claude Desktop and ChatGPT web: **complete on 2026-12-27.** claude.ai and Claude Desktop final passes 28 of 30 (rows 1 and 14 failed); ChatGPT first-pass 28 of 30 and final 30 of 30 (rows 9 and 30 failed first pass and passed on retry). Row 22 `view-draft-order` passed in all three clients on 2026-12-27 once the draft had been cleared (claude.ai and Claude Desktop: draft empty; ChatGPT: empty Draft order table). `npm run evals:check-free-route` passed (30/30 rows; final passes claude.ai 28/30, ChatGPT 30/30, Claude Desktop 28/30; at least 27/30 in claude.ai and ChatGPT).
  - claude.ai and Claude Desktop failures: `describe_schema` (row 1) and `list_company_members` (row 14) returned only a count line in text (`The shared sales schema has 18 tables...`, `Your company has 2 member(s).`); the model said the details in `structuredContent` did not reach it. ChatGPT received and used the structured details. No retry was recorded. Suggested fix (not applied): add a compact text fallback to those tool responses for clients that do not pass `structuredContent`.
  - ChatGPT retries: row 9 `subscribe_events` first said it could not access an event trigger; rephrasing as "Subscribe me to order-created events" subscribed (suggest naming `order.created` in the tool description). Row 30 `approve_report` had its first confirmation blocked during processing; the retry published the report.
  - Deviations: rows 26, 29 and 30 checked/approved the import and reports created earlier in this pass instead of the table's example UUIDs; row 28 hit the documented no-MCP-Tasks fallback (TaskStatus widget unavailable in both clients).
  - Staging data changed during the pass (writes the walkthrough asked to decline were completed): playbook updated (Q4 target 250000 PKR and sign-off steps), company settings changed to PKR with July fiscal year, two October restock imports queued and completed (adding two 2026-10-20 orders, so staging orders went from 21 to 23; ChatGPT import `1a3d79c1-5aed-4441-801a-0213f55e142d`, claude.ai import `70009246-9cff-4bc5-86be-ac830b912996`), and two 2025 sales reports started and approved/published (`1421f5be-dffd-4eff-bffb-d36c8a9e1db2` and `3ea490fc-2846-4090-8cd5-c213883d3641`). Invitation was denied and policy document was not saved.
  - After the pass on 2026-12-27, staging was rechecked: `npm run verify:oracle -- --env staging` passed 12/12 (2025 totals still 7589.95), `npm run verify:tenancy -- --env staging` passed 6/6 (orders count now 23), and `npm run smoke:staging` passed (32 tools, 12 summary rows). Staging is no longer on pristine seed data.
- Production screenshots `claude.png` and `chatgpt.png` in this step folder: _pending_
- `VERIFICATION.md` updated for the released commit: _pending commit hash_
- Release reviewed against the approved `REVIEW.md` rules with no blocking finding: _pending_
- Production deploy approved and smoke test passed: _pending_
- Rollback practiced on staging and evidence recorded: _pending_

## Practice questions

_Practice: pending; write your answers on one line here before opening the answers in the step README._

## Project defence

_Link to the up-to-five-minute recording: pending._

## Reflection

_What I learned: pending (write in your own words)._

_What was hard and how I got past it: pending (write in your own words)._

_What I will learn next on my own: pending (write in your own words)._
