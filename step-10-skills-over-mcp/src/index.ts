import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { resolveTenantContext, type TenantContext } from "./tenant";
import { registerSalesTools } from "./sales";
import { registerSearchTools } from "./search-tools";
import { registerPolicyAdminTools } from "./policy-admin";
import { registerCompanyTools } from "./company";
import { registerSkills } from "./skills";
import { registerWidgets } from "./widgets";
import {
  acceptInvitationPage,
  chooseCompanyPage,
  companyPage,
  consentPage,
  signInPage,
} from "./pages";
import type { createAuth } from "./auth";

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
): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-10", version: "0.1.0" });
  registerWidgets(server);
  registerSkills(server, env, ctx);
  registerSalesTools(server, env, ctx);
  registerSearchTools(server, env, ctx);
  registerPolicyAdminTools(server, env, ctx);
  registerCompanyTools(server, env, ctx, auth, origin);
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
          const handler = createMcpHandler(
            () => createServer(env, tenant, auth, url.origin),
            { route: "/mcp" },
          );
          return handler(authorizedRequest, env, ctx);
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
} satisfies ExportedHandler<Env>;
