/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * The Worker runs its own Workflow, so two things must stay true:
 *
 * - the entry module exports the class, because `cloudflare.config.ts` names it
 *   as the Workflow's `exportName` and Cloudflare runs an instance of that
 *   export; and
 * - the `SALES_REPORT_WORKFLOW` binding exists, because the tools call it to
 *   start a run and to read one back.
 *
 * Both are declared in configuration, so a rename or a dropped re-export would
 * otherwise only show up at deploy time.
 */
describe("Workflow wiring", () => {
  it("exports the Workflow class from the entry module", () => {
    // The test harness replaces an exported Workflow class with its own
    // `WorkflowImpl` object, so the name is what can be checked here: the
    // export must exist under the name `cloudflare.config.ts` gives as
    // `exportName`.
    expect(Object.keys(exports as unknown as Record<string, unknown>)).toContain(
      "SalesReportWorkflow",
    );
  });

  it("binds the Workflow so tools can start and read runs", () => {
    const workflow = env.SALES_REPORT_WORKFLOW;
    expect(typeof workflow.create).toBe("function");
    expect(typeof workflow.get).toBe("function");
  });
});
