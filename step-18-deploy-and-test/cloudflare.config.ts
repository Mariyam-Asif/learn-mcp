import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

type Mode = "development" | "staging" | "production";

type Environment = {
  workerName: string;
  workflowName: string;
  eventsQueue: string;
  orderImportsQueue: string;
  orderImportsDlq: string;
  d1: { name: string; id?: string };
  kvId?: string;
  sharedHyperdriveId: string;
  enterpriseHyperdriveId: string;
};

const environments: Record<Mode, Environment> = {
  development: {
    // Local only: Miniflare simulates D1, KV, Queues, the Durable Object and
    // the Workflow. The placeholder Hyperdrive IDs are never uploaded because
    // development is never deployed.
    workerName: "learn-mcp-step-18-dev",
    workflowName: "learn-mcp-step-18-dev-sales-report",
    eventsQueue: "learn-mcp-step-18-dev-events",
    orderImportsQueue: "learn-mcp-step-18-dev-order-imports",
    orderImportsDlq: "learn-mcp-step-18-dev-order-imports-dlq",
    d1: { name: "learn-mcp-step-18-dev-auth" },
    sharedHyperdriveId: "local-development-shared-hyperdrive",
    enterpriseHyperdriveId: "local-development-enterprise-hyperdrive",
  },
  staging: {
    workerName: "learn-mcp-step-18-staging",
    workflowName: "learn-mcp-step-18-staging-sales-report",
    eventsQueue: "learn-mcp-step-18-staging-events",
    orderImportsQueue: "learn-mcp-step-18-staging-order-imports",
    orderImportsDlq: "learn-mcp-step-18-staging-order-imports-dlq",
    d1: {
      name: "learn-mcp-step-18-staging-auth",
      id: "6f066672-e4b9-43ad-8c6c-df2f013aecd7",
    },
    kvId: "8946e4f3b6244855980755059c113b7d",
    sharedHyperdriveId: "5ab60042129247ed97c352d2c810bec3",
    enterpriseHyperdriveId: "3cc1678082fe451db58202b19e0e47c9",
  },
  production: {
    workerName: "learn-mcp-step-18",
    workflowName: "learn-mcp-step-18-sales-report",
    eventsQueue: "learn-mcp-step-18-events",
    orderImportsQueue: "learn-mcp-step-18-order-imports",
    orderImportsDlq: "learn-mcp-step-18-order-imports-dlq",
    d1: {
      name: "learn-mcp-step-18-auth",
      id: "806d64c2-a643-4fc0-afc8-4394fb88debf",
    },
    kvId: "93f69ea454cc423695860014666169c1",
    // Create these configs for the `step-18` Neon branch with query caching
    // disabled (chapter 19). The origin is reached by `stockroom_connector`,
    // which has no BYPASSRLS, so row-level security applies.
    sharedHyperdriveId: "7fdd86801b024b1fbb4540921db03d16",
    enterpriseHyperdriveId: "a0031abaff864f8094958716ac26d11d",
  },
};

function resolveMode(mode: string | undefined): Mode {
  if (mode === undefined || mode === "production") return "production";
  if (mode === "development" || mode === "test") return "development";
  if (mode === "staging") return "staging";
  throw new Error(
    `Unknown mode "${mode}". Use development, staging or production (cf dev defaults to development and builds default to production).`,
  );
}

function buildConfig(environment: Environment) {
  return {
    worker: {
      name: environment.workerName,
      compatibilityDate: "2026-12-22",
      // No custom domain is available yet, so each deployed Worker uses the
      // free workers.dev hostname derived from its name (for example
      // learn-mcp-step-18.mariyam-dev.workers.dev). A later custom domain can
      // replace this with domains + workersDev: false; clients must reconnect
      // because the OAuth resource changes.
      workersDev: true,
      // Store structured logs and traces in Workers Observability, and redact
      // OAuth query parameters from captured request URLs.
      observability: {
        enabled: true,
        headSamplingRate: 1,
        redactQueryString: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
          invocationLogs: true,
          persist: true,
        },
        traces: {
          enabled: true,
          headSamplingRate: 1,
          persist: true,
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
          name: environment.workflowName,
        }),
      },
      // The queue consumer is declared here, beside the fetch handler, because
      // it is the same Worker: `src/index.ts` exports `queue()` next to `fetch()`.
      // Consuming a queue that nobody produces to is harmless, and declaring it
      // now is what lets Cloudflare know which Worker owns the messages.
      triggers: [
        triggers.queue({
          name: environment.eventsQueue,
          maxBatchSize: 20,
          maxBatchTimeout: 5,
          maxRetries: 5,
        }),
        triggers.queue({
          // The queue this Worker reads import batches from.
          name: environment.orderImportsQueue,
          // Messages that still fail after every retry are moved here rather
          // than deleted, so a failed import can be reported instead of
          // disappearing. Without this, Cloudflare drops them silently.
          deadLetterQueue: environment.orderImportsDlq,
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
          name: environment.orderImportsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 10,
          // Three attempts to record the failures is enough for a short
          // database hiccup. There is no second dead-letter queue: after
          // these, Cloudflare drops the message, and the import's own
          // row count still shows that it did not finish.
          maxRetries: 3,
        }),
      ],
      env: {
        EMBEDDINGS_MODE: bindings.text("workers-ai"),
        // Environment-specific names are supplied as text bindings so the
        // queue consumer and telemetry use the active environment's names
        // instead of branching on the environment in application code.
        EVENT_QUEUE_NAME: bindings.text(environment.eventsQueue),
        ORDER_IMPORT_QUEUE_NAME: bindings.text(environment.orderImportsQueue),
        ORDER_IMPORT_DLQ_NAME: bindings.text(environment.orderImportsDlq),
        SALES_REPORT_WORKFLOW_NAME: bindings.text(environment.workflowName),
        BETTER_AUTH_SECRET: bindings.secret(),
        CONFIRMATION_HMAC_KEY: bindings.secret(),
        // Producer side of the same queues. The tool calls
        // `env.ORDER_IMPORTS.send(...)`; Cloudflare stores the message and
        // invokes this Worker's `queue()` handler with it later.
        ORDER_IMPORTS: bindings.queue({
          name: environment.orderImportsQueue,
        }),
        EVENTS: bindings.queue({ name: environment.eventsQueue }),
        // The tool side of the sales report Workflow: `env.SALES_REPORT_WORKFLOW`
        // is what `start_sales_report`, `get_report_status` and `approve_report`
        // call. Cloudflare also exposes a declared Workflow on `ctx.exports`,
        // but a binding is what this Worker's tools use, and it is the same API
        // the docs show for a Workflow this Worker defines itself.
        SALES_REPORT_WORKFLOW: bindings.workflow({
          name: environment.workflowName,
          worker: environment.workerName,
          exportName: "SalesReportWorkflow",
        }),
        learn_mcp_step_18_auth: bindings.d1(environment.d1),
        HYPERDRIVE: bindings.hyperdrive({
          // The shared-tier database reached by `stockroom_connector`, which
          // has no BYPASSRLS, so row-level security applies. Query caching is
          // off, as chapter 19 requires.
          id: environment.sharedHyperdriveId,
        }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          // The enterprise database on the same Neon branch, so dedicated-tier
          // companies are read by the same tool code through the tenant router.
          id: environment.enterpriseHyperdriveId,
        }),
        learn_mcp_step_18_settings: bindings.kv(
          environment.kvId ? { id: environment.kvId } : {},
        ),
        AI: bindings.ai({
          dev: {
            remote: true,
          },
        }),
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const selected = resolveMode(mode);
  return buildConfig(environments[selected]);
});
