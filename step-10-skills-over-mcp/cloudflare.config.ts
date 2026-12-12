import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-10",
		compatibilityDate: "2026-12-11",
		compatibilityFlags: [
			"global_fetch_strictly_public",
		],
		entrypoint: "src/index.ts",
		env: {
			EMBEDDINGS_MODE: bindings.text("workers-ai"),
			BETTER_AUTH_SECRET: bindings.secret(),
			learn_mcp_step_10_auth: bindings.d1({
				name: "learn-mcp-step-10-auth",
				// Replace with the UUID returned by `cf d1 create --name learn-mcp-step-10-auth`.
				id: "1f360ad2-d433-477a-be69-6988303afeeb",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				// Replace with the id returned by `cf hyperdrive create` for neondb.
				id: "425d3008830441659ffd2cb4c3d4a45a",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// Replace with the id returned by `cf hyperdrive create` for stockroom_enterprise.
				id: "fd223c25e9a64a2580dd7611797d439c",
			}),
			learn_mcp_step_10_settings: bindings.kv({
				// Replace with the id returned by `cf kv namespaces create`.
				id: "48d6340b2bd8472595d731ada2f7e03d",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
