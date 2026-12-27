# Observability: where to look when something breaks

This step has two deployed Workers that share the same code and observability settings:

- **`learn-mcp-step-18`** (production): `https://learn-mcp-step-18.mariyam-dev.workers.dev/mcp`
- **`learn-mcp-step-18-staging`** (staging): `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp`

This Worker is **`learn-mcp-step-18`**. It writes structured logs to **Workers Logs** and custom spans to **Workers traces**, both with the full output persisted in Cloudflare Observability. Logs and traces are kept for seven days. New data usually appears in the dashboard or query API within 15 to 60 seconds. Always filter by the exact Worker name: staging logs have `$metadata.service = "learn-mcp-step-18-staging"` and must never be read as production traffic.

The configuration lives in `cloudflare.config.ts`:

```ts
observability: {
  enabled: true,
  headSamplingRate: 1,
  redactQueryString: true,
  logs: { enabled: true, headSamplingRate: 1, invocationLogs: true, persist: true },
  traces: { enabled: true, headSamplingRate: 1, persist: true },
}
```

Sampling is 100% so a problem is never hidden by sampling while the server is small. Lower `headSamplingRate` only when volume or cost calls for it, and remember that sampled-out requests leave no logs or spans.

## Privacy rules for telemetry

Telemetry must never contain secrets or full personal data.

- **Never log** tool arguments, tool results, prompt text, search text, email addresses, names, tokens, cookies, connection strings, OAuth codes, exception messages or stack traces.
- **Allowed identifiers** are opaque IDs only: `orgId`, `userId`, `requestId`, `reportId`, `importId`, `taskId`, `eventId` and the fixed tool/event names.
- The tool audit record is an allowlisted object built in `src/audit.ts`; `src/scopes.ts` measures it around every registered tool (including confirmation and app tools).
- Span attributes in `src/telemetry.ts` are bounded metadata: operation names, queue/workflow names, tenant tier/database key, counts, outcomes, tool names/scopes and fixed error classifications. A failed span records only `error.type = "operation_failed"` and the exception name `OperationError`, never the exception's message.
- Request URLs have their query strings redacted (`redactQueryString: true`). That does not make it safe to put secrets in URLs or logs.

## 1. Every tool call: `mcp.tool.audit`

`src/scopes.ts` wraps every tool callback and writes one structured audit event in `finally`, even when the call errors or is rate-limited:

```json
{
  "event": "mcp.tool.audit",
  "timestamp": "2026-12-22T12:00:00.000Z",
  "orgId": "opaque-company-id",
  "userId": "opaque-user-id",
  "tool": "list_orders",
  "result": "success",
  "errorType": null,
  "durationMs": 42
}
```

Fields:

| Field | Meaning |
| --- | --- |
| `tool` | Registered MCP tool name, including app tools and `confirm_action`. |
| `orgId`, `userId` | The verified company and user from the token, never tool input. |
| `durationMs` | Whole milliseconds spent in the wrapper, from before the rate-limit check to the callback finishing; clamped to `0..86400000`. |
| `result` | `success`, `error` (the tool returned `isError: true`) or `rate_limited`. |
| `errorType` | `null` on success, `tool_error` for a returned tool error, `rate_limited` for a limit refusal, or `exception` when the callback threw. Never contains a message or stack. |

The audit event is emitted inside the `mcp.tool` span, so Workers Logs normally associates it with the same trace ID and invocation as the request.

Other application log events already in the server (all without arguments, rows or exception messages):

- `tenant.route` — which database binding, tier and database key served a company data call.
- `order_import.message_done`, `order_import.message_retry`, `order_import.invalid_message`, `order_import.invalid_dead_letter`, `order_import.dead_letter_ignored`, `order_import.dead_letter_recorded`, `order_import.dead_letter_retry` — import queue progress and dead-letter handling.
- `event.outbox_publish_pending`, `event.delivery_retry` — event outbox and delivery queue trouble.
- `user-state.draft-expired`, `skills.playbook.unavailable` — Durable Object and skill-store lifecycle.
- Fixed failure logs from tools and helpers use `{ "failure": "operation_failed" }` or a fixed missing-field reason; they never copy the caught error.

## 2. Traces and custom spans

Spans are created with Cloudflare's `tracing.enterSpan()` API. `src/worker-telemetry.ts` connects the runtime API to the helpers in `src/telemetry.ts`; Node-only scripts and tests use the same helpers with no tracer and the operation runs unchanged.

A typical tool request nests like this:

