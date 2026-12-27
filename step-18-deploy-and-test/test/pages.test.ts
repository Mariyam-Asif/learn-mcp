/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TEST_ORIGIN } from "./support";

/**
 * The pages a person uses before an AI client is connected.
 *
 * The company page is where an admin invites a member, and where a person
 * signs out to let someone else use the same browser. Demo runs and classroom
 * use both depend on that switch, so it is pinned here.
 */

describe("account pages", () => {
  it("shows the signed-in person and offers sign-out on the invite page", async () => {
    const response = await exports.default!.fetch(
      new Request(`${TEST_ORIGIN}/company`),
    );
    expect(response.status).toBe(200);

    const html = await response.text();
    expect(html).toContain('id="session-email"');
    expect(html).toContain('id="sign-out"');
    expect(html).toContain("/api/auth/sign-out");
  });
});
