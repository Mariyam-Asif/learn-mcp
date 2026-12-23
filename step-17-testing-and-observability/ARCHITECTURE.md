# Architecture

This Worker is **`learn-mcp-step-17`**, a stateless remote MCP server for Stockroom's sales assistant. One request arrives at `/mcp`, the token is verified, the tenant is resolved once, and the MCP handler runs tools, resources, prompts and widgets for that company. Queues and a Workflow do the work that must outlive a request.

The boundaries below are the rules every change must stay inside. They exist because coding agents write most of the code and nobody reads every line. `scripts/check-architecture.sh` is a tripwire for the rules a text search can check; it is evidence, not proof.

## 1. Database transactions and the tenant

**Rule.** Within the Worker source, `src/database.ts` is the only module that creates a PostgreSQL client, runs `BEGIN` / `COMMIT` / `ROLLBACK`, or calls `set_config('app.tenant_id', ...)`. `src/tenant-router.ts` is the only runtime module that calls `forTenant` or exposes `withTenantDatabase`; every tool, resource, queue consumer and Workflow step reaches business data through `withTenantDatabase`. Type-only `import type { Client } from "pg"` is allowed in query modules, because it disappears at runtime.

**Why.** One place opens the transaction and sets the verified company, so row-level security and the explicit `org_id` filters cannot disagree. A tool that opens its own connection could forget the tenant, use the wrong tier, or leave a transaction half-open.

**Exception.** `scripts/migrate.ts` is the operator-only migration runner. It applies SQL DDL with the owner connection and the operator-supplied `MIGRATION_ORG_ID`, so it opens its own migration transaction with `createPostgresClient` and `set_config`. It never serves an MCP request and is not part of the Worker runtime. No other script opens a transaction directly; admin scripts use the exported helpers.

The check also allows `ROLLBACK TO SAVEPOINT` inside the import consumer, because that rolls back one order inside the tenant transaction that `withTenantDatabase` already opened. It does not open or close the transaction.

## 2. KV keys and Durable Object names

**Rule.** `src/tenant.ts` is the only module that defines or builds tenant-scoped keys and object names:

- `tenantKey(ctx, ...parts)` builds every Workers KV key, always starting with the verified company: `org:<orgId>:...`.
- `tenantObjectName(ctx)` builds every per-user Durable Object name: `org:<orgId>:user:<userId>`.

No other source file may construct an `org:...` key or object name by hand. The settings KV binding `learn_mcp_step_17_settings` is used only by `src/company-settings.ts`, and only with `tenantKey`. Durable Object resolution happens only through `userStateFor` in `src/user-state.ts`, which calls `tenantObjectName`. Durable Object storage keys such as `draft` and `writeLimit` are private constants inside one already-scoped object, not tenant-scoped names.

**Why.** A key or object name is an address. If tool code could build one from input, a caller could guess or forge another company's address. The tenant helpers make the company the first segment and refuse separators in a segment.

## 3. Reading secrets from `env`

**Rule.** In `src/`, only `src/auth.ts` reads `env.BETTER_AUTH_SECRET`, and only `src/index.ts` reads `env.CONFIRMATION_HMAC_KEY` (it passes the key to the confirmation codec). No other Worker module reads those secret names or touches `process.env` or `.dev.vars`.

In `scripts/`, only `scripts/migrate.ts` touches `process.env` or reads `.dev.vars`, through its shared `readLocalVar()` helper. Other scripts ask for a value with `readLocalVar()`; they do not parse the file or the environment themselves.

Non-secret configuration and bindings (`EMBEDDINGS_MODE`, `AI`, D1, KV, Hyperdrive, queues and Workflows) are not covered by this secret rule, but they still belong to the module that owns them.

**Why.** A secret that is read in many places is hard to rotate and easy to log. `.dev.vars` is git-ignored, deployed secrets are set with `cf workers secrets update`, and telemetry never records values.

## 4. Folder imports

| From | May import | Must not import |
| --- | --- | --- |
| `src/` (Worker runtime) | `src/`, Worker libraries, `skills/**/*.md?raw`, built `widgets/dist/*.html?raw` | `scripts/`, `test/`, `widgets/` source files, `node:*`, `process` |
| `widgets/` (browser UI) | `widgets/` including `shared/`, React, `@modelcontextprotocol/ext-apps` | `src/`, `scripts/`, `test/`, `pg`, `cloudflare:*`, `node:*` |
| `scripts/` (Node admin and eval tools) | `scripts/`, `src/`, root build config (`vite.widgets.config.ts`), Node built-ins, external packages | `test/`, `widgets/` source files |
| `test/` | `test/`, `src/`, `scripts/`, `widgets/`, test and runtime packages | Nothing imports `test/` from outside `test/` |

**Why.** The Worker bundle must not pull in Node-only code or browser source. Widgets run in a sandboxed iframe and must not reach server modules or the database driver. Scripts are operator tools, not request code, and tests are allowed to reach into everything so they can prove it.

`src/widgets.ts` imports the **built** HTML files from `widgets/dist/` as raw strings; it never imports a widget's React source. `src/skills.ts` imports the shared skill Markdown as raw text.

## 5. Tool inputs never carry the tenant

**Rule.** No tool input schema has an `orgId` or `userId` field, and no tool takes a company, user, database tier or connection string as an argument. The company and user come only from the verified token, resolved once by `src/tenant.ts`. Background work carries the tenant in an internal envelope (`orgId`, `userId`, `requestId`) and re-checks membership before it acts; that envelope is not a tool input.

**Why.** A model can pass any argument. If the company were an argument, a prompt injection or a confused model could ask for another company's data. The tenant is a property of the connection, not a parameter.

## What `scripts/check-architecture.sh` checks

The script searches the source for the searchable parts of these rules and prints the rule, file and line for each crossing. It fails if a required folder is missing, if a search cannot run, or if it finds a violation. Run it locally with `bash scripts/check-architecture.sh`; the CI workflow runs it beside the typecheck and tests.

It is intentionally conservative about what it claims:

- It is a text search, not a TypeScript parser. Aliases, re-exports, dynamic `import()`, generated code and runtime construction can cross a boundary without matching the patterns.
- It cannot prove tenant isolation, that every SQL query has an `org_id` filter, or that row-level security is enabled. It only checks the named source-level boundaries.
- It cannot tell a real secret from a placeholder, and it does not scan `.dev.vars`, CI files, the Cloudflare configuration or Git history for secrets.
- It cannot check dependencies, package scripts, bindings or the SQL schema and policies.
- It cannot verify a tool input schema that is assembled indirectly or by composition; the `orgId`/`userId` check reads `inputSchema` blocks and schemas named `*Input`.
- It does not run the app, the tests or the eval set.

## Changing a boundary

A rule and the code it governs change in separate commits. The rule change gets its own review, then the code follows. Never weaken a rule just to make a crossing pass: if the rule is wrong, say why and change the rule first. If the check fails on code that has not changed, decide whether the rule or the code is wrong before touching either.
