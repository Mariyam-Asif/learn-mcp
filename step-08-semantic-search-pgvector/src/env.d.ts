/**
 * Secrets the Worker reads from its environment.
 *
 * `wrangler types` writes `worker-configuration.d.ts` from `wrangler.jsonc` and
 * `.dev.vars`. A secret set with `wrangler secret put` is not in
 * `wrangler.jsonc`, and `.dev.vars` is git-ignored, so on a fresh clone (and in
 * CI, where `.dev.vars` does not exist) the generated environment has no
 * `BETTER_AUTH_SECRET` and `tsc` fails with TS2339.
 *
 * Declaring it here keeps the *type* in the repository while the *value* stays
 * out of it. Both interfaces are declared because the Worker's own `fetch`
 * signature uses the global `Env`, while the `cloudflare:workers` module and the
 * test helpers use `Cloudflare.Env`; the generated file makes them separate.
 *
 * Each declaration merges with the generated one and must match its type
 * exactly (`string`), or TypeScript reports a conflict.
 */
interface Env {
  BETTER_AUTH_SECRET: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
