import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { markUntrustedResult } from "./untrusted";
import { createToolAuditEntry, writeToolAudit, type ToolAuditResult } from "./audit";
import type { TenantContext } from "./tenant";
import { toolCallLimitError, type ToolCallLimiter } from "./write-limit";

export const MCP_SCOPES = ["stockroom:read", "stockroom:write", "stockroom:admin"] as const;

const ADMIN_TOOLS = new Set([
  "list_company_members", "update_company_playbook", "update_company_settings",
  "invite_member", "remove_member", "add_policy_document", "approve_report",
]);
const WRITE_TOOLS = new Set([
  "add_to_draft", "clear_draft", "submit_draft", "create_order",
  "subscribe_events", "unsubscribe_events", "bulk_import_orders",
  "start_sales_report", "generate_sales_report", "confirm_action",
]);
const DATA_TOOLS = new Set([
  "list_my_companies", "list_company_members", "get_company_playbook", "get_company_settings",
  "answer_business_question", "list_orders", "get_sales_summary", "compare_designs",
  "list_recent_events", "get_import_status", "search_sales_policy", "find_products",
  "get_report_status", "create_order", "submit_draft",
]);

/** Add the SDK's per-tool OAuth challenge to every registered tool, including app tools. */
export function installToolScopeChallenges(
  server: McpServer,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  limiter: ToolCallLimiter,
): void {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: Record<string, unknown>, callback: (...args: never[]) => unknown) => {
    const scope = ADMIN_TOOLS.has(name)
      ? "stockroom:admin"
      : WRITE_TOOLS.has(name)
        ? "stockroom:write"
        : "stockroom:read";
    const inputSchema = config.inputSchema;
    const strictInput = inputSchema && typeof inputSchema === "object"
      ? typeof (inputSchema as { strict?: unknown }).strict === "function"
        ? (inputSchema as { strict: () => unknown }).strict()
        : z.strictObject(inputSchema as z.ZodRawShape)
      : inputSchema;
    const annotations = { ...(config.annotations as Record<string, unknown> | undefined), ...(DATA_TOOLS.has(name) ? { openWorldHint: true } : {}) };
    const guardedCallback = async (...args: never[]) => {
      let result: ToolAuditResult = "success";
      try {
        const limited = await toolCallLimitError(limiter);
        if (limited) {
          result = "rate_limited";
          return limited;
        }
        const value = await (callback as (...values: never[]) => Promise<Record<string, unknown>>)(...args);
        if (value?.isError === true) result = "error";
        return DATA_TOOLS.has(name) ? markUntrustedResult(value) : value;
      } catch (error) {
        result = "error";
        throw error;
      } finally {
        writeToolAudit(createToolAuditEntry({ ...tenant, tool: name, result }));
      }
    };
    return register(name, { ...config, ...(strictInput ? { inputSchema: strictInput } : {}), annotations, scopeChallenge: requireScopes(scope) } as never, guardedCallback as never);
  }) as typeof server.registerTool;
}
