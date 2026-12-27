import { createRequestStateCodec, inputRequired, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

const TTL_SECONDS = 300;
const ADMIN_ONLY = new Set(["remove_member", "invite_member", "add_policy_document", "approve_report"]);
const confirmationFallbackSchema = z.object({
  confirmationRequired: z.literal(true),
  confirmationToken: z.string(),
  summary: z.string(),
  expiresAt: z.number(),
});
const CONFIRMATION_TOOLS: Record<string, (args: Record<string, unknown>) => { summary: string; phrase: string }> = {
  clear_draft: () => ({ summary: "Permanently clear your current draft order for this company. Submitted orders are unchanged.", phrase: "CLEAR" }),
  submit_draft: () => ({ summary: "Create a real sales order from your current draft and clear the submitted lines.", phrase: "SUBMIT" }),
  remove_member: (args) => ({ summary: `Remove ${String(args.email ?? "the named member")} from this company. Their next request will be refused.`, phrase: String(args.email ?? "") }),
  add_policy_document: (args) => ({ summary: `Add or replace the policy document ${String(args.documentId ?? "in the arguments")}; an existing document's passages will be replaced.`, phrase: String(args.documentId ?? "") }),
  approve_report: () => ({ summary: "Approve this sales report for the company.", phrase: "APPROVE" }),
  bulk_import_orders: () => ({ summary: "Queue the validated CSV import. It may create multiple sales orders asynchronously.", phrase: "IMPORT" }),
  create_order: () => ({ summary: "Create this sales order in the company's business database.", phrase: "CREATE" }),
  invite_member: (args) => ({ summary: `Invite ${String(args.email ?? "the named person")} to join this company as a member.`, phrase: String(args.email ?? "") }),
};

type ConfirmationPayload = {
  tool: string; args: Record<string, unknown>; orgId: string; userId: string;
  phrase: string; createdAt: number; expiresAt: number;
};

export function createConfirmationCodec(key: string, tenant: TenantContext) {
  if (!key || key.length < 32) throw new Error("CONFIRMATION_HMAC_KEY must contain at least 32 characters.");
  return createRequestStateCodec<ConfirmationPayload>({
    key,
    ttlSeconds: TTL_SECONDS,
    bind: () => JSON.stringify({ orgId: tenant.orgId, userId: tenant.userId }),
  });
}

/** Wrap registered consequential tools and add the no-elicitation confirmation call. */
export function installConfirmations(server: McpServer, tenant: TenantContext, codec: ReturnType<typeof createConfirmationCodec>): void {
  const registered = new Map<string, { callback: (args: Record<string, unknown>, ctx: ServerContext) => unknown; scope: string }>();
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: Record<string, unknown>, callback: (args: Record<string, unknown>, ctx: ServerContext) => unknown) => {
    const confirm = CONFIRMATION_TOOLS[name];
    if (confirm) {
      const scope = name === "remove_member" || name === "invite_member" || name === "add_policy_document" || name === "approve_report"
        ? "stockroom:admin" : "stockroom:write";
      registered.set(name, { callback, scope });
      callback = async (args, callCtx) => {
        if (ADMIN_ONLY.has(name) && tenant.role !== "admin") {
          return { isError: true, content: [{ type: "text", text: "Forbidden (403): only a current company admin may perform this action." }] };
        }
        const expected = confirm(args);
        const state = callCtx.mcpReq.requestState<ConfirmationPayload>();
        const response = callCtx.mcpReq.inputResponses?.confirm as { action?: string; content?: { confirmation?: unknown } } | undefined;
        if (state === undefined && callCtx.mcpReq.inputResponses?.confirm !== undefined) {
          return { isError: true, content: [{ type: "text", text: "Confirmation retry is missing its sealed requestState. Start the action again." }] };
        }
        if (state !== undefined) {
          const sameArgs = JSON.stringify(state.args) === JSON.stringify(args);
          if (state.tool !== name || state.orgId !== tenant.orgId || state.userId !== tenant.userId || !sameArgs || state.phrase !== expected.phrase || (state.expiresAt * 1000) < Date.now()) {
            return { isError: true, content: [{ type: "text", text: "Confirmation was invalid, expired, or belongs to a different request. Start again." }] };
          }
          if (response?.action !== "accept" || response.content?.confirmation !== expected.phrase) {
            return { isError: true, content: [{ type: "text", text: "Confirmation was not accepted. No change was made." }] };
          }
          return callbackOriginal(args, callCtx);
        }
        const now = Math.floor(Date.now() / 1000);
        const payload: ConfirmationPayload = { tool: name, args, orgId: tenant.orgId, userId: tenant.userId, phrase: expected.phrase, createdAt: now, expiresAt: now + TTL_SECONDS };
        const token = await codec.mint(payload, callCtx);
        if (server.server.getClientCapabilities()?.elicitation?.form) {
          return inputRequired({ requestState: token, inputRequests: { confirm: inputRequired.elicit({
            message: `${expected.summary} Type ${expected.phrase} exactly to confirm.`,
            requestedSchema: z.object({ confirmation: z.string().min(1).max(320) }),
          }) } });
        }
        return {
          content: [{
            type: "text",
            text: `${expected.summary} Ask the user to confirm this summary. Only after the user explicitly agrees, call confirm_action with this sealed confirmation token within five minutes: ${token}`,
          }],
          structuredContent: { confirmationRequired: true, confirmationToken: token, summary: expected.summary, expiresAt: payload.expiresAt },
        };
      };
      const callbackOriginal = registered.get(name)!.callback;
    }
      const outputSchema = config.outputSchema as z.ZodType | undefined;
      const wrappedConfig = registered.has(name) && outputSchema
        ? { ...config, outputSchema: z.union([outputSchema, confirmationFallbackSchema]) }
        : config;
      return register(name, wrappedConfig, callback as never);
  }) as typeof server.registerTool;

  register("confirm_action", {
    title: "Confirm a pending action",
    description: "Complete a previously summarized write action by sending its sealed confirmationToken. The token is short-lived and bound to this company, user, tool and arguments.",
    inputSchema: { confirmationToken: z.string().min(1).max(8192) },
  }, (async ({ confirmationToken }: { confirmationToken: string }, callCtx: ServerContext) => {
    try {
      const payload = await codec.verify(confirmationToken, callCtx);
      const target = registered.get(payload.tool);
      if (!target || payload.orgId !== tenant.orgId || payload.userId !== tenant.userId || payload.expiresAt * 1000 < Date.now()) throw new Error("invalid");
      if (!callCtx.http?.authInfo?.scopes.includes(target.scope)) return { isError: true, content: [{ type: "text", text: `Forbidden (403): confirmation requires ${target.scope}.` }] };
      return await target.callback(payload.args, callCtx);
    } catch {
      return { isError: true, content: [{ type: "text", text: "Confirmation token is invalid, expired, or belongs to another user or company. No change was made." }] };
    }
  }) as never);
}
