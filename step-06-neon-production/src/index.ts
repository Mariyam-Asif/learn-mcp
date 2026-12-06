import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { resolveMcpIdentity, type McpIdentity } from "./identity";
import { registerSalesTools } from "./sales";
import { acceptInvitationPage, companyPage, consentPage, signInPage } from "./pages";

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function createServer(env: Env, identity: McpIdentity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.1.0" });
  registerSalesTools(server, env, identity);

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "List the people in your company and their roles. Admin only. The company comes from the verified connection, never from tool arguments.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })) }),
      annotations: { title: "List company members", readOnlyHint: true },
    },
    async () => {
      if (identity.role !== "admin") {
        return toolError("Forbidden (403): only company admins can list company members.");
      }
      try {
        const { results } = await env.learn_mcp_step_06_auth
          .prepare(`SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role
                   FROM "member" m JOIN "user" u ON u."id" = m."userId"
                   WHERE m."organizationId" = ?
                   ORDER BY m."createdAt" ASC, m."userId" ASC`)
          .bind(identity.orgId)
          .all<{ userId: string; name: string; email: string; role: string }>();
        return {
          content: [{ type: "text", text: `Your company has ${results.length} member(s).` }],
          structuredContent: { members: results },
        };
      } catch {
        return toolError("Could not list company members right now. Retry shortly.");
      }
    },
  );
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
          const identity = await resolveMcpIdentity(env, claims);
          if (!identity) {
            return forbiddenMcpResponse("This connection is no longer valid for that company. Sign in again or ask a company admin to check your membership.");
          }
          const handler = createMcpHandler(
            () => createServer(env, identity),
            { route: "/mcp" },
          );
          return handler(authorizedRequest, env, ctx);
        },
        { resource },
      );
      return handleMcpRequest(request);
    }

    if (url.pathname === "/sign-in") return signInPage();
    if (url.pathname === "/consent") return consentPage();
    if (url.pathname === "/company") return companyPage();
    if (url.pathname === "/accept-invitation") return acceptInvitationPage(url.searchParams.get("id") ?? "");

    const { createAuth } = await import("./auth");
    return createAuth(env, mcpResourceFor(request), `${url.origin}/api/auth`).handler(request);
  },
} satisfies ExportedHandler<Env>;
