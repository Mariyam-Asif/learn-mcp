# Release review rules

**Status: APPROVED by the learner on December 26, 2026.** These rules are the policy every release is reviewed against before the learner approves production. The release review for commit `0ee109f` (CI run [52100002726](https://github.com/Mariyam-Asif/learn-mcp/actions/runs/52100002726)) was completed on December 27, 2026; the learner explicitly accepted important finding F1 with its follow-up plan and approved production on December 27, 2026 (see [Release review](#release-review)).

This is the policy every release is reviewed against before the learner approves production. It turns the step 18 prompt's rules into checks with evidence. A review finding must be marked **blocking**, **important** or **minor**. No production deploy happens while any **blocking** finding or required check is unresolved. Fixes rerun the affected checks and update the release evidence before the review is repeated.

## 1. Scope follows the approved plan

- The release does only what [plan.md](plan.md) says, including any addendum the learner has approved. Changes outside the plan are a sanctionable departure, not a surprise to discover in review.
- If the work had to depart from the plan, the reason is written in the plan (or an addendum), the learner approved the revision, and the code matches the revision.
- No unrelated refactor, tool rename, prompt/schema rewrite or dependency change rides along. Review the diff against the previous released commit; renames of step number and environment resources are expected and listed.
- `README.md` and other bootcamp-owned files are untouched. Learner notes live in `NOTES.md`.
- A migration, if present, is backward compatible and runs before the code that needs it (expand, deploy, contract).

## 2. Tenant isolation, permissions and secrets

- The company, user, role and tier come only from the verified token and are resolved once per request by the tenant module. No tool, resource, prompt, queue message or Workflow takes an `orgId`/`userId` as input or trusts one from an argument.
- Business rows carry `org_id`; row-level security is forced on every business table (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`); the tenant is set per transaction through the single database helper; the connector role has no `BYPASSRLS`.
- Background work (Queues, Workflow steps, events) carries the tenant envelope (`orgId`, `userId`, `requestId`) and re-checks the user's current membership and role immediately before a consequential action. Removal or demotion takes effect on the next call.
- KV keys, Durable Object names, cache entries and log fields start with the company (`org:<orgId>:...`) built by the tenant helpers.
- Staging and production share no D1 database, KV namespace, Queue, Workflow name, Hyperdrive config, Neon branch or secret. Development is local-only. Staging data is seed data, never copied from production.
- Secrets stay out of source, `cloudflare.config.ts`, committed examples, logs, traces, screenshots and chat. Only `.dev.vars.example` placeholders are committed. Deployed secrets are per-environment Worker secrets, set by the learner with `cf workers secrets update`; CI secrets are stored in GitHub Actions secrets.
- CI mints its staging eval token per run and never prints or commits it. `ANTHROPIC_API_KEY` is scoped and is not the learner's personal admin key.
- The live cross-tenant suite passes against staging before production: `verification/staging-tenancy-results.md` shows 6/6, including unauthenticated refusal, own data visible, empty company sees zero rows with no leaked markers, admin-only tool refused to a member, and injected `orgId` rejected.
- Tool annotations describe side effects honestly (`readOnlyHint`, `destructiveHint`), and write/irreversible actions use sealed confirmations bound to company, user, tool, arguments and expiry, with a two-call fallback.

## 3. Architecture rules hold

- `ARCHITECTURE.md` rules are unchanged unless a rule change was approved first in its own commit. A release must not change a rule and the code it governs in the same change.
- `bash scripts/check-architecture.sh` passes, and its result is recorded in `VERIFICATION.md` or the CI run.
  - Only `src/database.ts` opens a PostgreSQL client, runs transactions or sets `app.tenant_id`; only `src/tenant-router.ts` calls `forTenant`/`withTenantDatabase`.
  - Only `src/tenant.ts` defines or builds `tenantKey` and `tenantObjectName`; only `src/company-settings.ts` uses the settings KV binding with `tenantKey`; only `src/user-state.ts` resolves Durable Objects via `tenantObjectName`.
  - Only `src/auth.ts` reads `env.BETTER_AUTH_SECRET`; only `src/index.ts` reads `env.CONFIRMATION_HMAC_KEY`; only `scripts/migrate.ts` touches `process.env` or `.dev.vars` directly through `readLocalVar()`.
  - `src/` does not import `scripts/`, `test/`, `widgets/` source, `node:*` or `process`; widgets do not import server, scripts, tests, `pg`, `cloudflare:*` or `node:*`; scripts do not import `test/` or widget source.
  - No tool input schema has an `orgId` or `userId` field.
- The check is a search, not proof; note honestly what it cannot verify (aliases, dynamic imports, SQL filters, RLS enabled, config files, history).

## 4. Tool schemas, descriptions and annotations

- Every tool input and output is validated with a Zod 4 `z.object(...)` schema; required fields, enums and length limits are tight; no bare shape schemas.
- Tool names, descriptions and schemas are written for the model: they say what the tool does, when to use it and what it returns, without promising behaviour the code does not have.
- Overlapping tools that confuse the model are reviewed as a whole set; any rename, merge or removal is a learner decision and is noted in the changelog and migration notes.
- Results return structured content beside a short text summary, with clear recoverable errors rather than opaque exceptions.
- Eval evidence covers tool choice and arguments for the 30 prompts (`evals/tool-choice.json`, results in `evals/results.md` or the free-route manual pass in `evals/manual-pass.md`), and widget rendering is checked in a real client. Widget resources are self-contained and respect host theming.
- Tool-list and schema changes that break existing clients keep the old shape for a transition and are announced in the changelog.

## 5. VERIFICATION.md matches the commit being released

- `VERIFICATION.md` names the **commit hash being released** (not an earlier commit or a working-tree draft), the date, and the four levels:
  1. **Source code**: typecheck, architecture check, and review of the diff.
  2. **Automated tests**: Worker tests and database/tenancy tests, live cross-tenant checks, and the eval gate or its approved manual substitute.
  3. **Browser**: the five staging widget prompts, driver used, exact figures and console errors observed, screenshots saved. Screenshots are test users in test companies only; the agent never types a password.
  4. **Domain**: the 12 oracle cases on staging, money exact to the cent, with the expected-to-fail control.
- Each result is the one for the released commit. If a fix changed code after a check ran, that check was rerun and the evidence updated.
- The file says what failed and what changed, and what the evidence does **not** prove.
- Evidence files exist and match the report: `verification/staging-tenancy-results.md`, `verification/oracle-results.md`, `verification/browser/staging/*.png`, and the manual pass sheet.

## 6. CI, release and rollback checks

- The workflow runs tests on every push and pull request, deploys staging only from `main`, runs the staging gate before production, and requires a reviewer in the `production` GitHub environment before deploying production.
- A failed eval gate (pass rate below 0.9, or no outcomes) skips the production jobs, so no approval is requested.
- Production is built once from the release commit and deployed with `cf deploy --prebuilt`; staging and production are built with their own modes, not one shared build.
- The release checklist ([RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md)) is followed: changelog entry, pre-release version recorded, post-deploy smoke, logs and traces watched, and rollback practiced on staging with the version restored and smoke passing.
- No production deploy occurs while a blocking finding, a required check, or a learner approval is unresolved.

## Finding levels and process

| Level | Meaning | Action |
| --- | --- | --- |
| **Blocking** | Breaks a rule above, risks cross-tenant data, commits a secret, falsifies evidence, or leaves a required gate unresolved. | Stop. Fix, rerun affected checks, update evidence, re-review. Do not deploy production. |
| **Important** | A real defect or gap that does not immediately risk isolation or safety, such as a misleading tool description or an unclear rollback step. | Fix before release or record the learner's explicit acceptance with a follow-up plan. |
| **Minor** | Cosmetic or clarity issue, or an improvement for next time. | Note and fix when convenient; does not block. |

Process:

1. The reviewer (a second AI or the learner) checks the diff, config, tests, evidence and CI against these rules.
2. Each finding is listed with its level, file/line or evidence, and why.
3. Fixes reopen the affected checks; `VERIFICATION.md` and the release record are updated.
4. The review ends with the outcome table filled. Only then does the learner approve the production job.

## Release review

**Status: review completed on December 27, 2026 for release commit `0ee109f` ([CI run 52100002726](https://github.com/Mariyam-Asif/learn-mcp/actions/runs/52100002726)); the learner accepted important finding F1 with its follow-up plan and approved production on December 27, 2026.** The rules above were approved by the learner on December 26, 2026.

| Item | Evidence (commit, file, run) | Result |
| --- | --- | --- |
| Approved plan and addenda | [plan.md](plan.md) and its approved addendum (free `workers.dev` hostnames; CI-minted 30-minute read-only staging token; free-route eval gate). `0ee109f` changes only `.github/workflows/step-18-deploy.yml` and `step-18-deploy-and-test/`. `step-18-deploy-and-test/README.md` is byte-identical to its parent (it was later updated upstream in merge `a58655f`, which changes no Step 18 code). Step 18 source changes from Step 17 are limited to environment/resource names, env-aware queue and Workflow names, the new Step 18 scripts and configuration; the unintended `src/confirmations.ts` / `test/confirmations.test.ts` divergence was restored before staging was built. | Pass |
| Tenant isolation and permissions | CI staging gate at 2026-12-27T11:17:03Z: live cross-tenant suite 6/6 against release staging version `12daf2af-a15f-415f-8d6d-fb682eb57e54` (unauthenticated 401; Company A own data; Company B zero rows with no leaked markers; clear empty messages; admin-only member list refused to Company B member with 403; injected `orgId` rejected by input validation). Oracle case 12 also ran as Company B and saw no Company A data. CI worker and database tenancy tests passed. `cloudflare.config.ts` keeps staging and production D1, KV, Hyperdrive, Queues, Workflow names and Worker names separate; no tenant ID is a tool input. | Pass |
| Secrets and environment separation | `cloudflare.config.ts` has `bindings.secret()` for `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY`, no secret values; only `.dev.vars.example` and `.env.example` are tracked and hold placeholders; secret scan of `0ee109f` found only placeholder examples and local test fixtures; no `.dev.vars*`, `.env`, `hyperdrive*.json`, `node_modules` or `.cloudflare` is tracked. Worker secrets are per-environment and set by the learner. CI uses GitHub Actions secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGING_BETTER_AUTH_SECRET`); `ANTHROPIC_API_KEY` is unset on the free route. CI mints a short-lived read-only staging token into `$GITHUB_ENV` only (job step "Prepare the staging eval token" passed; token is never printed or committed). | Pass |
| Architecture check | CI `tests` job step "Architecture boundaries check" passed on `0ee109f`; local `bash scripts/check-architecture.sh` passed 19 of 19 checks. The check is a text search tripwire (it cannot prove aliases, dynamic imports, SQL filters, RLS enabled, configuration or history). `ARCHITECTURE.md` was not changed. | Pass |
| Tool schemas, descriptions, annotations | Step 18 source diff from Step 17 changes no tool name, description, input/output schema or annotation; all `src` differences are environment/resource naming and env-aware telemetry. Zod 4 `z.object(...)` schemas, structured content beside text summaries and honest annotations remain from Step 17. Smoke listed 32 tools; the 30-prompt manual cross-client pass covers all 30 model-selectable tools and all four widget resources (with the TaskStatus limitation below). Free-route evidence gate passed in CI and locally. Findings F1 and F2 below. | Pass with findings F1, F2 |
| `VERIFICATION.md` matches released commit | [VERIFICATION.md](VERIFICATION.md) names release commit `0ee109f` and CI run 52100002726, date 2026-12-27, all four levels and the rollback evidence. Evidence files `verification/oracle-results.md`, `verification/staging-tenancy-results.md`, `verification/browser/staging/*.png` and `evals/manual-pass.md` exist and match the report. The two run logs were rerun after CI and record the release staging version `12daf2af-…`. | Pass |
| CI staging gate (tenancy, oracle, evals) | [Run 52100002726](https://github.com/Mariyam-Asif/learn-mcp/actions/runs/52100002726) on `0ee109f`: `Typecheck, architecture check and tests`, `Build staging (once)`, `Deploy staging`, `Staging eval gate` (tenancy 6/6, oracle 12/12, free-route manual evidence check passed; automated API eval skipped because no key) and `Build production (once)` all succeeded. Production build used mode `production` and was uploaded as its own artifact; staging and production were built separately. `Deploy production (manual approval)` succeeded after the learner's approval (11:41:04Z-11:41:30Z), deploying production version `0f33b9f2-710f-4b0e-b246-bb098e568ae3`. | Pass |
| Browser check on staging | [verification/browser/staging-checklist.md](verification/browser/staging-checklist.md) records 5 of 5 widget prompts passed on 2026-12-26 in ChatGPT web in Chrome against staging version `8e5d6c81-…` built from the same Step 18 source (no source/config file changed after that build), with exact figures, console findings and five screenshots. Deviation from the planned claude.ai driver is documented; claude.ai widget rendering is covered by the manual pass. Finding F3 below. | Pass with minor finding F3 |
| Rollback rehearsed on staging | 2026-12-27: rolled staging from release version `12daf2af-a15f-415f-8d6d-fb682eb57e54` back to previous good version `8e5d6c81-01ae-4387-b3e3-e110f4f1c866` at 100% (deployment `49edad19-e7f2-456f-8524-ca3be8772708`), smoke passed (32 tools, 12 summary rows); restored `12daf2af-…` at 100% (deployment `17583fe3-9a9e-4115-8b6a-8b6d96242b9e`), smoke passed (32 tools, 12 summary rows). Recorded in [VERIFICATION.md](VERIFICATION.md) and [NOTES.md](NOTES.md). | Pass |

### Findings

| # | Level | Finding | Evidence | Status |
| --- | --- | --- | --- | --- |
| F1 | **Important** | Two prompts fail in claude.ai and Claude Desktop because `describe_schema` and `list_company_members` return their details only in `structuredContent`, which those clients did not pass to the model. The models received only the short count text and said the details did not reach them. This is a real client-facing gap, not an isolation or safety risk; the free-route gate still passed with 28/30 final passes in each of claude.ai and Claude Desktop and 30/30 in ChatGPT (threshold 27/30). | `evals/manual-pass.md` rows 1 and 14 and Summary; `src/sales.ts` line 190; `src/company.ts` line 172; `NOTES.md` manual pass failure notes. | **Accepted by the learner on 2026-12-27** with the follow-up plan: add a compact text fallback listing the schema tables/keys and member names/roles/emails to each tool's `content` text in the next release, then rerun rows 1 and 14 in claude.ai and Claude Desktop. |
| F2 | Minor | TaskStatus widget rendering is unverified in a real client because claude.ai and ChatGPT do not advertise MCP Tasks in this test. Row 28 recorded the documented fallback (`start_sales_report`) instead of rendering the widget. | `evals/manual-pass.md` row 28, Summary; `NOTES.md` manual test plan coverage note. | Accepted as a client-support limitation — revisit when the target clients support MCP Tasks. |
| F3 | Minor | Staging browser check was run in ChatGPT web in Chrome instead of the planned claude.ai driver, and on staging version `8e5d6c81-…` built from the same source before the release commit's CI redeploy. No source or configuration file changed after that build; claude.ai widget rendering is covered by the manual pass. | `verification/browser/staging-checklist.md` results; file timestamps and source diff; [VERIFICATION.md](VERIFICATION.md) Level 3. | Accepted deviation — documented in the checklist and notes; does not block. |
| F4 | Minor | The changelog said the package version would change at the release commit, but `package.json` stays `0.1.0` while the release is labelled `0.1.1`. | `CHANGELOG.md` release entry; `package.json` line 3. | Fixed in the evidence update — release label clarified as `0.1.1` with package metadata kept at `0.1.0` for step consistency. |

### Outcome

- **Blocking findings open:** 0
- **Important findings open:** 0 — F1 explicitly accepted by the learner on 2026-12-27 with the follow-up plan recorded above
- **Minor findings open:** none; F2/F3 documented and accepted as limitations, F4 fixed
- **Production release approved:** yes — the learner accepted F1 with its follow-up plan and approved production for commit `0ee109f` on 2026-12-27; deployed through run 52100002726 as production version `0f33b9f2-710f-4b0e-b246-bb098e568ae3` (deployment `b7760fdd-2490-407d-b044-28740acc7b2c`) on 2026-12-27T11:41:25Z
