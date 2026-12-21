/** Only bounded metadata belongs in the tool audit trail; arguments and output are forbidden. */
export type ToolAuditResult = "success" | "error" | "rate_limited";

export type ToolAuditEntry = {
  event: "mcp.tool.audit";
  timestamp: string;
  orgId: string;
  userId: string;
  tool: string;
  result: ToolAuditResult;
};

export function createToolAuditEntry(input: Omit<ToolAuditEntry, "event" | "timestamp">, now = new Date()): ToolAuditEntry {
  return {
    event: "mcp.tool.audit",
    timestamp: now.toISOString(),
    orgId: input.orgId,
    userId: input.userId,
    tool: input.tool,
    result: input.result,
  };
}

/** Log an allowlisted record. Never pass arguments, result content or exception messages here. */
export function writeToolAudit(entry: ToolAuditEntry): void {
  console.log("mcp.tool.audit", entry);
}
