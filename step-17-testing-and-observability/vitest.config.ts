import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Worker tests do not query Postgres; the Hyperdrive bindings still need a value
// when Miniflare starts. Node-only suites run against their own Docker Postgres
// in test/database and test/tenancy. A real value (the step-17 branch) can be
// supplied through the environment when a Worker test needs one.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/test";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://test:test@127.0.0.1:5432/test";

export default defineConfig({
  resolve: {
    // The Worker build uses this alias to keep Better Auth on one Zod copy.
    // Vite test config is independent of vite.config.mts, so mirror it here.
    alias: { "zod/v4": "zod" },
  },
  plugins: [
    cloudflareTest({
      config: true,
      main: "src/index.ts",
      // Never reach a real Cloudflare service during tests. The AI binding is
      // chosen by EMBEDDINGS_MODE, which is "test" here, so the offline
      // embedder runs and no account or login is needed.
      remoteBindings: false,
      miniflare: {
        bindings: {
          EMBEDDINGS_MODE: "test",
          // Test-only HMAC material; never reused in a deployed environment.
          CONFIRMATION_HMAC_KEY: "step-17-test-only-confirmation-key-32-bytes-minimum",
        },
        // Expose the exported Workflow through the binding the harness needs
        // for introspection. It shares the declared Workflow's instance store.
        workflows: {
          SALES_REPORT_WORKFLOW_TEST: {
            name: "learn-mcp-step-17-sales-report",
            className: "SalesReportWorkflow",
          },
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // Node-only suites (Docker PostgreSQL) never run in the Workers runtime.
    exclude: ["test/**/*.node.test.ts"],
    // One MCP call through Miniflare takes a second or two, and a test may make
    // several (list, get, read). The default 5s is too tight for that.
    testTimeout: 20_000,
    // Miniflare starts a Worker and its local services for every test file.
    // Starting all sixteen at once can exhaust the machine's local sockets
    // (Windows reports ENOBUFS) and the pool then reports a file as failed even
    // though every test in it passes. Two at a time stays parallel and reliable.
    maxWorkers: 2,
  },
});
