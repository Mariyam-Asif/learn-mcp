/**
 * Privacy-safe helpers around Cloudflare Workers custom spans.
 *
 * These helpers also run in Node (scripts and Node tests), where
 * `cloudflare:workers` does not exist. The Worker entry registers the runtime
 * tracer once in `worker-telemetry.ts`; everywhere else these functions run the
 * operation unchanged without a tracer.
 */

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

export type SpanStatus = {
  code: "unset" | "ok" | "error";
  message?: string;
};

/** Only bounded exception metadata is recorded; messages and stacks can leak data. */
export type SpanException = {
  name: string;
  code?: string | number;
};

export type SpanHandle = {
  setAttribute(key: string, value: string | number | boolean): unknown;
  setStatus(status: SpanStatus): unknown;
  recordException(exception: SpanException): void;
};

export type SpanTracer = {
  enterSpan<T>(name: string, callback: (span: SpanHandle) => T): T;
};

let tracer: SpanTracer | null = null;

/** Called once by the Worker entry module to connect the runtime tracer. */
export function installSpanTracer(next: SpanTracer | null): void {
  tracer = next;
}

const NOOP_SPAN: SpanHandle = {
  setAttribute: () => undefined,
  setStatus: () => undefined,
  recordException: () => undefined,
};

export function setSpanAttributes(span: SpanHandle, attributes: SpanAttributes): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) span.setAttribute(key, value);
  }
}

/**
 * Run one operation inside a custom span. The span ends automatically when the
 * callback returns or throws. A failure records only a fixed classification,
 * never the exception message, query text, arguments or result content.
 */
export async function withSpan<T>(
  name: string,
  attributes: SpanAttributes,
  operation: (span: SpanHandle) => Promise<T> | T,
): Promise<T> {
  const active = tracer;
  if (!active) return await operation(NOOP_SPAN);

  return await active.enterSpan(name, async (span) => {
    setSpanAttributes(span, attributes);
    try {
      const result = await operation(span);
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      span.setAttribute("error.type", "operation_failed");
      span.recordException({ name: "OperationError" });
      span.setStatus({ code: "error", message: "operation_failed" });
      throw error;
    }
  });
}

/** Span for one database operation through Hyperdrive, pg, or D1. */
export function withDatabaseSpan<T>(
  operation: string,
  run: (span: SpanHandle) => Promise<T> | T,
  attributes: SpanAttributes = {},
): Promise<T> {
  return withSpan(
    `database.${operation}`,
    {
      "db.system": "postgresql",
      "db.operation": operation,
      ...attributes,
    },
    run,
  );
}

/** Span for one Cloudflare Queue send, batch send or message consumption. */
export function withQueueSpan<T>(
  queue: string,
  operation: string,
  run: (span: SpanHandle) => Promise<T> | T,
  attributes: SpanAttributes = {},
): Promise<T> {
  return withSpan(
    `queue.${operation}`,
    {
      "messaging.system": "cloudflare_queues",
      "messaging.destination.name": queue,
      "messaging.operation.type": operation,
      ...attributes,
    },
    run,
  );
}

/** Span for one call on a Cloudflare Workflow binding. */
export function withWorkflowSpan<T>(
  workflow: string,
  operation: string,
  run: (span: SpanHandle) => Promise<T> | T,
  attributes: SpanAttributes = {},
): Promise<T> {
  return withSpan(
    `workflow.${operation}`,
    {
      "cloudflare.workflow.name": workflow,
      "cloudflare.workflow.operation": operation,
      ...attributes,
    },
    run,
  );
}
