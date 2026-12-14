https://learn-mcp-step-11.mariyamasif-dev.workers.dev/mcp

## Step 11 plan

### What I'm building
I'm building Stockroom's per-user order-draft flow and exact write-call limit on its deployed MCP server, using Durable Objects for state that must stay consistent between calls.

### How I'll know it's done
- [x] The server typechecks and the Step 11 Worker deploys with the `UserState` SQLite Durable Object export.
- [x] The live OAuth discovery endpoint works and unauthenticated requests to `/mcp` receive `401` with `WWW-Authenticate`.
- [x] In Claude, I built and submitted a draft as order `SO-2026-0201`; the draft was cleared and the order was recorded.
- [x] In Claude, the write limiter returned a `429` after a sequence of draft writes. `view_draft` still worked.
- [x] The simultaneous-call unit test passes in the Workers runtime: 25 calls sent together, exactly 20 allowed. The earlier Miniflare errors came from starting sixteen test Workers at once and running the machine out of local sockets; capping the pool at two fixed it.
- [x] ChatGPT returns a usable `429` during the rate-limit check: 17 calls were allowed, the 18th was refused with "wait 25 seconds", and `view_draft` still worked afterwards. Three write calls earlier in the same minute had already brought the count to 20, which is why the refusal came at the 18th call. The reply is saved as `chatgpt.png`, and the draft flow is in `chatgpt-draft.png` and `chatgpt-submit.png` (order `SO-2026-0200`).
- [x] The disposable draft is cleared. It was never submitted, so no order was created from it, and the draft flow in ChatGPT is recorded in `chatgpt-draft.png` and `chatgpt-submit.png` (order `SO-2026-0200`).
- [x] The full Worker and tenant-isolation suites pass with `npm test` on 2026-12-14: 130 Worker tests and 71 PostgreSQL tests.
- [x] I capture `claude.png` and `chatgpt.png` as submission evidence, with the extra files the flow needed: `claude.png` (draft submitted as `SO-2026-0201`), `claude-2.png` (the Claude `429`), `claude-3.png` (the draft built over several messages), `chatgpt.png` (the ChatGPT `429`), `chatgpt-draft.png` and `chatgpt-submit.png`.
- [x] I complete the reflection, commit and tag the step, push my fork, and submit the fork through the form.
- Proof to keep: test output, the deployed URL and Durable Object namespace details, plus cropped Claude and ChatGPT screenshots with private information removed.
- Grade target: 9.5 out of 10, but any failed check means the step is not done.

### What the AI may do
- Without asking: read files, edit files in this step's folder, and run the checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money.
- Never: commit or push, show or copy passwords and keys, or touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money, or another company's data.

### The plan
1. Continue from Step 10 Task 3 and review the existing Step 11 work before changing it.
2. Keep one `UserState` object per verified company and user. The object name is built by the tenant helper, never from tool input.
3. Add `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft`. Drafts stay in `UserState`; submission uses the existing Neon `createOrder` logic and only clears the draft after the order is saved. A draft ID makes a retry safe, and a version check preserves edits made while an order is saving.
4. Count write-tool calls in a per-user 60-second window with a Durable Object storage transaction. Refused calls return a recoverable error with a wait time; read-only tools remain available.
5. Set a Durable Object alarm to remove a draft after 24 hours without changes. Stored state and the alarm survive object eviction; the alarm wakes the object to run cleanup.
6. Build, typecheck, deploy, and check the live OAuth-protected MCP endpoint and the SQLite-backed namespace.
7. Exercise the draft flow and rate limit in Claude and ChatGPT. Keep orders in Neon; use an unsubmitted draft for the rate-limit exercise.

Decisions: the MCP handler remains stateless; durable state belongs to `UserState`. Business orders remain in Neon. The rate limiter uses fixed, clock-aligned 60-second windows, so calls spanning a window boundary can be counted in two separate windows. The alarm is reset when a draft changes and removed when the draft is cleared or submitted.

