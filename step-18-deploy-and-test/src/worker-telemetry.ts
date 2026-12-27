import { tracing } from "cloudflare:workers";
import { installSpanTracer, type SpanHandle } from "./telemetry";

/**
 * Connect Cloudflare's tracing API to the shared telemetry helpers. Only
 * Worker entry modules import this file, so Node scripts and Node tests never
 * load `cloudflare:workers`.
 */
installSpanTracer({
  enterSpan<T>(name: string, callback: (span: SpanHandle) => T): T {
    return tracing.enterSpan(name, (span) => callback(span));
  },
});
