/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * The Worker serves `/mcp` and consumes its queues. Cloudflare finds the
 * consumer through the default export's `queue()` method, declared beside
 * `fetch()`; this suite fails if that export is ever dropped.
 */
describe("queue wiring", () => {
  it("exports the queue() handler beside fetch()", () => {
    // The test plugin types `exports.default` as the fetch-shaped stub, so read
    // the module's other export without trusting that narrower type.
    const worker = exports.default as unknown as {
      fetch?: unknown;
      queue?: unknown;
    };
    expect(typeof worker.fetch).toBe("function");
    expect(typeof worker.queue).toBe("function");
  });
});
