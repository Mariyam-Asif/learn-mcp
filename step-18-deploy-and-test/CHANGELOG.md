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

## Step 18 release (2026-12-27)

- **Version:** `0.1.1` release label (package metadata stays `0.1.0` to match the bootcamp step; tag the commit `step-18-done` after approval)
- **Release commit:** `0ee109f` (`step-18: add deploy pipeline and release evidence`), tested in [CI run 52100002726](https://github.com/Mariyam-Asif/learn-mcp/actions/runs/52100002726). A later upstream merge `a58655f` changed only bootcamp documentation, not Step 18 code.
- **Status:** released to production on 2026-12-27. CI staging gate passed (tests, separate staging and production builds, staging deploy, tenancy 6/6, oracle 12/12, free-route eval check), staging rollback was rehearsed and the release version restored, the release review was completed with important finding F1 explicitly accepted by the learner with a follow-up plan, and production deploy was approved and succeeded as version `0f33b9f2-710f-4b0e-b246-bb098e568ae3` (deployment `b7760fdd-2490-407d-b044-28740acc7b2c`, 2026-12-27T11:41:25Z). Production smoke test passed on 2026-12-27 (`npm run smoke:production`: 32 tools, 12 summary rows), and the production client check passed in claude.ai/Claude Desktop and ChatGPT with screenshots saved as `claude.png` and `chatgpt.png` (recorded in `VERIFICATION.md` and `NOTES.md`).

### Added

- First release through the staging-to-production pipeline with rollback rehearsal on staging.

### Verified

- Staging evidence completed on 2026-12-26/27: typecheck, architecture check, Worker tests (203), database tests (144), live cross-tenant suite 6/6, oracle comparison 12/12 with control caught, browser check 5/5, manual cross-client pass (claude.ai 28/30, Claude Desktop 28/30, ChatGPT 30/30 final) and free-route eval gate passed.
- CI staging gate passed for `0ee109f` on 2026-12-27: tests, build staging once, deploy staging (version `12daf2af-a15f-415f-8d6d-fb682eb57e54`), tenancy 6/6, oracle 12/12, free-route manual evidence check, build production once, and, after manual approval, production deploy succeeded (version `0f33b9f2-710f-4b0e-b246-bb098e568ae3`).
- Staging rollback rehearsal on 2026-12-27: rolled back from `12daf2af-…` to previous good version `8e5d6c81-…`, smoke passed, restored `12daf2af-…`, smoke passed again. Production was not changed by the rehearsal; it was released separately after approval.
- Production verification on 2026-12-27: `npm run smoke:production` passed (32 tools, 12 summary rows for Company A), and one read-only monthly sales prompt in both claude.ai/Claude Desktop and ChatGPT returned 12 rows totalling 7,589.95, with screenshots saved as `claude.png` and `chatgpt.png`.
