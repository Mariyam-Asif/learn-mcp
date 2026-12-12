import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
  resolve: {
    // Better Auth imports both "zod" and "zod/v4". Keep one Zod copy in the
    // Worker bundle so its runtime classes remain compatible.
    alias: { "zod/v4": "zod" },
  },
});
