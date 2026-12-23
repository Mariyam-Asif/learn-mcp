/** Only bounded metadata belongs in the tool audit trail; arguments and output are forbidden. */
export type ToolAuditResult = "success" | "error" | "rate_limited";

/** Bounded failure classification. Never use an exception message or stack here. */
export type ToolAuditErrorType = "rate_limited" | "tool_error" | "exception";

export type ToolAuditEntry = {
  event: "mcp.tool.audit";
  timestamp: string;
  orgId: string;
  userId: string;
  tool: string;
  result: ToolAuditResult;
  errorType: ToolAuditErrorType | null;
  durationMs: number;
};

export function createToolAuditEntry(input: Omit<ToolAuditEntry, "event" | "timestamp">, now = new Date()): ToolAuditEntry {
  const finiteDuration = Number.isFinite(input.durationMs) ? input.durationMs : 0;
  const durationMs = Math.min(Math.max(0, Math.round(finiteDuration)), 86_400_000);
  return {
    event: "mcp.tool.audit",
    timestamp: now.toISOString(),
    orgId: input.orgId,
    userId: input.userId,
    tool: input.tool,
    result: input.result,
    errorType: input.errorType,
    durationMs,
  };
}

/** Log an allowlisted record. Never pass arguments, result content or exception messages here. */
export function writeToolAudit(entry: ToolAuditEntry): void {
  console.log("mcp.tool.audit", entry);
}
