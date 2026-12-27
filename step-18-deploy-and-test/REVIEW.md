# Release review rules

**Status: APPROVED by the learner on December 26, 2026.** These rules are the policy every release is reviewed against before the learner approves production. The release review itself has not been completed yet (see [Release review](#release-review)).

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

**Status: not started.** The rules above were approved by the learner on December 26, 2026. Complete this section during the release review, before approving the production deploy.

| Item | Evidence (commit, file, run) | Result |
| --- | --- | --- |
| Approved plan and addenda | | |
| Tenant isolation and permissions | | |
| Secrets and environment separation | | |
| Architecture check | | |
| Tool schemas, descriptions, annotations | | |
| `VERIFICATION.md` matches released commit | | |
| CI staging gate (tenancy, oracle, evals) | | |
| Browser check on staging | | |
| Rollback rehearsed on staging | | |

### Findings

| # | Level | Finding | Evidence | Status |
| --- | --- | --- | --- | --- |
| | | None yet — review not started. | | |

### Outcome

- **Blocking findings open:** not reviewed yet
- **Important findings open:** not reviewed yet
- **Production release approved:** no (pending learner approval of these rules and the review)
