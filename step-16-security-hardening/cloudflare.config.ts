import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-16",
		compatibilityDate: "2026-12-16",
		// Keep invocation/error diagnostics available without persisting them;
		// redact OAuth query parameters from captured request URLs.
		observability: {
			enabled: true,
			headSamplingRate: 1,
			redactQueryString: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
				invocationLogs: true,
				persist: false,
			},
		},
		compatibilityFlags: [
			"global_fetch_strictly_public",
		],
		entrypoint: "src/index.ts",
		// The classes the Worker exports. This replaced Wrangler's `migrations`
		// list for Durable Objects, and it is where a Workflow is declared too.
		// `src/index.ts` re-exports each class, which is what lets the Worker reach
		// them through `ctx.exports`.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// The sales report Workflow. The key is the exported class name and
			// `name` is the Workflow's own name, which `cf workflows` and the
			// dashboard show and which tool code names when starting a run.
			SalesReportWorkflow: exports.workflow({
				name: "learn-mcp-step-16-sales-report",
			}),
		},
		// The queue consumer is declared here, beside the fetch handler, because
		// it is the same Worker: `src/index.ts` exports `queue()` next to `fetch()`.
		// Consuming a queue that nobody produces to is harmless, and declaring it
		// now is what lets Cloudflare know which Worker owns the messages.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-16-events",
				maxBatchSize: 20,
				maxBatchTimeout: 5,
				maxRetries: 5,
			}),
			triggers.queue({
				// The queue this Worker reads import batches from.
				name: "learn-mcp-step-16-order-imports",
				// Messages that still fail after every retry are moved here rather
				// than deleted, so a failed import can be reported instead of
				// disappearing. Without this, Cloudflare drops them silently.
				deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
				// Ten messages per invocation: enough to save round trips and
				// stay well inside the 15-minute CPU/wall budget while each
				// message opens its own database transaction. Max is 100.
				maxBatchSize: 10,
				// Ship a partly filled batch after 5 seconds. Short, because the
				// learner is watching `get_import_status` in a chat: a long wait
				// here looks like a stalled import.
				maxBatchTimeout: 5,
				// Five attempts before the dead-letter queue. Transient failures
				// (a Neon connection reset, a statement timeout) usually clear on
				// the second or third try; five covers a brief database failover
				// without holding a broken message for hours. Max is 100.
				maxRetries: 5,
			}),
			triggers.queue({
				// The dead-letter queue has a consumer of its own, so a message
				// that ran out of retries is turned into reported failed rows
				// instead of sitting here for four days and then disappearing.
				// Its handler only writes report rows, never an order, so a
				// retry of a dead-letter message is safe too.
				name: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 10,
				// Three attempts to record the failures is enough for a short
				// database hiccup. There is no second dead-letter queue: after
				// these, Cloudflare drops the message, and the import's own
				// row counts still show that it did not finish.
				maxRetries: 3,
			}),
		],
		env: {
			EMBEDDINGS_MODE: bindings.text("workers-ai"),
			BETTER_AUTH_SECRET: bindings.secret(),
			CONFIRMATION_HMAC_KEY: bindings.secret(),
			// Producer side of the same queue. The tool calls
			// `env.ORDER_IMPORTS.send(...)`; Cloudflare stores the message and
			// invokes this Worker's `queue()` handler with it later.
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-16-order-imports",
			}),
			EVENTS: bindings.queue({ name: "learn-mcp-step-16-events" }),
			// The tool side of the sales report Workflow: `env.SALES_REPORT_WORKFLOW`
			// is what `start_sales_report`, `get_report_status` and `approve_report`
			// call. Cloudflare also exposes a declared Workflow on `ctx.exports`,
			// but a binding is what this Worker's tools use, and it is the same API
			// the docs show for a Workflow this Worker defines itself.
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "learn-mcp-step-16-sales-report",
				worker: "learn-mcp-step-16",
				exportName: "SalesReportWorkflow",
			}),
			learn_mcp_step_16_auth: bindings.d1({
				// A database of this step's own, so step 15 keeps working while
				// it is graded. The Better Auth migrations
				// in better-auth_migrations/ are applied to it with
				// `cf d1 migrations apply <id> --dir better-auth_migrations`.
				name: "learn-mcp-step-16-auth",
				id: "638b38a0-6ce4-497f-8746-eab2a1f19c64",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				// Create a new config named `learn-mcp-step-16-shared`. The origin is the
				// `step-16` Neon branch, created from the step-15 branch (database `neondb`), in this step's own
				// Neon project, reached by the `stockroom_connector` role, which
				// has no BYPASSRLS, so row-level security applies. Query caching
				// is off, as chapter 19 requires.
				id: "6beffcfc10104c42b49963c062c0a6c7",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// Create a new config named `learn-mcp-step-16-enterprise`: the enterprise database on the
				// same step-16 branch, so dedicated-tier companies are read by the
				// same tool code through the tenant router.
				id: "6e2188690064480c8bab409a9ecc94e3",
			}),
			learn_mcp_step_16_settings: bindings.kv({
				// Create a new namespace so earlier steps' cached company settings are
				// never read or overwritten by this step.
				id: "4e0e1222178849978b7d74fedabdcaa7",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
