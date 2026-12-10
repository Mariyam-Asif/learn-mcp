import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Worker tests do not query Postgres; the Hyperdrive bindings still need a value
// when Miniflare starts. Node-only suites run against their own Docker Postgres
// in test/database and test/tenancy. A real value (the step-08-dev branch) can be
// supplied through the environment when a Worker test needs one.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/test";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://test:test@127.0.0.1:5432/test";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach a real Cloudflare service during tests. The AI binding is
      // chosen by EMBEDDINGS_MODE, which is "test" here, so the offline
      // embedder runs and no account or login is needed.
      remoteBindings: false,
      miniflare: {
        bindings: {
          EMBEDDINGS_MODE: "test",
          // A fixed test value, so the suite behaves the same on a machine with
          // a `.dev.vars` file and in CI without one. Better Auth signs the
          // test tokens with it; it is not a real secret.
          BETTER_AUTH_SECRET: "step08-tests-only-secret",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // Node-only suites (Docker PostgreSQL) never run in the Workers runtime.
    exclude: ["test/**/*.node.test.ts"],
    // Each test file starts its own Miniflare instance. Startup takes several
    // seconds on a CI runner, and the first hook of a file waits for it, so the
    // defaults (5 s) time out there even though every test passes.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
