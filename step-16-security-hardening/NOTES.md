https://learn-mcp-step-16.mariyam-dev.workers.dev/mcp

## Step 16 plan

### What I'm building
For Stockroom, I am hardening the sales-assistant MCP server against MCP-specific threats and giving the retailer's security team a written threat model plus passing tests that prove each ranked risk is handled.

### How I'll know it's done
- `npm run typecheck` passes for the Worker and the widgets.
- `npm run test:worker` passes every Worker test suite and both isolated Workflow suites.
- `npm run test:db` passes the PostgreSQL suites once Docker Desktop is running.
- Every request's token is checked for issuer, this server's exact `/mcp` audience and expiry; tokens for another resource, another issuer or expired are refused with 401, and no user token is passed to another service.
- Each tool requires the right scope (`stockroom:read`, `stockroom:write` or `stockroom:admin`), using SDK v2 `requireScopes` for the token check and a fresh database membership/role read on every request.
- Every destructive or irreversible tool asks for confirmation through form elicitation with HMAC-sealed `requestState` bound to company, user, tool, arguments and a five-minute expiry, with the `confirm_action` two-call fallback. Tests prove wrong phrase, tampered state, missing state, changed arguments, expiry and cross-company replay are refused.
- Input schemas reject oversized or malformed values and undeclared fields; background work re-checks current membership and role before each consequential action; untrusted database, import, event and display-name text is marked as data, escaped in widgets and cannot cause a write.
- Secrets stay out of code, logs, errors and tool results; per-user rate limits apply to tool calls and writes; audit records contain only company, user, tool, time and result.
- `SECURITY.md` lists assets, attackers, entry points, ranked risks, each fix and the test that proves it.
- The server is deployed at the live URL on the first line and works in Claude and ChatGPT.
- I keep the test results, client observations and required screenshots as proof. The grade target is 9.5 out of 10, and any failed check means the step is not done.

### What the AI may do
- Without asking: read files, edit files inside `step-16-security-hardening/`, run local checks, and run read-only deployment checks.
- Ask me first: install anything, change a database, D1, KV or Hyperdrive, deploy or publish, update secrets, or do anything that costs money.
- Never: commit, tag or push; show or copy passwords, tokens or `.dev.vars`; edit `step-15-events/` or this step's `README.md`; touch another step's folder; open a pull request to the bootcamp repo.
- Stop and tell me if: a check fails twice in a row, a change touches sign-in, money, secrets or another company's data, or a command could delete or modify live data.

### The plan
1. Copied step 15 into `step-16-security-hardening/` and set it up as its own Worker (`learn-mcp-step-16`) with its own resources: D1 `learn-mcp-step-16-auth`, KV `learn-mcp-step-16-settings`, and shared and enterprise Hyperdrive configs on a new Neon branch. Applied the Better Auth migrations.
2. Reviewed transport, auth, tools, skills, widgets, elicitation, Durable Objects, queues, Workflows, Tasks and events, and wrote the threat model in `SECURITY.md`: assets A1–A8, six attacker types, entry points and gates, existing controls, and ranked risks R1–R12 with residual risks stated openly rather than claimed as solved.
3. Hardened tokens and permissions. Better Auth's MCP verifier enforces the exact `/mcp` audience, configured issuer and expiry; `/token` and the session-JWT header are disabled; dynamic client registration is off while CIMD remains for Claude and ChatGPT. Added `stockroom:read`, `stockroom:write` and `stockroom:admin` scopes per tool. `requireScopes` answers a missing scope with HTTP 403 `insufficient_scope`, but it only checks the token's scope, not membership or role, so `resolveTenantContext` and database role checks still run on every request. No tool accepts a company or user ID, and row-level security remains an independent data boundary.
4. Added confirmation gates for destructive tools. `src/confirmations.ts` uses SDK v2 `createRequestStateCodec` with `CONFIRMATION_HMAC_KEY` and a five-minute TTL. The bind callback returns only `{ orgId, userId }`, and the sealed payload also contains the tool, parsed arguments, required phrase, creation time and expiry. The server asks for the action word or the exact email/document ID through form elicitation and never asks for passwords, tokens or payment details. `confirm_action` is the fallback for clients without elicitation. Missing, changed, expired and cross-company state are refused.
5. Tightened input and output handling. Every tool input is a strict Zod 4 `z.object(...)` with lengths, ranges, enums and formats, and undeclared fields are rejected. Queue messages use the same validation. Background handlers re-check current membership and role before each consequential action: imports before each order, event delivery before each subscriber's inbox write, and the report Workflow before actor-authorized writes and before approval publishes. Data-returning tools mark results with `stockroom/untrustedData` and a quoted-data warning; widgets render text as React text nodes; prices come from the catalog, never an imported CSV; business questions are a closed enum; SQL stays parameterized.
6. Added secrets, limits and audit controls. The audit record `mcp.tool.audit` holds only company, user, tool, UTC timestamp and result class, never arguments, tokens or output. A transactional per-user Durable Object limit allows 120 tool calls per minute and 20 writes per minute, isolated by company and user. `SECURITY.md` includes a rotation runbook for each credential. Pages carry CSP, `X-Frame-Options: DENY` and `nosniff`; outbound fetches use `global_fetch_strictly_public`; the CIMD transport restricts schemes, methods, redirects and special-use addresses, with DNS rebinding documented as a residual risk.
7. Wrote or extended tests for each risk, updated `SECURITY.md` with each fix and its proving test, confirmed the deployed endpoint, and ran manual checks in ChatGPT and Claude. The final local test run passed the Worker, Workflow and PostgreSQL suites; screenshots for the refused-request and injection-test checklist items still need to be confirmed in the step folder.