```text
fetch /mcp (automatic handler span)
└─ mcp.tool (mcp.tool.name, mcp.tool.scope, result, error_type)
   ├─ database.tenant_transaction (tenant.tier, tenant.database, db.binding)
   │  ├─ database.resolve_tenant_route
   │  └─ database.postgres_operation
   ├─ database.membership_lookup (db.system = d1)
   ├─ queue.send / queue.send_batch
   └─ workflow.create / workflow.get_status / workflow.send_event / workflow.terminate
```

Span reference:

| Span | Where | Useful attributes |
| --- | --- | --- |
| `mcp.tool` | `src/scopes.ts` | `mcp.tool.name`, `mcp.tool.scope`, `mcp.tool.result`, `mcp.tool.error_type` |
| `database.tenant_transaction` | `src/tenant-router.ts` | `db.system=postgresql`, `tenant.tier`, `tenant.database`, `db.binding` |
| `database.resolve_tenant_route` | `src/tenant-router.ts` | `tenant.tier`, `tenant.database` |
| `database.postgres_operation` | `src/database.ts` | `db.system`, `db.operation` |
| `database.membership_lookup` | `src/tenant.ts`, `src/event-delivery.ts` | `db.system=d1` |
| `queue.send`, `queue.send_batch` | `src/event-delivery.ts`, `src/imports.ts` | `messaging.destination.name`, batch message count |
| `queue.process`, `queue.process_dead_letter` | `src/event-delivery.ts`, `src/import-consumer.ts` | `messaging.destination.name`, `messaging.outcome=ack\|retry` |
| `queue.batch` | `src/index.ts` queue handler | `messaging.destination.name`, batch message count |
| `workflow.create`, `workflow.get_status`, `workflow.send_event`, `workflow.terminate` | `src/reports.ts` | `cloudflare.workflow.name`, operation, `workflow.run_status` |
| `workflow.step` | `src/sales-report-workflow.ts` | `cloudflare.workflow.name`, `cloudflare.workflow.step.name` |

The workflow steps also contain the tenant database and membership spans for the work each step performs.

**Queue and Workflow correlation.** A queue consumer and a Workflow run execute in later invocations, and Cloudflare does not automatically propagate trace context across them. Their spans appear as separate traces. To connect them, match the `requestId`/`orgId` in the structured log events, the queue message's tenant envelope, the report ID, or the timestamps. Do not guess with a new tracing library; if end-to-end linking becomes necessary, pass the trace context with the message and add a span link.

## 3. Where to look for common failures

| Symptom | Look first | What to check |
| --- | --- | --- |
| "The model called the wrong tool" or "it ignored my request" | Run `npm run evals` and the manual pass in `evals/manual-pass.md` | This is tool selection, not runtime telemetry. Check the eval result and the tool description; use logs only to see which tool was actually called. |
| A tool fails or returns a recoverable error | Workers Logs: filter `mcp.tool.audit` for the tool/user/time, then open its trace | `result = error`, `errorType = tool_error` means the tool returned an error; `exception` means it threw; `rate_limited` means the per-user limit refused it. Tool code returns fixed recovery text, not secrets. |
| A tool is unexpectedly slow | Same `mcp.tool` trace | Compare `durationMs` with child spans. Long `database.postgres_operation` or `resolve_tenant_route` points at Hyperdrive/Neon; long `queue.*` points at Queues; long `workflow.*` points at the Workflow binding. |
| Database errors or wrong-company data | `tenant.route` log plus `database.tenant_transaction` / `database.resolve_tenant_route` spans | Confirm tier, database key and binding for the `orgId`. A company with no `tenants` row uses the shared database by default. Check D1 `member` lookups for membership/role refusals. |
| An order import is stuck or partially failed | `order_import.*` logs and the `get_import_status` tool | `message_retry` means messages are being retried; `dead_letter_*` means they exhausted retries. Follow the `importId` across `queue.process` and `queue.process_dead_letter` spans. `Could not queue an order import.` with `sent` shows a partial batch send; the import is marked refused on purpose. |
| An event subscription does not receive events | `event.outbox_publish_pending`, `event.delivery_retry` logs and `queue.*` spans | Pending outbox rows are republished on later calls; a send error leaves the row unpublished rather than losing the event. Check the recipient is still an active member in D1. |
| A sales report never finishes or is stuck waiting | `workflow.get_status` tool and `workflow.*` spans | `queued`, `running` or `waiting` status reflects the Workflow. A large report waits up to seven days for confirmation, and approval waits up to seven days. `errored` means a step failed after retries. Use the `reportId` from the tool output; step names in `workflow.step` show where a run stopped. |
| A rate limit is hit | `mcp.tool.audit` | `result = rate_limited`, `errorType = rate_limited`; the tool text gives the limit and wait time. Limits are per user and stored in the user's Durable Object. |
| The whole Worker is returning 5xx or failing to start | Workers Observability dashboard: Metrics and invocation logs | Check request count, error rate and CPU/wall time, then open a failing invocation's logs and trace. Deployment and binding problems show in invocation logs before any tool audit event. |

