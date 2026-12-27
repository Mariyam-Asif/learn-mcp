# Changelog

All notable changes to the Stockroom sales assistant server are recorded here. Each production release uses a version tag and a short entry. Dates are UTC.

## [Unreleased]

### Added

- Staging and production environments from one `cloudflare.config.ts`: separate Worker names, D1 databases, KV namespaces, Queues, Workflows, Hyperdrive configs and secrets per environment; local-only development.
- `npm run build:staging`, `npm run build:production`, `npm run deploy:staging`, `npm run deploy:production`, and prebuilt deploy scripts for CI.
- `.github/workflows/step-18-deploy.yml`: every push runs typecheck, the architecture check and both test suites; `main` deploys staging once, runs the live cross-tenant, oracle and eval gates (minimum 90% pass rate), then builds production once and waits for a reviewer in the `production` GitHub environment.
- Release gate and release documentation: `RELEASE_CHECKLIST.md`, `REVIEW.md`, `CHANGELOG.md`, the staging release evidence in `VERIFICATION.md`, and the cross-client manual pass in `evals/manual-pass.md`.
- Live verification scripts: `verify:tenancy`, environment-aware `verify:oracle` and `smoke-mcp`, and `eval:token` (short-lived read-only staging token minted per CI run).
- Free-route eval gate (`npm run evals:check-free-route`) for learners with no Anthropic API credits: with `ANTHROPIC_API_KEY` unset, CI checks the committed 30-prompt manual cross-client pass and reason instead of calling the Claude API.

### Changed

- Operator scripts and the Worker telemetry read the active environment's queue and Workflow names from bindings, so staging and production never share a queue consumer or Workflow name.
- `readLocalVar` selects `.dev.vars.<mode>` (development, staging, production) and falls back to `.dev.vars`.

## Step 18 release (planned)

- **Version:** `0.1.1` (package remains `0.1.0` until the release commit; tag the commit `step-18-done` after approval)
- **Release commit:** fill in the short hash when the release commit is created
- **Status:** staging browser check (5/5, ChatGPT web), oracle comparison (12/12), live cross-tenant suite (6/6) and the 30-prompt manual cross-client pass (claude.ai 28/30, Claude Desktop 28/30, ChatGPT 30/30 final; free-route gate passed) are complete on staging; awaiting release commit, CI staging gate, release review, staging rollback rehearsal and production approval

### Added

- First release through the staging-to-production pipeline with rollback rehearsal on staging.

### Verified

- Staging evidence completed before the release commit (2026-12-26/27): typecheck, architecture check, Worker tests (203), database tests (144), live cross-tenant suite 6/6, oracle comparison 12/12 with control caught, browser check 5/5, manual cross-client pass and free-route eval gate passed. The CI staging gate and release review are still to run for the release commit.
