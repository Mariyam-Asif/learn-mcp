import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Worker tests do not query Postgres; the Hyperdrive binding still needs a value
// when Miniflare starts. Database tests run against their own Docker Postgres in
// test/database. A real value (the step-06-dev branch) can be supplied through
// the environment when a Worker test needs one.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/test";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/database/**/*.node.test.ts"],
  },
});