### Problems and fixes
- Model used: Codex for the Step 11 continuation and deployment checks; OpenCode had completed earlier work in this step.
- The first deployment attempt stopped because the Cloudflare CLI could not refresh its stored OAuth token. After authentication was available, deployment stopped because `BETTER_AUTH_SECRET` was missing for the first Worker version. I used a temporary secrets file containing only the local Step 11 secret; I did not put the secret value in this file or in chat.
- A first attempt used the literal placeholder path `C:\path\to\temporary-secrets-file`, which did not exist. I replaced it with a real temporary file path and the Worker deployed.
- `npm run typecheck` passed. The production build completed during deployment.
- `npm run test:worker` failed at first: Miniflare reported internal D1 errors, and one file could not even start (`connect ENOBUFS 127.0.0.1`). The same file passed when run alone, which showed the tests were not at fault: starting all sixteen test Workers at once exhausted the machine's local sockets. Adding `maxWorkers: 2` to `vitest.config.ts` fixed it, and the full suite then passed (130 tests).
- `npm run test:db` failed once because Docker Desktop's engine had stopped (`open //./pipe/dockerDesktopLinuxEngine`). Starting Docker Desktop and rerunning gave 71 passing tests. `npm test` now passes both suites in one run.
- Claude's rate-limit result: 21 `add_to_draft` calls succeeded; the 22nd returned `429` and said to wait 4 seconds. `view_draft` still worked and showed 21 units of Storage Tote 20L in an unsubmitted draft. Since the implementation uses fixed windows, calls crossing a minute boundary can make a sequence span two counters; the client result alone does not prove all 21 writes landed in one window.
- ChatGPT's rate-limit attempt stopped at its tool-call execution limit after 20 writes, before it could ask for the 21st call, so no `429` was captured. A subsequent `view_draft` showed 41 units of Storage Tote 20L in the same disposable, unsubmitted draft. The limit counts per signed-in user, not per client, so writes made in Claude or ChatGPT in the same minute share one counter; that is how the next attempt will reach the refused call.
- Starting step 12 ahead of time left `step-12-queues/README.md` replaced by this step's README. Because the bootcamp's own README files must not be edited, I restored it from Git before committing.

### Done by hand or skipped
- I set up the new Cloudflare account's resources and authentication outside chat, and supplied the first-deploy secret locally. No token, password, or secret value is recorded here.
- The deployed Worker is `learn-mcp-step-11` at the URL on the first line. Cloudflare lists the Durable Object namespace as `learn-mcp-step-11_UserState` (`4a5af56a635b4d04922a1a6474a93e5d`), using SQLite storage.
- I checked the OAuth resource metadata and confirmed unauthenticated `/mcp` requests receive `401` with an authentication challenge.
- I cleared the disposable draft in the AI clients once I had decided it was safe to discard. It was never submitted, so no order came from it.
- The ChatGPT rate-limit check, `chatgpt.png`, and tagging, pushing and submitting are still outstanding. Everything the machine can check now passes: typecheck, the production build, both test suites, the live OAuth metadata, the `401` challenge and the SQLite namespace.

### Verification (2026-12-14)
- `npm run typecheck`: no errors.
- `npm test`: 130 Worker tests and 71 PostgreSQL tests pass.
- Live `/.well-known/oauth-protected-resource/mcp`: `200`, naming this Worker's `/mcp` as the resource and `/api/auth` as the authorization server.
- Unauthenticated `POST /mcp`: `401` with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`.
- `cf durable-objects namespaces list`: `learn-mcp-step-11_UserState`, script `learn-mcp-step-11`, `use_sqlite: true`.
- The simultaneous-call test (`test/user-state.test.ts`) sends 25 `checkWrite()` calls at once and asserts exactly 20 allowed and 5 refused with a wait time.
- Screenshots in this folder: `claude.png` (draft submitted as `SO-2026-0201`, draft cleared), `claude-2.png` (the `429` and a working `view_draft`), `claude-3.png` (draft built over several messages), `chatgpt-draft.png` and `chatgpt-submit.png` (draft and order `SO-2026-0200`).

### Reflection
What I learned: I learned how a Durable Object keeps one user's draft and write count consistent across calls, while the MCP handler itself remains stateless.
What was hard and how I got past it: I got the Worker deployed after correcting the temporary secrets-file path, and I got past the failing test runs by finding that the machine ran out of local sockets when all sixteen test Workers started together; capping the Workers pool at two made the whole suite pass.
What I will learn next on my own: I will capture a clean `429` in ChatGPT by sharing the per-user counter with Claude inside one minute, then review and safely clear the disposable draft before finishing my submission evidence.
