# Step 18 production plan

**Status:** Approved and implemented, with three approved revisions (December 25–26, 2026): no custom domain is available, so staging and production use their free `workers.dev` hostnames; CI mints its own short-lived staging eval token instead of storing `EVAL_MCP_TOKEN`; and, because the learner has no Anthropic API credits, CI's eval gate checks the committed 30-prompt manual pass evidence on the free route (see the addendum below). Both environments' Cloudflare resources are configured.

This plan covers task 2 of step 18: separating **development**, **staging** and **production** on Cloudflare, using the free `workers.dev` hostname for each deployed Worker (a custom domain through `worker.domains` is deferred), isolating D1 and Neon per environment, keeping secrets per environment, and declaring the step 11–13 Durable Object, Queues and Workflow in every environment.

## 1. Proposed shape

One `cloudflare.config.ts`, written in function form, returns a complete configuration for each mode:

- **`development`** — local only, used by `cf dev --mode development` and tests. It uses local Miniflare D1, KV, Queues, Durable Object and Workflow, with a separate Neon branch for database work. It is never deployed and has no public domain.
- **`staging`** — deployed as `learn-mcp-step-18-staging` on its free `workers.dev` hostname, with its own D1, KV, Queues, Workflow and Neon branch.
- **`production`** — deployed as `learn-mcp-step-18` on its free `workers.dev` hostname, using the step-18 D1, KV and Queues already created for task 1 and its own Neon branch.

The existing task 1 resources (`learn-mcp-step-18`, `learn-mcp-step-18-auth`, `learn-mcp-step-18-settings`, the three `learn-mcp-step-18-*` queues and the `learn-mcp-step-18-sales-report` Workflow) become the **production** set. Keeping them as production preserves the `learn-mcp-step-18` Worker name and its live `/mcp` URL. Staging gets new `learn-mcp-step-18-staging-*` resources, and development uses local Cloudflare simulators plus a dev Neon branch.

### Mode handling

The switch will be a small explicit mapping rather than relying on Wrangler-style environment merging:

| `mode` | Configuration used | Deploys? |
| --- | --- | --- |
| `development` | Local development configuration | No |
| `test` (used by the Vitest Cloudflare plugin) | Same local configuration as development | No |
| `staging` | Staging configuration | Yes, only through staging scripts |
| `production` or omitted (`undefined`) | Production configuration | Yes, only through production scripts |

`undefined` falls back to production because some ordinary `cf` API commands evaluate the config without a mode. An unrecognised mode will throw a clear error rather than silently selecting an environment. `cf dev` and `cf build`/`cf deploy` will always be given an explicit `--mode` in the npm scripts so there is no ambiguity.

No environment blocks are merged: each returned configuration contains the complete Worker name, hostname, bindings, exports and triggers for that environment.

## 2. Environment matrix

All names and resource IDs are configured.