## 4. How to inspect logs, traces and metrics

### Cloudflare dashboard

1. Open **Workers & Pages** → **learn-mcp-step-18** (or **learn-mcp-step-18-staging**) → **Observability**.
2. Use **Logs** / **Events** to search stored logs. New logs appear after about 15 to 60 seconds.
3. Use **Query Builder** to filter on `$metadata.service = "learn-mcp-step-18"`, a trace ID, or a structured field such as `tool`, `userId`, `orgId`, `result` and `errorType`.
4. Open **Traces** for a request and expand the waterfall: `fetch /mcp` → `mcp.tool` → database, queue and workflow spans.
5. Use **Metrics** for request count, errors, CPU time and duration. Traces are not queryable by span status in the dashboard; use search attributes such as `mcp.tool.result` and `error.type` instead.

### Cloudflare CLI (`cf`)

Run from this step folder (add `--profile <profile-name>` to select another account):

```sh
# Stream live Worker logs, including custom logs and invocation logs
npx cf observability tail --worker learn-mcp-step-18

# Query stored log events for this Worker (edit the filters for a tool/user/time)
npx cf o11y telemetry query --view events --limit 50 \
  --parameters-filters '[{"key":"$metadata.service","type":"string","operation":"eq","value":"learn-mcp-step-18"}]'

# List recent stored traces for this Worker
npx cf o11y telemetry query --view traces --limit 20 \
  --parameters-filters '[{"key":"$metadata.service","type":"string","operation":"eq","value":"learn-mcp-step-18"}]'

# Count matching log events over a timeframe (timestamps are Unix milliseconds)
npx cf o11y telemetry query --view calculations \
  --parameters-calculations '[{"operator":"count","alias":"events"}]' \
  --timeframe-from 1766361600000 --timeframe-to 1766365200000 \
  --parameters-filters '[{"key":"$metadata.service","type":"string","operation":"eq","value":"learn-mcp-step-18"}]'
```

Use `--parameters-filters` with `and`/`or` groups to narrow further; for example add a second filter on `$metadata.message` or a structured field to find `mcp.tool.audit`. Use `npx cf o11y telemetry keys` and `npx cf o11y telemetry values` to discover field names and values in the stored dataset. Every query is scoped to the account selected by `--profile`.

### What to watch after a release

Watch the first 15 minutes after a deploy, then check again after an hour:

| Signal | Where | Healthy | Roll back if |
| --- | --- | --- | --- |
| `mcp.tool.audit` `result` | Workers Logs / events | Mostly `success`; occasional `error` is a recoverable tool error; `rate_limited` is expected under load | A sudden run of `exception` or one tool always fails after the deploy |
| `tenant.route` | Workers Logs | Each `orgId` maps to the tier and database you expect; staging and production service names never mix | A company routes to the wrong database or `tier` |
| HTTP 5xx and 401/403 rate | Observability Metrics | 5xx near zero; 401/403 only from signed-out or under-scoped callers | 5xx rises, or valid signed-in users suddenly get 401/403 |
| Latency | Metrics and `mcp.tool` traces | Tool p95 close to the pre-release baseline | Tool latency or duration climbs sharply and stays up |
| Queue and Workflow failures | `queue.*` / `workflow.*` logs and `get_import_status` / `get_report_status` | Retries recover; dead-letter and workflow error counts stay at zero or normal | New dead-letter messages, stuck imports or failed workflow steps |
| Privacy | Sample one `mcp.tool.audit` event and its trace | Only IDs, fixed names, counts and durations; no arguments, emails, tokens or exception messages | Any secret, token, email or full tool argument appears |
| Fresh smoke | `npm run smoke:production` right after deploy | Tools list and one read call succeed | Smoke fails |

For a gradual rollout, compare these signals between the new version and the old version before raising the new version's percentage.

### Verify after deployment

A deploy is required before these settings and spans take effect on the live Worker. After deploying, trigger one read tool and one tool that fails or is refused, then:

1. Confirm `mcp.tool.audit` appears in Workers Logs with `tool`, `userId`, `orgId`, `durationMs`, `result` and `errorType`.
2. Open its trace and confirm `mcp.tool` plus a database child span appear; for an import, start one and confirm queue spans; for a report, start one and confirm workflow spans and steps.
3. Confirm no tool arguments, result content, email addresses, tokens or exception messages appear in the log entry or span attributes.
4. Check the Worker's Metrics view shows the request and any error.
