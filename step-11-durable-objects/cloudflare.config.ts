import { bindings, defineConfig, exports } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-11",
		compatibilityDate: "2026-12-13",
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
		env: {
			EMBEDDINGS_MODE: bindings.text("workers-ai"),
			BETTER_AUTH_SECRET: bindings.secret(),
			learn_mcp_step_11_auth: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "faf71d43-cd44-4589-b3a7-ba8221490a50",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				// Step 11 branch of Neon (database `neondb`).
				// `learn-mcp-step-11-shared`, created 2026-12-13 on the second
				// Cloudflare account.
				id: "d0d03db768374ff080d23099111f346d",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// Enterprise database on the same branch.
				// `learn-mcp-step-11-enterprise`, created 2026-12-13 on the
				// second Cloudflare account.
				id: "6f427ea2080b45e3890e677c20f3e030",
			}),
			learn_mcp_step_11_settings: bindings.kv({
				id: "0a0319fbb3e44b1d89db2c4ce9b86ab6",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