| | Development | Staging | Production |
| --- | --- | --- | --- |
| Mode | `development` (`test` maps here) | `staging` | `production` |
| Worker | `learn-mcp-step-18-dev` (local only) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Public URL | Local `cf dev` URL, e.g. `http://localhost:8787/mcp` | `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp` | `https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp` |
| Custom domain | None | None (deferred) | None (deferred) |
| `workers.dev` | Not relevant locally | Enabled (`workersDev: true`) | Enabled (`workersDev: true`) |
| D1 binding `learn_mcp_step_18_auth` | Local Miniflare D1 `learn-mcp-step-18-dev-auth` | New remote `learn-mcp-step-18-staging-auth` | Existing `learn-mcp-step-18-auth` (`806d64c2-a643-4fc0-afc8-4394fb88debf`) |
| Neon branch | New `step-18-dev` | New `step-18-staging` | Existing `step-18` branch (pending creation) |
| Neon databases | `neondb` and `stockroom_enterprise` | `neondb` and `stockroom_enterprise` | `neondb` and `stockroom_enterprise` |
| Shared Hyperdrive | Local connection string to `step-18-dev` | New `learn-mcp-step-18-staging-shared` | `learn-mcp-step-18-shared` (ID pending) |
| Enterprise Hyperdrive | Local connection string to `step-18-dev` | New `learn-mcp-step-18-staging-enterprise` | `learn-mcp-step-18-enterprise` (ID pending) |
| KV binding `learn_mcp_step_18_settings` | Local Miniflare KV | New `learn-mcp-step-18-staging-settings` | Existing `learn-mcp-step-18-settings` (`93f69ea454cc423695860014666169c1`) |
| Events queue | Local simulated `learn-mcp-step-18-dev-events` | New `learn-mcp-step-18-staging-events` | Existing `learn-mcp-step-18-events` |
| Order imports queue | Local simulated `learn-mcp-step-18-dev-order-imports` | New `learn-mcp-step-18-staging-order-imports` | Existing `learn-mcp-step-18-order-imports` |
| Order imports DLQ | Local simulated `learn-mcp-step-18-dev-order-imports-dlq` | New `learn-mcp-step-18-staging-order-imports-dlq` | Existing `learn-mcp-step-18-order-imports-dlq` |
| `UserState` Durable Object | Exported with SQLite storage, local simulator | Exported with SQLite storage, separate Worker namespace | Exported with SQLite storage, separate Worker namespace |
| `SalesReportWorkflow` export / `SALES_REPORT_WORKFLOW` binding | `learn-mcp-step-18-dev-sales-report` | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Workers AI / `EMBEDDINGS_MODE` | `AI` binding; `EMBEDDINGS_MODE="workers-ai"` (tests override to `"test"`) | Same | Same |
| Observability | Same logs/traces settings; local runtime | Same, filtered by staging Worker name | Same, filtered by production Worker name |

### Bindings in every environment

Each mode's `worker.env` declares the same binding **names** and types so application code does not branch on environment:

- `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY` as `bindings.secret()`
- `learn_mcp_step_18_auth` as `bindings.d1(...)`
- `learn_mcp_step_18_settings` as `bindings.kv(...)`
- `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` as `bindings.hyperdrive(...)`
- `ORDER_IMPORTS` and `EVENTS` as `bindings.queue(...)`
- `SALES_REPORT_WORKFLOW` as `bindings.workflow(...)`
- `AI` as `bindings.ai(...)`
- `EMBEDDINGS_MODE` as `bindings.text("workers-ai")`

The same binding names keep `Env` and the TypeScript types stable across modes. Only the resource names, IDs and secret values differ.

`worker.exports` includes `UserState: exports.durableObject({ storage: "sqlite" })` and `SalesReportWorkflow: exports.workflow({ name: <environment workflow name> })` in every mode. `worker.triggers` declares the events, order-imports and order-imports-DLQ queue consumers in every mode, with the existing batch sizes and retry settings. Durable Objects and Workflows are created with the Worker deployment; they do not need separate creation commands.

Queue names must remain unique per deployed environment because a queue has one consumer. Staging must never bind to production's `learn-mcp-step-18-*` queues, KV namespace or D1 database.

## 3. Public hostnames (workers.dev fallback)

The user has no custom domain and cannot claim a student domain offer, so both deployed environments use Cloudflare's free `workers.dev` hostname:

- Production: `https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp`
- Staging: `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp`

`workersDev: true` is set explicitly. Each Worker name is a valid DNS label, and Cloudflare creates the route automatically from the Worker name and the account's `mariyam-dev` subdomain.

Consequences:

- No zone, registrar, nameserver or DNS setup is needed.
- This departs from step 18's custom-domain goal; record the fallback in `NOTES.md`.
- A custom domain can be added later with `worker.domains` and `workersDev: false`, once one is available.
- The server derives OAuth `resource` and `baseURL` from the incoming request's origin (`src/index.ts`, `src/auth.ts`). Switching from `workers.dev` to a custom domain changes the token audience and OAuth resource. Clients must reconnect and sign in again at the new `/mcp` URL; old tokens are not accepted under a different audience.

## 4. Data isolation and database setup

### Neon

One branch per environment:

