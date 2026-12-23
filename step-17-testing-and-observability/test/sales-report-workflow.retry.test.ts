/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const COUNT_STEP = "count the year's orders";
const testWorkflow = (env as typeof env & {
  SALES_REPORT_WORKFLOW_TEST: Workflow;
}).SALES_REPORT_WORKFLOW_TEST;

describe("sales report Workflow retries", () => {
  it("retries the yearly order count after one transient failure", async () => {
    const params = {
      orgId: "retry-company",
      userId: "retry-starter",
      requestId: "retry-request",
      year: 2025,
    };

    await using workflow = await introspectWorkflow(testWorkflow);
    await workflow.modifyAll(async (modifier) => {
      await modifier.disableRetryDelays([{ name: COUNT_STEP }]);
      await modifier.mockStepError(
        { name: COUNT_STEP },
        new Error("One-time test failure"),
        1,
      );
      // Workflows returns this result only after consuming the one injected
      // error and retrying the same step.
      await modifier.mockStepResult({ name: COUNT_STEP }, { orders: 1, pages: 1 });

      // Isolate the retry test from Neon while allowing the real sales-report
      // Workflow to progress through its database-backed steps.
      await modifier.mockStepResult(
        { name: "open the report" },
        { status: "running", year: 2025 },
      );
      await modifier.mockStepResult(
        { name: "read orders page 1" },
        { page: 1, orders: 1, parts: 1, lastOrderId: null },
      );
      await modifier.mockStepResult(
        { name: "total the report" },
        { status: "awaiting_approval" },
      );
      await modifier.mockStepResult(
        { name: "recheck authority and publish" },
        { status: "published", reason: null },
      );
    });

    const created = await testWorkflow.create({ params });
    const [instance] = await workflow.get();
    expect(instance).toBeDefined();

    await expect(instance.waitForStepResult({ name: COUNT_STEP })).resolves.toEqual({
      orders: 1,
      pages: 1,
    });

    // Send the approval without waiting for a local status transition: the
    // Miniflare Workflow engine keeps waitForEvent runs in "running" status.
    // The event is buffered if the Workflow has not reached waitForEvent yet.
    const liveInstance = await testWorkflow.get(created.id);
    await liveInstance.sendEvent({
      type: "report_approval",
      payload: { approverId: "retry-admin" },
    });
    await instance.waitForStatus("complete");
    await expect(instance.getOutput()).resolves.toEqual({
      reportId: created.id,
      status: "published",
      pages: 1,
      orders: 1,
    });
  });

});
