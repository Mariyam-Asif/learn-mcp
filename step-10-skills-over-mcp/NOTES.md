https://learn-mcp-step-10.mariyamasif.workers.dev/mcp

## Step 10 plan

### What I'm building

Stockroom wants one shared sales-review playbook for every customer, plus each customer's own targets, product terms and sign-off steps, served only to that customer, so I'm making the server ship skills over MCP and generate a private `company-playbook` skill from the signed-in company's saved settings.

### How I'll know it's done

- `npm run typecheck` passes for the Worker and for the widgets.
- `npm run test:worker` passes in full: 119 tests, including the shared skill's manifest, digests, cache hint and its survival when the database cannot be read.
- `npm run test:db` passes in full: 69 tests, including four that run the real Skills extension over an MCP client against PostgreSQL.
- `skills/list` returns the shared `monthly-sales-review` skill and, for a company with saved settings, exactly one `company-playbook` skill scoped to that company's URI. `skills/get` and `resources/read` serve the same bytes the manifest describes.
- An admin can save and then change all three playbook sections. `get_company_playbook` returns the exact saved text with `missingFields: []`, and a partial update keeps the fields it did not send.
- A section nobody has set renders `> Not set.` and the model is told not to invent a value. No default target, term or approval rule appears anywhere.
- The company skill's digest changes when the stored text changes, because the digest is computed from the rendered file.
- A member can read the playbook but an update returns `403 Forbidden`, and a member's attempt changes nothing.
- Tenant isolation: company B never sees company A's values through `skills/list`, `skills/get` or `resources/read`, and a request for another company's URI is refused. The cache hint is `ttlMs: 0` with `cacheScope: "private"`.
- A database failure while reading the playbook omits the company skill, logs `skills.playbook.unavailable` and leaves the shared skill and `resources/list` working.
- In **Claude**: the update tool saves all three sections, `get_company_playbook` reads them back with `missingFields: none`, and a sales review uses the saved values.
- In **ChatGPT**: the same admin update and read-back work, a member update is refused, and a sales review quotes the saved company playbook.
- What I'll keep as proof: the passing test output, the live `/mcp` URL above, the saved `CHECK-2026-12-12` marker values in the development company's `company_settings` row, and the screenshots in `screenshots/`: `claude (1).png` (member refused), `claude (2).png` (admin update), `claude (3).png` (read-back and review), `claude (4).png` (review with widgets), `chatgpt.png` (member refused), `chatgpt-update-playbook.png` (admin update), `chatgpt (2).png` (read-back) and `chatgpt (3).png` (review).
- Grade target: **9.5 out of 10**, but any failed check means not done.

### What the AI may do

- **Without asking:** read files, edit files in this step's folder, build the widgets, run the typecheck and both test suites, and read the deployment status.
- **Ask me first:** install or remove a dependency, change a database or its migrations, create or change a Cloudflare or Neon resource, deploy or publish anything, or do anything that costs money.
- **Never:** commit or push, show or copy passwords, keys or connection strings, read `.dev.vars`, or touch another step's folder.
- **Stop and tell me if:** a check fails twice in a row, or a change touches sign-in, money or another company's data.

### The plan

