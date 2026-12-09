import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Worker tests do not query Postgres; the Hyperdrive bindings still need a value
// when Miniflare starts. Node-only suites run against their own Docker Postgres
// in test/database and test/tenancy. A real value (the step-07-dev branch) can be
// supplied through the environment when a Worker test needs one.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/test";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://test:test@127.0.0.1:5432/test";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // Node-only suites (Docker PostgreSQL) never run in the Workers runtime.
    exclude: ["test/**/*.node.test.ts"],
  },
});
