# Release checklist: Step 18

Use this checklist for every release of the Stockroom server. Staging is the rehearsal; production changes only after the checks and the manual approval below. The names and shapes of the release signals are in [OBSERVABILITY.md](OBSERVABILITY.md).

## Release facts

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| `/mcp` URL | `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp` | `https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp` |
| Mode | `staging` | `production` |
| Deployed by | Push to `main` (CI) or manual dispatch | CI after the `production` environment approval |
| Custom domain | None; free `workers.dev` hostname | None; free `workers.dev` hostname |

The custom-domain item in the step overview is deferred: the learner has no custom domain, so both environments use their `workers.dev` hostnames and record that in [NOTES.md](NOTES.md).

## 1. Before you build the release

- [x] Choose the version and write its entry in [CHANGELOG.md](CHANGELOG.md) (date, what changed, anything clients must do). Fill in the commit hash when the release commit is created. (Release label `0.1.1`; code commit `0ee109f`.)
- [x] Confirm the diff contains only what [plan.md](plan.md) (including any approved revision) and [REVIEW.md](REVIEW.md) allow. Any change outside the plan has its own approved revision first. (`0ee109f` changes only `.github/workflows/step-18-deploy.yml` and `step-18-deploy-and-test/`.)
- [x] Confirm no secret, connection string, token or `.dev.vars*` file is staged. `.dev.vars.example` holds placeholders only. (Scanned `0ee109f`; only placeholder examples and local test fixtures.)
- [x] If a database migration is part of the release, use expand, then deploy, then contract: run the backward-compatible migration before deploying code that needs it, and remove old columns or tables in a later release. Review the migration on staging first. (No new migration in this release; the Step 17 migrations are unchanged.)
- [x] If a Worker secret changes, update it with `npx cf workers secrets update <NAME> --worker <worker>` per environment in your own terminal. A secret change creates a new Worker version; note the version ID for rollback. (No Worker secret changed for this release; per-environment secrets were set during Step 18 setup.)

## 2. Staging gate (same commit that will go to production)

- [x] CI `tests` job is green on the commit: typecheck, architecture check, Worker tests and database tests. (Run 52100002726 on `0ee109f`, 2026-12-27.)
- [x] Staging deploy succeeds from that commit's Build Output. (Staging version `12daf2af-a15f-415f-8d6d-fb682eb57e54`.)
- [x] Live cross-tenant suite passes against staging: `npm run verify:tenancy -- --env staging` (6 of 6 checks). The result is saved in `verification/staging-tenancy-results.md`. (CI artifact 2026-12-27T11:17:03Z and local rerun 11:22:52Z.)
- [x] Oracle comparison passes against staging on clean seed data: `npm run verify:oracle -- --env staging` (12 of 12 cases). The result is saved in `verification/oracle-results.md`. (CI artifact 2026-12-27T11:17:15Z and local rerun 11:22:07Z; 12/12, control caught; staging test data had been changed by the manual pass but 2025 figures were unchanged.)
- [x] Eval gate passes against staging: either `npm run evals -- --min-pass-rate 0.9` (27 of 30 or better, when `ANTHROPIC_API_KEY` is set) or, on the free route with no Anthropic API credits, the committed 30-prompt manual pass makes `npm run evals:check-free-route` pass (all 30 rows recorded in claude.ai and ChatGPT with at least 27/30 final passes in each, and the reason in `NOTES.md`). With no API credits, use the class free route: run all 30 prompts by hand in both clients, record first-pass and final results, and write the reason in `NOTES.md`. The gate is red until one of those is done. (Free route: CI step "Check free-route manual eval evidence (no API key configured)" passed; local `npm run evals:check-free-route` passed: 30/30 rows; final claude.ai 28/30, Claude Desktop 28/30, ChatGPT 30/30; automated eval skipped because `ANTHROPIC_API_KEY` is unset.)
- [x] Browser check is rerun on staging against the same commit: `verification/browser/staging-checklist.md` completed, screenshots in `verification/browser/staging/`, console errors recorded. (Passed 5/5 on 2026-12-26 in ChatGPT web; same Step 18 source as the release commit, built as staging version `8e5d6c81-…`; driver deviation documented in `REVIEW.md` finding F3.)
- [x] Manual cross-client pass is up to date in `evals/manual-pass.md`: 30 prompts in claude.ai, Claude Desktop and ChatGPT, with first-pass and final results, widgets checked, and failures explained. (Complete 2026-12-27; failures explained.)
- [x] [VERIFICATION.md](VERIFICATION.md) is updated for the **commit being released** with all four levels: source code, automated tests, browser check, and oracle comparison. Record failures and what changed. (Updated for `0ee109f` and run 52100002726.)
- [x] [REVIEW.md](REVIEW.md) has been approved by the learner and the release has been reviewed against it with **no unresolved blocking finding**. Every important or minor finding is either fixed or explicitly accepted with a reason. (Rules approved 2026-12-26; review completed 2026-12-27 with 0 blocking findings; important finding F1 explicitly accepted by the learner on 2026-12-27 with the follow-up plan; minor F2/F3 documented and accepted, F4 fixed.)