- `step-18-dev` — development data, created from the step-18 schema.
- `step-18-staging` — staging data, created from the step-18 schema.
- `step-18` — production data.

Each branch contains both `neondb` (shared tier) and `stockroom_enterprise` (dedicated tier), reached by the `stockroom_connector` role so row-level security still applies. Cleanup of older graded Neon branches may be needed to stay within the Neon Free plan's 10-branch limit. Staging and development must never be pointed at the production branch, and production data must not be copied into staging or development.

For each deployed environment, create two Hyperdrive configs with query caching disabled:

- `learn-mcp-step-18-shared` → `neondb` on `step-18`
- `learn-mcp-step-18-enterprise` → `stockroom_enterprise` on `step-18`
- `learn-mcp-step-18-staging-shared` → `neondb` on `step-18-staging`
- `learn-mcp-step-18-staging-enterprise` → `stockroom_enterprise` on `step-18-staging`

Development does not need remote Hyperdrive configs: `cf dev` uses local connection-string environment variables pointing at the `step-18-dev` branch with the connector role. The local-only Hyperdrive IDs in the development config are placeholders that are never deployed.

The user creates the Neon branches and fills the owner connection strings and local connector connection strings in the git-ignored files. The assistant must not read, display or copy any secret values from those files.

### D1

- **Development:** local Miniflare D1, simulated under local Cloudflare state and reset independently of remote data. Apply Better Auth migrations locally with `--local`.
- **Staging:** create a new remote D1 database `learn-mcp-step-18-staging-auth`, put its ID in the staging config, and apply the three Better Auth migrations in `better-auth_migrations/`.
- **Production:** reuse `learn-mcp-step-18-auth` (already created and migrated in task 1).

No D1 database is shared between environments. The Free plan allows 10 D1 databases per account, so staging adds one remote database and development adds none.

### Migrations and operator scripts

The existing operator scripts (`scripts/migrate.ts`, `scripts/migrate-all.ts`, `scripts/seed-demo-company.ts`, and the other scripts that call `readLocalVar`) currently read only `.dev.vars`. To target environments safely after approval, `readLocalVar` will be the single place that selects the environment file, for example through a mode/environment argument or a `DEPLOY_ENV` variable, reading `.dev.vars.<mode>` and falling back to the existing `.dev.vars` for compatibility. This preserves the `ARCHITECTURE.md` rule that only the migration helper reads `.dev.vars`.

Environment database files will be git-ignored:

- `.dev.vars.development` — dev owner URLs, dev connector local strings, dev secrets and local tool values.
- `.dev.vars.staging` — staging owner URLs and staging eval/test settings.
- `.dev.vars.production` — production owner URLs only; no production connection strings go into Worker configuration or the repository.

`.dev.vars.example` remains committed with placeholders and documentation only. Production migrations are run separately and only after the user approves; no migration runs automatically as part of `cf deploy`.

## 5. Secrets and configuration

Secrets are never placed in `cloudflare.config.ts`, source files, committed example files or chat.

### Worker runtime secrets

Each environment gets its own distinct values for:

| Secret | Used by | Development | Staging | Production |
| --- | --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | `src/auth.ts` (Better Auth signing) | `.dev.vars.development` | Cloudflare Worker secret on `learn-mcp-step-18-staging` | Cloudflare Worker secret on `learn-mcp-step-18` |
| `CONFIRMATION_HMAC_KEY` | `src/index.ts` (sealed confirmations) | `.dev.vars.development` | Cloudflare Worker secret on `learn-mcp-step-18-staging` | Cloudflare Worker secret on `learn-mcp-step-18` |

The user sets deployed secrets in their own terminal; the assistant will supply the exact commands but will not run them or ask for the values:

```text
npx cf workers secrets update BETTER_AUTH_SECRET --worker learn-mcp-step-18-staging
npx cf workers secrets update CONFIRMATION_HMAC_KEY --worker learn-mcp-step-18-staging
npx cf workers secrets update BETTER_AUTH_SECRET --worker learn-mcp-step-18
npx cf workers secrets update CONFIRMATION_HMAC_KEY --worker learn-mcp-step-18
```

