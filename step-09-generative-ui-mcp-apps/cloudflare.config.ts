import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		compatibilityDate: "2026-12-10",
		compatibilityFlags: [
			"global_fetch_strictly_public",
		],
		entrypoint: "src/index.ts",
		env: {
			EMBEDDINGS_MODE: bindings.text("workers-ai"),
			BETTER_AUTH_SECRET: bindings.secret(),
			learn_mcp_step_09_auth: bindings.d1({
				name: "learn-mcp-step-09-auth",
				id: "4dd1b5a3-1355-4cb7-90a3-7031f75a8df7",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "c7602c93bd24462daee11cb2b16e89e1",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "29147249ca434f63a4bcfa2e6c8606d2",
			}),
			learn_mcp_step_09_settings: bindings.kv({
				id: "4855ddee0a834e9a9060bcb422333ff5",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