## 3. Approve and release production

- [x] Record the current production version ID before deploying, so rollback is one command away:
  `npx cf workers deployments list --worker learn-mcp-step-18 --profile third-account` (Version `333e863d-3aeb-467a-aab3-2dfcdb3df224`, deployment `75c354c7-3877-4d5a-ad4f-7570f7fb9f1f`, 2026-12-25.)
- [x] In GitHub Actions, open the `Step 18 CI/CD` run for the release commit. The `Deploy staging`, `eval-gate` and `Build production (once)` jobs passed. ([Run 52100002726](https://github.com/Mariyam-Asif/learn-mcp/actions/runs/52100002726) on `0ee109f`.)
- [x] Approve the `Deploy production (manual approval)` job in the GitHub `production` environment. Only an authorized reviewer approves it; the pipeline does not deploy production on its own. (Approved by the learner on 2026-12-27; job succeeded 11:41:04Z-11:41:30Z; production version `0f33b9f2-710f-4b0e-b246-bb098e568ae3`, deployment `b7760fdd-2490-407d-b044-28740acc7b2c`.)
- [ ] If the job or a check fails, do not approve production. Fix the cause, commit, and start a new run.

### Gradual rollout (optional, recommended for risky changes)

The normal CI deploy sends 100% of traffic to the new version. To release gradually on production (or rehearse on staging), upload the version without sending it traffic, then split traffic and raise the percentage as the signals stay healthy:

```sh
# 1. Build once for the environment, then upload a version without deploying it.
npm run build:production
npx cf workers versions create --mode production --prebuilt --tag v0.1.1 --message "Release v0.1.1" --profile third-account

# 2. List versions and paste the new version's ID and the previous good version's ID.
npx cf workers versions list --worker learn-mcp-step-18 --profile third-account

# 3. Send 10% of requests to the new version and 90% to the old one.
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<NEW_VERSION_ID>","percentage":10},{"version_id":"<OLD_VERSION_ID>","percentage":90}]' --profile third-account

# 4. Watch the signals in section 5. If healthy, raise to 50/50, then 100% to the new version.
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<NEW_VERSION_ID>","percentage":100}]' --profile third-account
```

For staging, use `--mode staging`, `--worker learn-mcp-step-18-staging`, and the staging build (`npm run build:staging`). Use a short soak time (at least 15 minutes per step) for a real production change; roll back at the first sign in section 5.

## 4. Rollback

**Staging rehearsal done 2026-12-27:** rolled staging from release version `12daf2af-a15f-415f-8d6d-fb682eb57e54` (deployment `6576d6c9-e84a-4e17-920f-eb1f620157e9`) to previous good version `8e5d6c81-01ae-4387-b3e3-e110f4f1c866` at 100% (deployment `49edad19-e7f2-456f-8524-ca3be8772708`) at 11:24:52Z; `npm run smoke:staging` passed at 11:24:59Z (32 tools, 12 summary rows). Restored release version `12daf2af-…` at 100% (deployment `17583fe3-9a9e-4115-8b6a-8b6d96242b9e`) at 11:25:14Z; `npm run smoke:staging` passed again at 11:25:23Z (32 tools, 12 summary rows). Reason: release rehearsal; no follow-up fix was needed. Production was not touched.

Rollback is a new deployment of the last good version, not a re-deploy from a laptop:

```sh
# See versions and which one is serving traffic.
npx cf workers versions list --worker learn-mcp-step-18 --profile third-account
npx cf workers deployments list --worker learn-mcp-step-18 --profile third-account

# Send 100% of traffic back to the last good version.
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<LAST_GOOD_VERSION_ID>","percentage":100}]' --profile third-account
```

- [ ] Roll back first, then fix the bug through the pipeline. Do not leave a broken release live while writing a hotfix.
- [ ] If the failed release changed a secret or binding, `cf` may refuse a rollback to an older version by default; read the warning and use `--bypass-deployment-checks` only after confirming the old version is still compatible with the current secrets and bindings.
- [ ] If the release included a schema migration, make sure the rolled-back code still works with the expanded schema (why migrations go expand, deploy, contract).
- [ ] After rolling back, run the production smoke test and confirm one read tool works in each client's connector.
- [ ] Record the bad version, the good version, the time, the reason, and the follow-up fix in the release notes and `CHANGELOG.md`.

## 5. What to watch after every release

Watch for the first 15 minutes, then again after an hour, filtered to the exact Worker (`$metadata.service` is `learn-mcp-step-18` for production and `learn-mcp-step-18-staging` for staging). The detailed query commands and signal definitions are in [OBSERVABILITY.md](OBSERVABILITY.md#what-to-watch-after-a-release).

| Signal | Healthy | Roll back if |
| --- | --- | --- |
| `mcp.tool.audit` `result` | Mostly `success`; occasional `error` is a recoverable tool error; `rate_limited` is normal under load | A sudden run of `exception` or one tool always fails |
| `tenant.route` | Each `orgId` maps to the expected tier and database | A company routes to the wrong database or tier |
| HTTP 5xx and 401/403 rate | 5xx near zero; 401/403 only from signed-out or under-scoped callers | 5xx rises, or signed-in users suddenly get 401/403 |
| Latency and traces | Tool p95 close to the previous release | Latency jumps and stays up |
| Queue and Workflow failures | Retries recover; no new dead-letters or errored steps | New dead-letter messages, stuck imports or failed Workflow steps |
| Privacy | Audit records show only IDs, fixed names and counts | Any secret, token, email or tool argument appears |
| Smoke test | `npm run smoke:production` (or the staging equivalent) lists tools and returns one read result | The smoke test fails |

- [x] Run the production smoke test right after deploy. (2026-12-27: `npm run smoke:production` passed on production version `0f33b9f2-710f-4b0e-b246-bb098e568ae3`; 32 tools listed; `get_sales_summary` returned 12 rows for Company A.)
- [x] Sign in to the production connector once in claude.ai and once in ChatGPT, run at least one read prompt, and save the final screenshots as `claude.png` and `chatgpt.png` in this step folder. (2026-12-27: signed in as `Karachi Mehfil's company`; prompt "Show me monthly sales for 2025" returned 12 rows totalling 7,589.95 and rendered the sales chart in both clients; screenshots saved.)
- [x] Record the release in [CHANGELOG.md](CHANGELOG.md), in `NOTES.md`, and (if anything failed) in [VERIFICATION.md](VERIFICATION.md).

## 6. Release record

Fill this table for each production release:

| Field | Value |
| --- | --- |
| Version / changelog entry | `0.1.1` — Step 18 release ([CHANGELOG.md](CHANGELOG.md)) |
| Release commit (short hash) | `0ee109f` ([CI run 52100002726](https://github.com/Mariyam-Asif/learn-mcp/actions/runs/52100002726); later upstream merge `a58655f` is documentation-only) |
| Date and approver | Staging gate and review 2026-12-27; production approved by the learner and deployed 2026-12-27T11:41:25Z |
| Staging gate: tenancy / oracle / eval / browser | Tenancy 6/6 (CI and local rerun, staging `12daf2af-…`); oracle 12/12 with control caught (CI and local rerun); eval free-route gate passed in CI and locally (30/30 rows; claude.ai 28/30, Claude Desktop 28/30, ChatGPT 30/30); browser 5/5 in ChatGPT web on 2026-12-26 (deviation documented; same source as release) |
| Production previous version ID | `333e863d-3aeb-467a-aab3-2dfcdb3df224` (deployment `75c354c7-3877-4d5a-ad4f-7570f7fb9f1f`) |
| Production new version ID | `0f33b9f2-710f-4b0e-b246-bb098e568ae3` (deployment `b7760fdd-2490-407d-b044-28740acc7b2c`, created 2026-12-27T11:41:25Z) |
| Rollout (100% or gradual steps) | 100% CI deploy after manual approval of run 52100002726 (no gradual rollout) |
| Post-deploy smoke and client check | Production deploy succeeded; `npm run smoke:production` passed on 2026-12-27 (32 tools listed; `get_sales_summary` returned 12 rows for Company A on version `0f33b9f2-710f-4b0e-b246-bb098e568ae3`); production connector check passed in claude.ai/Claude Desktop and ChatGPT with "Show me monthly sales for 2025" (12 rows, 7,589.95 total) and screenshots `claude.png` and `chatgpt.png` saved |
| Rollback rehearsed? (staging) | Yes — 2026-12-27: `12daf2af-…` → `8e5d6c81-…` (deployment `49edad19…`), smoke passed; restored `12daf2af-…` (deployment `17583fe3…`), smoke passed |
