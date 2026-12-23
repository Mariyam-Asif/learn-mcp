import "./worker-telemetry";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { resolveTenantContext, type TenantContext } from "./tenant";
import { registerSalesTools } from "./sales";
import { registerSearchTools } from "./search-tools";
import { registerPolicyAdminTools } from "./policy-admin";
import { registerCompanyTools } from "./company";
import { registerSkills } from "./skills";
import { registerWidgets } from "./widgets";
import { registerDraftTools } from "./drafts";
import { registerImportTools } from "./imports";
import { registerImportStatusTool } from "./import-status";
import { registerReportTools } from "./reports";
import {
  handleDeadLetterBatch,
  handleOrderImportBatch,
  ORDER_IMPORT_DLQ,
  ORDER_IMPORT_QUEUE,
} from "./import-consumer";
import { userStateFor, type UserState, type WorkerExports } from "./user-state";
import {
  acceptInvitationPage,
  chooseCompanyPage,
  companyPage,
  consentPage,
  signInPage,
} from "./pages";
import type { createAuth } from "./auth";
import { consumeEvent, EVENT_QUEUE } from "./event-delivery";
import { installToolScopeChallenges } from "./scopes";
import { withQueueSpan } from "./telemetry";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createConfirmationCodec, installConfirmations } from "./confirmations";

// The Durable Object class must be exported from the Worker's entry module:
// that export is what Cloudflare registers (see `worker.exports` in
// cloudflare.config.ts) and what `ctx.exports.UserState` reaches.
export { UserState } from "./user-state";

// The Workflow class is exported the same way, for the same reason: the entry
// module's export is the class Cloudflare runs an instance of.
export { SalesReportWorkflow } from "./sales-report-workflow";

type AuthInstance = ReturnType<typeof createAuth>;

/**
 * Build one request's MCP server. Every tool, resource and prompt registered
 * here closes over `ctx`, so a handler can only act for the company and person
 * the verified token resolved; none of them accepts a company or user ID as
 * input. `auth` is this request's Better Auth instance; company admin tools use
 * its database adapter because the plugin's HTTP endpoints expect a browser
 * session.
 */
function createServer(
  env: Env,
  ctx: TenantContext,
  auth: AuthInstance,
  origin: string,
  userState: DurableObjectStub<UserState>,
  confirmationCodec: ReturnType<typeof createConfirmationCodec>,
): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-17", version: "0.1.0" },
    { requestState: { verify: confirmationCodec.verify } },
  );
  installToolScopeChallenges(server, ctx, userState);
  installConfirmations(server, ctx, confirmationCodec);
  registerWidgets(server);
  registerSkills(server, env, ctx);
  registerSalesTools(server, env, ctx, userState);
  registerSearchTools(server, env, ctx);
  registerPolicyAdminTools(server, env, ctx, userState);
  registerCompanyTools(server, env, ctx, auth, origin, userState);
  registerDraftTools(server, env, ctx, userState);
  registerImportTools(server, env, ctx, userState);
  registerImportStatusTool(server, env, ctx);
  registerReportTools(server, env, ctx, userState);
  return server;
}

function mcpResourceFor(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}/mcp`;
}

function forbiddenMcpResponse(message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }), {
    status: 403,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      const resource = mcpResourceFor(request);
      const [{ createAuth }, { requireMcpAuth }] = await Promise.all([
        import("./auth"),
        import("@better-auth/mcp"),
      ]);
      const auth = createAuth(env, resource, `${url.origin}/api/auth`);
      const handleMcpRequest = requireMcpAuth(
        auth,
        async (authorizedRequest, claims) => {
          // One request id, generated at the boundary, so a refused request and
          // the work it would have done can be tied together in the logs.
          const requestId = crypto.randomUUID();
          const tenant = await resolveTenantContext(env, claims, requestId);
          if (!tenant) {
            return forbiddenMcpResponse("This connection is no longer valid for that company. Sign in again or ask a company admin to check your membership.");
          }
          // The object is named from the verified company and user, so this
          // stub can only reach the caller's own state.
          const userState = userStateFor(
            ctx.exports as unknown as WorkerExports,
            tenant,
          );
          const confirmationCodec = createConfirmationCodec(env.CONFIRMATION_HMAC_KEY, tenant);
          const handler = createMcpHandler(
            () => createServer(env, tenant, auth, url.origin, userState, confirmationCodec),
            { route: "/mcp" },
          );
          const claimsRecord = claims as Record<string, unknown>;
          const authInfo: AuthInfo = {
            token: authorizedRequest.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
            clientId: String(claimsRecord.azp ?? claimsRecord.client_id ?? "unknown"),
            scopes: typeof claimsRecord.scope === "string" ? claimsRecord.scope.split(/\s+/).filter(Boolean) : [],
            ...(typeof claimsRecord.exp === "number" ? { expiresAt: claimsRecord.exp } : {}),
            resource: new URL(resource),
          };
          return handler.fetch(authorizedRequest, { authInfo });
        },
        { resource },
      );
      return handleMcpRequest(request);
    }

    if (url.pathname === "/sign-in") return signInPage();
    if (url.pathname === "/choose-company") return chooseCompanyPage();
    if (url.pathname === "/consent") return consentPage();
    if (url.pathname === "/company") return companyPage();
    if (url.pathname === "/accept-invitation") return acceptInvitationPage(url.searchParams.get("id") ?? "");

    const { createAuth } = await import("./auth");
    return createAuth(env, mcpResourceFor(request), `${url.origin}/api/auth`).handler(request);
  },

  /**
   * The queue consumer, declared beside `fetch` because it is the same Worker.
   * `batch.queue` says which queue delivered the batch: the dead-letter queue
   * only records failures, while the main queue writes orders.
   */
  async queue(batch, env) {
    return withQueueSpan(
      batch.queue,
      "batch",
      async () => {
        if (batch.queue === EVENT_QUEUE) {
          for (const message of batch.messages) {
            if (await consumeEvent(env, message.body) === "ack") message.ack();
            else message.retry();
          }
          return;
        }
        if (batch.queue === ORDER_IMPORT_DLQ) return handleDeadLetterBatch(env, batch);
        if (batch.queue === ORDER_IMPORT_QUEUE) return handleOrderImportBatch(env, batch);
        // A binding for a queue this Worker does not know is a configuration
        // mistake; acknowledging nothing would loop forever. Say so and let the
        // messages be retried so they are not silently lost.
        console.error("Unknown queue delivered to this Worker.", { queue: batch.queue });
        throw new Error(`Unknown queue "${batch.queue}".`);
      },
      { "messaging.batch.message_count": batch.messages.length },
    );
  },
} satisfies ExportedHandler<Env>;