Generate fresh random values per environment. Do not reuse the step-17 values or one environment's values in another: the D1 data, sessions, confirmation tokens and signing keys must remain isolated.

### Non-secret bindings and local/CI-only variables

- `EMBEDDINGS_MODE="workers-ai"` is a plain text binding in every deployed environment; tests override it with `"test"` so they stay offline.
- `DATABASE_URL` and `ENTERPRISE_DATABASE_URL` are owner connection strings used only by migration and operator scripts, never by the Worker.
- `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `..._ENTERPRISE` are local-development-only connection strings for the dev branch.
- `ANTHROPIC_API_KEY`, `EVAL_MCP_URL` and `EVAL_MCP_TOKEN` belong to the step 17 eval script and later CI, not to Worker bindings. `EVAL_MCP_URL` will point at staging; `EVAL_MCP_TOKEN` will be a short-lived staging test token; the Anthropic key will be a scoped key stored as a CI secret later, never a personal admin key in the repo.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for CI will be GitHub Actions secrets later, with the least permissions the workflow needs. They will not be committed.

`.gitignore` already ignores `.dev.vars*` except `.dev.vars.example`, `.env*` except `.env.example`, and `hyperdrive*.json`; this will be checked again before any commit.

## 6. Implementation plan after approval

1. **Refactor `cloudflare.config.ts`** into the mode-driven function form with the environment table above. Keep shared observability, compatibility date/flags, entrypoint, exports and triggers; make resource names/IDs, domain, queue names and Workflow name mode-dependent. Use clear placeholders only for IDs that are genuinely pending and fail validation if a deployable mode still has a placeholder.
2. **Update npm scripts** in `package.json`:
   - `dev`: build widgets, then `cf dev --mode development`.
   - `build:staging` / `build:production`: build widgets, then `cf build --mode staging|production`.
   - `deploy:staging` / `deploy:production`: build widgets, then `cf deploy --mode staging|production`. Keep `deploy` as the production alias if useful for existing notes, but make its target explicit.
   - Keep the existing test, typecheck and widget build scripts; adjust the Vitest workflow test binding name only if the local mode's Workflow name requires it.
3. **Make operator scripts environment-aware** through the single `readLocalVar` helper, and document the `.dev.vars.<mode>` files in `.dev.vars.example` with placeholders only.
4. **Create the missing staging resources** after approval: staging D1, KV namespace and three queues. Apply Better Auth D1 migrations to staging. Production D1/KV/queues already exist; no production resources need to be created. Durable Objects and Workflows deploy with each Worker.
5. **Fill the pending Hyperdrive IDs and domain hostnames** in `cloudflare.config.ts` after the user supplies the IDs and confirms the domain.
6. **Deploy and verify in order:** build/deploy staging first; run the step 17 tests, cross-tenant checks, staging `npm run evals`, oracle comparison and browser check on staging; update `VERIFICATION.md` for the release commit; then, after explicit approval, deploy production and smoke-test production `/mcp` with a read call. Rollback and CI/CD are later step 18 instructions and will build on this structure.
7. **CI note for later instruction 4:** a `cf` Build Output records one mode, so staging and production need separate mode-specific builds. CI should build once for staging, deploy that prebuilt output to staging, run the staging eval gate, then build once for production from the same commit and deploy that prebuilt output after manual approval. Build steps must run `npm run build:widgets` before `cf build`, because widget HTML is generated and not read from source by Vite.

## 7. What the user must do by hand

1. **Domain (resolved):** Use the free `workers.dev` hostnames documented in section 3 instead of a custom domain, and record the fallback in `NOTES.md`.
2. **Create the Neon branches.** In the Neon Console, create `step-18-dev` and `step-18-staging` from the step-18 schema (or from `step-17` and apply the step-18 migrations), and confirm the production `step-18` branch and `stockroom_enterprise` database. Fill the owner URLs and dev connector local strings into the git-ignored `.dev.vars.development`, `.dev.vars.staging` and `.dev.vars.production` files. Do not paste secrets into chat.
3. **Create the four Hyperdrive configs.** The assistant will write git-ignored `hyperdrive.json` requests with the password left as `PASTE-PASSWORD-HERE`, one at a time for the four staging/production shared and enterprise configs. The user replaces the placeholder, runs the command in their own terminal (`npx cf hyperdrive create --body (Get-Content hyperdrive.json -Raw)` in PowerShell), gives the assistant only the printed config IDs, and deletes each `hyperdrive.json`.
4. **Set the four deployed Worker secrets.** Run the four `cf workers secrets update` commands above in the step folder in the user's own terminal, using fresh values for each environment. Put the dev values in `.dev.vars.development` yourself.
5. **Later, add CI secrets** when instruction 4 is implemented: minimal-scope `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, the scoped `ANTHROPIC_API_KEY`, and staging eval URL/token values in GitHub Actions secrets. Do not commit them.
6. **Review and approve this plan before anything is changed.** Nothing in the repository, Cloudflare account or Neon account will be altered for task 2 until then.

