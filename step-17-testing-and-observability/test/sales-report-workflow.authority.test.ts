/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REPORT_CONFIRMATION_EVENT } from "../src/report-events";
import { seedMember } from "./support";

const testWorkflow = (env as typeof env & {
  SALES_REPORT_WORKFLOW_TEST: Workflow;
}).SALES_REPORT_WORKFLOW_TEST;

const COUNT_STEP = "count the year's orders";
const CONFIRMATION_STEP = "request confirmation for the large report";

describe("sales report Workflow authority while waiting", () => {
  it("cancels when the starter is removed before confirming a large report", async () => {
    const params = {
      orgId: "removed-starter-company",
      userId: "removed-starter-user",
      requestId: "removed-starter-request",
      year: 2025,
    };
    await seedMember({ userId: params.userId, orgId: params.orgId, role: "admin" });

    await using workflow = await introspectWorkflow(testWorkflow);
    await workflow.modifyAll(async (modifier) => {
      await modifier.mockStepResult(
        { name: "open the report" },
        { status: "running", year: params.year },
      );
      await modifier.mockStepResult({ name: COUNT_STEP }, { orders: 12_001, pages: 2 });
      // The report row write is isolated from Neon. Completing this step is the
      // barrier immediately before waitForEvent; the event is buffered if the
      // Workflow has not yet entered its wait when the client sends it.
      await modifier.mockStepResult({ name: CONFIRMATION_STEP }, {});
      await modifier.mockStepResult({ name: "record refused report confirmation" }, {});
    });

    const created = await testWorkflow.create({ params });
    const [instance] = await workflow.get();
    expect(instance).toBeDefined();
    await instance.waitForStepResult({ name: CONFIRMATION_STEP });

    await env.learn_mcp_step_17_auth
      .prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
      .bind(params.orgId, params.userId)
      .run();

    const liveInstance = await testWorkflow.get(created.id);
    await liveInstance.sendEvent({
      type: REPORT_CONFIRMATION_EVENT,
      payload: { orgId: params.orgId, userId: params.userId, confirmed: true },
    });
    await instance.waitForStatus("complete");

    await expect(instance.getOutput()).resolves.toEqual({
      reportId: created.id,
      status: "cancelled",
      pages: 2,
      orders: 0,
    });
    await expect(instance.waitForStepResult({ name: "recheck report starter membership" }))
      .resolves.toBeNull();
  });

  it("cancels when the confirmation comes from a different user or company", async () => {
    const params = {
      orgId: "wrong-confirmer-company",
      userId: "wrong-confirmer-starter",
      requestId: "wrong-confirmer-request",
      year: 2025,
    };
    await seedMember({ userId: params.userId, orgId: params.orgId, role: "admin" });

    await using workflow = await introspectWorkflow(testWorkflow);
    await workflow.modifyAll(async (modifier) => {
      await modifier.mockStepResult(
        { name: "open the report" },
        { status: "running", year: params.year },
      );
      await modifier.mockStepResult({ name: COUNT_STEP }, { orders: 12_001, pages: 2 });
      await modifier.mockStepResult({ name: CONFIRMATION_STEP }, {});
      await modifier.mockStepResult({ name: "record refused report confirmation" }, {});
    });

    const created = await testWorkflow.create({ params });
    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: CONFIRMATION_STEP });

    const liveInstance = await testWorkflow.get(created.id);
    await liveInstance.sendEvent({
      type: REPORT_CONFIRMATION_EVENT,
      payload: { orgId: params.orgId, userId: "some-other-user", confirmed: true },
    });
    await instance.waitForStatus("complete");

    await expect(instance.getOutput()).resolves.toEqual({
      reportId: created.id,
      status: "cancelled",
      pages: 2,
      orders: 0,
    });
    await expect(
      instance.waitForStepResult({ name: "record refused report confirmation" }),
    ).resolves.toEqual({});
  });

  it("cancels when the starter declines the large report", async () => {
    const params = {
      orgId: "declined-confirmer-company",
      userId: "declined-confirmer-starter",
      requestId: "declined-confirmer-request",
      year: 2025,
    };
    await seedMember({ userId: params.userId, orgId: params.orgId, role: "admin" });

    await using workflow = await introspectWorkflow(testWorkflow);
    await workflow.modifyAll(async (modifier) => {
      await modifier.mockStepResult(
        { name: "open the report" },
        { status: "running", year: params.year },
      );
      await modifier.mockStepResult({ name: COUNT_STEP }, { orders: 12_001, pages: 2 });
      await modifier.mockStepResult({ name: CONFIRMATION_STEP }, {});
      await modifier.mockStepResult({ name: "record declined report confirmation" }, {});
    });

    const created = await testWorkflow.create({ params });
    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: CONFIRMATION_STEP });

    const liveInstance = await testWorkflow.get(created.id);
    await liveInstance.sendEvent({
      type: REPORT_CONFIRMATION_EVENT,
      payload: { orgId: params.orgId, userId: params.userId, confirmed: false },
    });
    await instance.waitForStatus("complete");

    await expect(instance.getOutput()).resolves.toEqual({
      reportId: created.id,
      status: "cancelled",
      pages: 2,
      orders: 0,
    });
    await expect(
      instance.waitForStepResult({ name: "record declined report confirmation" }),
    ).resolves.toEqual({});
  });
});