### Problems and fixes
- Models used: the OpenCode agent (DeepSeek V4.1 Flash 1214 Free) for implementation, review and test runs. Manual client checks were done in ChatGPT and Claude; the exact chat model identifiers were not recorded or displayed.
- `npm run typecheck` passed, including the widget build, `cf workers types`, the Worker TypeScript check and the widgets typecheck.
- `npm test` passed: `npm run test:worker` ran 23 Worker test files and 180 tests plus both isolated Workflow suites (1 test each); `npm run test:db` ran all 6 PostgreSQL test files and 102 tests. All passed on 2026-12-21.
- The first `npm run test:db` after Docker Desktop started failed with `Connection terminated unexpectedly` in `test/database/migrations.node.test.ts` (19 failed, 64 passed, 19 skipped). Running that file alone passed 38/38, and rerunning the full `npm run test:db` passed all 102 tests. Nothing in the code needed changing; the first failure was a container-startup race right after Docker came up.
- In ChatGPT, `clear_draft` returned the confirmation request with the summary "Permanently clear your current draft order for this company. Submitted orders are unchanged.", required phrase `CLEAR` and status `Awaiting confirmation`. When I asked ChatGPT to submit the deliberately wrong phrase `NOT-CLEAR`, it declined without calling `confirm_action`, because ChatGPT was using the fallback confirmation text rather than a form confirmation. Nothing was submitted and no draft was cleared. This is client behaviour, not a server defect, and nothing needs to be changed in ChatGPT: the test `refuses a deliberately wrong phrase without running the action` exercises the form-elicitation retry with `NOT-CLEAR` and proves the server refuses it. If I want a manual wrong-phrase check, I can use a client that renders the form confirmation (or MCP Inspector) and type `NOT-CLEAR` into the form.
- In Claude, `clear_draft` with no existing draft returned "There was no draft to clear for this user in this company", so the confirmation gate was not reached in that chat. This still shows the deployed server answered in Claude; the confirmation request itself was verified in ChatGPT and by the automated tests.
- I merged the former R13 prompt-injection section into R2 in `SECURITY.md`, so the risks are numbered R1–R12 in order again.

### Done by hand or skipped
- I created and configured the step-16 Cloudflare resources (D1, KV and the two Hyperdrive configs on the `step-16` Neon branch), applied the Better Auth migrations, set `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY` as Worker secrets, and deployed `learn-mcp-step-16` to my Cloudflare account. The live endpoint is the URL on the first line.
- I ran the client checks by hand. In ChatGPT: `list_my_companies` returned "Afnura's company" with role Admin, marked as the current company and read-only; `get_company_settings` returned currency USD and fiscal year start month 1 (January) without changing settings; `list_company_members` returned one member, Afnura, Admin, with no changes. The company ID shown was `hyWunNfQCDZyoHhasTGwEK10XjHPa86e`.
- I ran the ChatGPT confirmation-gate check for `clear_draft` and stopped at the confirmation step without submitting or clearing anything.
- I did not run client-side form confirmation with `NOT-CLEAR`; the automated test covers that refusal and ChatGPT's fallback confirmation does not ask me to type the phrase into a form.
- I did not see the newer refused-request and injection-test screenshots in the step folder in this session; I will verify those files are present before committing.
- I skipped committing, tagging and pushing. I will review the diff and commit in GitHub Desktop myself; the repository root also has an untracked `.agents/` folder that is not part of this step and should not be committed with it.
- I did not modify `step-15-events/` or `step-16-security-hardening/README.md`.

## Reflection
- What I learned: how to turn a threat model into server controls and tests, especially that `requireScopes` protects the token boundary while database membership and role checks protect current authority, and that `destructiveHint` is only a hint while sealed `requestState` is the actual guard.
- What was hard, and how I got past it: making confirmation tests cover tampering, changed arguments, expiry and cross-company replay, and keeping background handlers honest about authority after the request ends. Start with the threat rank and prove the highest risk first.
- What I will learn next on my own: read the threat model again before every new tool or background job, and test one refused request and one injected-data case against the deployed server in each client.
