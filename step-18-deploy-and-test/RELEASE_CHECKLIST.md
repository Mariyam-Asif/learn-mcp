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

- [ ] Choose the version and write its entry in [CHANGELOG.md](CHANGELOG.md) (date, what changed, anything clients must do). Fill in the commit hash when the release commit is created.
- [ ] Confirm the diff contains only what [plan.md](plan.md) (including any approved revision) and [REVIEW.md](REVIEW.md) allow. Any change outside the plan has its own approved revision first.
- [ ] Confirm no secret, connection string, token or `.dev.vars*` file is staged. `.dev.vars.example` holds placeholders only.
- [ ] If a database migration is part of the release, use expand, then deploy, then contract: run the backward-compatible migration before deploying code that needs it, and remove old columns or tables in a later release. Review the migration on staging first.
- [ ] If a Worker secret changes, update it with `npx cf workers secrets update <NAME> --worker <worker>` per environment in your own terminal. A secret change creates a new Worker version; note the version ID for rollback.

## 2. Staging gate (same commit that will go to production)

- [ ] CI `tests` job is green on the commit: typecheck, architecture check, Worker tests and database tests.
- [ ] Staging deploy succeeds from that commit's Build Output.
- [ ] Live cross-tenant suite passes against staging: `npm run verify:tenancy -- --env staging` (6 of 6 checks). The result is saved in `verification/staging-tenancy-results.md`.
- [ ] Oracle comparison passes against staging on clean seed data: `npm run verify:oracle -- --env staging` (12 of 12 cases). The result is saved in `verification/oracle-results.md`.
- [ ] Eval gate passes against staging: either `npm run evals -- --min-pass-rate 0.9` (27 of 30 or better, when `ANTHROPIC_API_KEY` is set) or, on the free route with no Anthropic API credits, the committed 30-prompt manual pass makes `npm run evals:check-free-route` pass (all 30 rows recorded in claude.ai and ChatGPT with at least 27/30 final passes in each, and the reason in `NOTES.md`). With no API credits, use the class free route: run all 30 prompts by hand in both clients, record first-pass and final results, and write the reason in `NOTES.md`. The gate is red until one of those is done.
- [ ] Browser check is rerun on staging against the same commit: `verification/browser/staging-checklist.md` completed, screenshots in `verification/browser/staging/`, console errors recorded.
- [ ] Manual cross-client pass is up to date in `evals/manual-pass.md`: 30 prompts in claude.ai, Claude Desktop and ChatGPT, with first-pass and final results, widgets checked, and failures explained.
- [ ] [VERIFICATION.md](VERIFICATION.md) is updated for the **commit being released** with all four levels: source code, automated tests, browser check, and oracle comparison. Record failures and what changed.
- [ ] [REVIEW.md](REVIEW.md) has been approved by the learner and the release has been reviewed against it with **no unresolved blocking finding**. Every important or minor finding is either fixed or explicitly accepted with a reason.

## 3. Approve and release production

- [ ] Record the current production version ID before deploying, so rollback is one command away:
  `npx cf workers deployments list --worker learn-mcp-step-18 --profile third-account`
- [ ] In GitHub Actions, open the `Step 18 CI/CD` run for the release commit. The `Deploy staging`, `eval-gate` and `Build production (once)` jobs passed.
- [ ] Approve the `Deploy production (manual approval)` job in the GitHub `production` environment. Only an authorized reviewer approves it; the pipeline does not deploy production on its own.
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

- [ ] Run the production smoke test right after deploy.
- [ ] Sign in to the production connector once in claude.ai and once in ChatGPT, run at least one read prompt, and save the final screenshots as `claude.png` and `chatgpt.png` in this step folder.
- [ ] Record the release in [CHANGELOG.md](CHANGELOG.md), in `NOTES.md`, and (if anything failed) in [VERIFICATION.md](VERIFICATION.md).

## 6. Release record

Fill this table for each production release:

| Field | Value |
| --- | --- |
| Version / changelog entry | |
| Release commit (short hash) | |
| Date and approver | |
| Staging gate: tenancy / oracle / eval / browser | |
| Production previous version ID | |
| Production new version ID | |
| Rollout (100% or gradual steps) | |
| Post-deploy smoke and client check | |
| Rollback rehearsed? (staging) | |
