import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/database/**/*.node.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