## 8. Questions for approval

Please confirm or change these before I implement:

1. **Domain (resolved):** No custom domain is available, so use the free `workers.dev` URLs recorded in section 3.
2. **Resource mapping:** Do you agree that the existing task 1 `learn-mcp-step-18*` resources are production, with new `staging` resources created beside them?
3. **Development environment:** Is local-only development (local D1/KV/queues/DO/Workflow + a dedicated Neon `step-18-dev` branch) what you want, or do you also want a deployed `learn-mcp-step-18-dev` Worker with its own remote resources and domain?
4. **Production branch name:** Should the production Neon branch remain `step-18` (matching the current task 1 setup), or be renamed/created as `step-18-production`?

## Addendum: CI eval token and free-route gate (approved by the learner December 26, 2026)

This revises section 5 and section 7 item 5 for instruction 4's CI workflow. It does **not** change the deployed applications, their bindings or their data.

- **Token departure (approved).** The original plan said `EVAL_MCP_TOKEN` would be stored as a GitHub Actions secret. Instead, the workflow mints its own short-lived (30-minute), read-only staging token on each run with `npm run eval:token -- --github-env "$GITHUB_ENV"` (`scripts/prepare-eval-token.ts`). The token is written only to `GITHUB_ENV` for the rest of that job and is never printed or committed.
- **Why.** A long-lived test token in GitHub would expire or need manual rotation, and holding it gives the repository a standing credential for staging. Minting on demand means every CI run uses a fresh token scoped to a read-only staging test user. The minting step needs the staging Worker's `BETTER_AUTH_SECRET` (already a Cloudflare Worker secret) to decrypt the staging D1 signing key, so it is passed as a second GitHub Actions secret, `STAGING_BETTER_AUTH_SECRET`, alongside `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Set `STAGING_BETTER_AUTH_SECRET` to the same fresh random value already installed on `learn-mcp-step-18-staging`.
- **Free-route departure (approved December 26, 2026).** The learner has no Anthropic API credits, so the bootcamp's free route applies (see `docs/classes/class-12.md`). The workflow still supports the automated gate: when the `ANTHROPIC_API_KEY` GitHub Actions secret is set, the `eval-gate` job runs `npm run evals -- --min-pass-rate 0.9` against staging. When that secret is absent, the job runs `npm run evals:check-free-route` instead, which requires the committed `evals/manual-pass.md` to record all 30 prompts in claude.ai and ChatGPT with first and final results, at least 27 of 30 final passes in each (with Claude Desktop marked P, F or `—`), a note on any failure, the metadata line filled, and the free-route reason in `NOTES.md`. Either gate blocks every production job when it fails. For the free route the learner sets only the three Cloudflare/staging secrets and leaves `ANTHROPIC_API_KEY` unset.
- **What stays the same.** No secret is committed; staging and production keep separate secrets; the release gate runs after staging deploy and before any production build or approval.
- **Approved.** The learner approved both the token-minting revision and the `REVIEW.md` release rules on December 26, 2026, and chose the free route for the automated eval gate.
