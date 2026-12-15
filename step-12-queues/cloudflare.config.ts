import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-12",
		compatibilityDate: "2026-12-14",
		compatibilityFlags: [
			"global_fetch_strictly_public",
		],
		entrypoint: "src/index.ts",
		// The Durable Object class the Worker exports. This replaced Wrangler's
		// `migrations` list: it tells Cloudflare the class exists and that its
		// storage is SQLite-backed. `src/index.ts` re-exports the class, which is
		// what lets tools reach it through `ctx.exports.UserState`.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		// The queue consumer is declared here, beside the fetch handler, because
		// it is the same Worker: `src/index.ts` exports `queue()` next to `fetch()`.
		// Consuming a queue that nobody produces to is harmless, and declaring it
		// now is what lets Cloudflare know which Worker owns the messages.
		triggers: [
			triggers.queue({
				// The queue this Worker reads import batches from.
				name: "learn-mcp-step-12-order-imports",
				// Messages that still fail after every retry are moved here rather
				// than deleted, so a failed import can be reported instead of
				// disappearing. Without this, Cloudflare drops them silently.
				deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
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
				name: "learn-mcp-step-12-order-imports-dlq",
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
			// Producer side of the same queue. The tool calls
			// `env.ORDER_IMPORTS.send(...)`; Cloudflare stores the message and
			// invokes this Worker's `queue()` handler with it later.
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-12-order-imports",
			}),
			learn_mcp_step_12_auth: bindings.d1({
				name: "learn-mcp-step-12-auth",
				id: "b1f30fcc-7dd1-44b1-a345-009157219c0d",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				// Step 12 branch of Neon (database `neondb`).
				// `learn-mcp-step-12-shared`, created 2026-12-14 on the second
				// Cloudflare account. The origin is the `stockroom_connector` role,
				// which has no BYPASSRLS, so row-level security applies. Query
				// caching is off, as chapter 19 requires.
				id: "e3d90a6d23aa47d48d09397763ff0aaf",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// Enterprise database on the same branch.
				// `learn-mcp-step-12-enterprise`, created 2026-12-14.
				id: "13ad3a4df9a04294b3e08133e9564c70",
			}),
			learn_mcp_step_12_settings: bindings.kv({
				id: "9790728138aa4026ab90f93ba3e33f74",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