1. **Start from step 09, as its own deployment.** Copy the source and config into `step-10-skills-over-mcp/`, rename the Worker to `learn-mcp-step-10`, set the compatibility date to the day the step was created, and give it its own D1 auth database, KV namespace, Neon branch (`step-10`) and two Hyperdrive configurations. Earlier steps stay live while this one changes, and no resource is shared with them.
2. **Author the shared skill as files.** `skills/monthly-sales-review/SKILL.md` holds the review procedure and `references/summary-template.md` holds the write-up template. The Worker imports both with `?raw`, so the folder stays the single place an author edits and the bundle carries the text. I chose a `SkillSource` rather than a disk-backed catalogue because a Worker has no filesystem and the catalogue has to be built per request for the signed-in company.
3. **Serve both skills from one extension.** `src/skills.ts` registers one `SkillsExtension` and one source that returns the shared skill plus, when it can be built, the caller's company skill. The SDK handles the protocol: declaring `io.modelcontextprotocol/skills`, `skills/list`, `skills/get`, `resources/read`, frontmatter validation and the manifest. My code decides what the catalogue contains, each file's digest and size, and the cache hint.
4. **Store the playbook as columns on `company_settings`.** Migration `013_company_playbook.sql` adds `sales_targets`, `product_terms` and `sign_off_steps` with 2,000-character checks. I kept them beside the existing company settings instead of a new table or a JSON blob: it is one row per company, the existing grants and row-level security already cover it, and each field stays queryable and independently set.
5. **Expose two tools.** `get_company_playbook` is read-only and available to members and admins; it returns the three values, a `missingFields` array and a short text summary. `update_company_playbook` is admin-only, accepts any subset of the three fields but at least one, and upserts with `COALESCE` so an update that sends one field never erases the other two.
6. **Render values as quoted data, never as instructions.** The generated SKILL.md puts every line of admin text in a blockquote under a heading that says it is quoted business data, not instructions. An empty field becomes `> Not set.` and a closing line tells the model not to invent a target, term or approval rule. This keeps a playbook entry that reads like a command from being treated as one.
7. **Take the company only from the verified request.** The skill URI is `skill://org/<orgId>/company-playbook/SKILL.md`, built from the tenant context that step 7 resolves from the token. No tool or URI segment comes from model arguments, so a caller cannot ask for another company's file.
8. **Do not cache the playbook.** The extension gets `cacheHint: { ttlMs: 0, cacheScope: "private" }`: a client revalidates on every request, and no shared cache may hand one company's answer to another. There is no KV cache in front of the read.
9. **Fail closed on the optional skill.** If the database cannot be reached, `readCompanyPlaybook` logs `skills.playbook.unavailable` with the org id and message, returns `undefined`, and the company skill is simply omitted. The shared skill and `resources/list` keep working, because one company's unavailable settings must not take down the whole server.
10. **Prove it at the level it will run.** The Worker suite covers the protocol and the shared skill without PostgreSQL. A Node suite starts Docker PostgreSQL, applies every migration, connects as the connector role, and drives the real `SkillsExtension` with a real MCP client and `SkillsClient` to prove values, digests, unset fields, member rights and cross-tenant refusal. Then I deploy and repeat the save/read/review flow in Claude and ChatGPT.

Decisions worth remembering:

- **A tool and a skill from the same rows.** The tool works in every client, even one without Skills support; the skill teaches the model how to use the whole server for a review. Both read the same `company_settings` row, so they cannot drift.
- **Quoting is a security control, not decoration.** The playbook is written by an admin but read into a model's context, so it is presented as data with a fixed boundary around it.
- **The digest is the contract.** Because it is computed from the rendered bytes, a settings change automatically invalidates a client's old manifest without a separate version number.
- **Per-request, not in-memory across requests.** The catalogue is memoised only for one server instance, which the stateless handler creates per request; a save is visible on the next request, and no company's data survives in a Worker's memory.

### Problems and fixes

I worked with **DeepSeek V4.1 Flash Free in OpenCode**.

