/**
 * The per-user write limit, and the tool error that reports it.
 *
 * This lives apart from `user-state.ts` so that tools and Node tests can import
 * it without loading `cloudflare:workers`, which only exists in the Workers
 * runtime. The Durable Object imports the constants and does the counting.
 */

/** Write-tool calls one user may make in a minute; read tools are not counted. */
export const WRITE_LIMIT_PER_MINUTE = 20;

/** All MCP tool calls per signed-in user, including reads and searches. */
export const TOOL_CALL_LIMIT_PER_MINUTE = 120;

/** The fixed window the write limit is counted in. */
export const WRITE_LIMIT_WINDOW_MS = 60_000;

/** The rate-limit answer, small enough to read in the tool's error message. */
export type WriteLimitResult = {
  allowed: boolean;
  remaining: number;
  /** Whole seconds until the current window ends; 0 when the call is allowed. */
  retryAfterSeconds: number;
};

/**
 * The one method the guard needs, so it accepts the real Durable Object stub
 * without importing the class. Node tests pass a stand-in with the same shape.
 */
export type WriteLimiter = {
  checkWrite: () => Promise<WriteLimitResult>;
};

export type ToolCallLimiter = {
  checkToolCall: () => Promise<WriteLimitResult>;
};

/** The tool-error shape the SDK renders. */
export type WriteLimitToolError = {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
};

/**
 * Check the user's write limit before a write tool does any work. Returns null
 * when the call may proceed, or a clear, recoverable tool error when it may not.
 * The message tells the model what happened and when to try again, so it stops
 * retrying instead of hammering the limiter.
 */
export async function writeLimitError(
  limiter: WriteLimiter,
): Promise<WriteLimitToolError | null> {
  const limit = await limiter.checkWrite();
  if (limit.allowed) return null;

  return {
    isError: true,
    content: [{
      type: "text",
      text:
        `Rate limited (429): this account allows at most ${WRITE_LIMIT_PER_MINUTE} write calls per minute, ` +
        `and the limit has been reached. Wait ${limit.retryAfterSeconds} second(s), then retry once; ` +
        "calls made before then are refused and do not change anything. Read-only tools still work.",
    }],
  };
}

/** General per-user tool-call limit, separate from the stricter write limit. */
export async function toolCallLimitError(
  limiter: ToolCallLimiter,
): Promise<WriteLimitToolError | null> {
  const limit = await limiter.checkToolCall();
  if (limit.allowed) return null;
  return {
    isError: true,
    content: [{
      type: "text",
      text:
        `Rate limited (429): this account allows at most ${TOOL_CALL_LIMIT_PER_MINUTE} tool calls per minute. ` +
        `Wait ${limit.retryAfterSeconds} second(s), then retry once.`,
    }],
  };
}