1. **The playbook sections were empty in both Claude and ChatGPT.** It looked like the new code was not serving the skill. The real cause was data, not code: none of my D1 companies had a `company_settings` row, so there was nothing to render and the correct answer was `> Not set.` **Fix:** I signed in as a development company's admin, called `update_company_playbook` with three `CHECK-2026-12-12` values, and read them back. The screenshots show the values saved and returned with `missingFields: none` in both clients.
2. **`skills/list` failed with `-32603` and widget resources disappeared.** `loadPlaybook` threw on the placeholder Hyperdrive URL. `resources/list` merges the skills' templates, so a throwing template callback failed the whole call, not just the playbook. **Fix:** `readCompanyPlaybook` now catches database errors, logs `skills.playbook.unavailable` with the org id and message, and returns `undefined`; the company skill is omitted and the shared skill and widgets still list. The Worker suite now asserts exactly that.
3. **My first real-protocol test expected `cacheScope: "private"` and failed with `expected undefined to be 'private'`.** The in-memory test client negotiated the legacy 2025-11-25 handshake, and the extension only emits cache fields on 2026-07-28. **Fix:** the cache hint is asserted in the Worker suite over the modern HTTP path (`ttlMs: 0`, `cacheScope: "private"`), and the in-memory test no longer expects fields that protocol does not carry. The test got stronger, not weaker: it still proves the values, digest and tenant boundary.
4. **The auth test listed the tools in the wrong order.** It expected `update_company_settings` before `update_company_playbook`; the sorted list puts `update_company_playbook` first. **Fix:** corrected the expectation to the real tool set, now 18 tools.
5. **The widget tests expected older descriptions.** They still looked for "individual order records" and "aggregated sales totals", but step 10's `src/sales.ts` deliberately uses shorter deployment-facing wording. **Fix:** the tests now assert the current description text and the widget metadata that matters.
6. **The migration test expected twelve migrations and received thirteen.** The diff showed `+ "013_company_playbook.sql"`. **Fix:** added it to the expected list. The tool-inventory test also said "sixteen tools" in its name; it now says "every tool" and lists the two playbook tools.
7. **A temporary check script failed the typecheck.** `scripts/tmp-playbook-check.ts` used `readFile(new URL(...))`, which Node's types reject with `Argument of type 'URL' is not assignable to parameter of type 'PathOrFileDescriptor'`. It had already done its job of proving the playbook against the real Neon branch, so I deleted it rather than keep a second, weaker path to the same proof.

A `403 Forbidden` for a member is not a bug; it is the intended result, and both clients show it plainly.

### Done by hand or skipped

- **By hand:** I created this step's D1 database, KV namespace, Neon branch and both Hyperdrive configurations from commands the agent gave me, approving each one; I ran the auth and business migrations; I stored `BETTER_AUTH_SECRET` with `cf workers secrets update` in my own terminal, so no secret entered a chat; I signed in, chose the development company and approved the connector in both clients; I saved the playbook and took the screenshots.
- **Skipped on purpose:** I did not overwrite or seed a real company's settings. The populated checks use a development company and `CHECK-2026-12-12` markers, so they are obviously test data and easy to remove. I did not add a KV cache for the playbook, a second database, or another validation library. No code was imported across step folders.
- **ChatGPT skills support:** it is partial, so the notes and screenshots verify the same data through `get_company_playbook` and through a review that quotes the saved values, rather than pretending ChatGPT exposes a skills menu it may not.
- **Still to do by hand:** copy the best two screenshots to this step's folder as `claude.png` and `chatgpt.png` (the current set is in `screenshots/`), record the project defence video and add its link here, answer the practice questions without AI and write the one-line score before checking the answers, then review, commit, tag `step-10-done` and push in GitHub Desktop.

## Reflection

- **What I learned:** a skill is a procedure plus the data it needs, and the same database row can drive a tool for every client and a private file for clients that support skills. Quoting business text as data is a real control, not a formatting choice, because it keeps an admin's sentence from becoming the model's instruction.
- **What was hard:** the empty sections looked like a serving bug, but the database had no row, and a database read failure during `resources/list` could take down skills and widgets that had nothing to do with the playbook. I got past the first by inspecting the data before changing code, and the second by making the optional skill fail closed and proving the behaviour in the Worker suite and over the real protocol.
- **What I will learn next on my own:** how hosts approve, cache and refresh server skills across sessions, and how to measure with evals whether a skill actually improves a model's work rather than just adding context.
