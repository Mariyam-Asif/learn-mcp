import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  cancelReport,
  createReport,
  isFinishedReportStatus,
  markReportFailed,
  readReport,
  REPORT_STATUSES,
  type ReportRecord,
  type ReportSummary,
  type SalesReportParams,
} from "./report-commands";
import { tenantEnvelope, type TenantContext } from "./tenant";
import { readMemberRole } from "./tenant";
import {
  LARGE_REPORT_ORDER_THRESHOLD,
  REPORT_APPROVAL_EVENT,
  REPORT_CONFIRMATION_EVENT,
  REPORT_CONFIRMATION_REQUEST_KEY,
  SALES_REPORT_WORKFLOW_NAME,
} from "./report-events";
import { withWorkflowSpan } from "./telemetry";
import { withTenantDatabase } from "./tenant-router";
import type { UserState } from "./user-state";
import { writeLimitError } from "./write-limit";
import { TASK_STATUS_URI } from "./widget-uris";

/**
 * The two tools that drive the sales report Workflow: one starts a run and
 * answers at once, the other reports on a run.
 *
 * The split is the point of the step. Building a year of totals takes longer
 * than a tool call may stay open, so `start_sales_report` only writes the
 * report's row, starts the run and returns its ID. The model then asks
 * `get_report_status` whenever it needs an answer, and the run keeps working
 * even if the person closes the chat.
 */

/** The states a Workflow instance reports for itself, as the runtime names them. */
const RUN_STATUSES = [
  "queued",
  "running",
  "paused",
  "errored",
  "terminated",
  "complete",
  "waiting",
  "waitingForPause",
  "rollingBack",
  "unknown",
] as const;
type RunStatus = (typeof RUN_STATUSES)[number];

/** The Workflow's own view of a run, or null when it cannot be read. */
type RunState = {
  status: RunStatus;
  error: string | null;
};

const startReportInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .describe("The calendar year to report on, for example 2025."),
}).strict();

/** Exported so a test can check the tool's real payload against the contract. */
export const startReportOutput = z.object({
  reportId: z.string(),
  year: z.number().int(),
  /** Always `queued`: the run has been created and has not finished a step yet. */
  status: z.literal("queued"),
});
const groupTotal = z.object({
  revenue: z.string().describe("Revenue in the company's currency, as a decimal string."),
  units: z.string().describe("Whole units sold, as a string."),
  orders: z.number().int(),
});

const reportSummary = z.object({
  year: z.number().int(),
  pages: z.number().int(),
  totals: groupTotal,
  months: z.array(groupTotal.extend({ month: z.string() })),
  products: z.array(groupTotal.extend({ name: z.string() })),
  customers: z.array(groupTotal.extend({ name: z.string() })),
});

const reportStatusInput = z.object({
  reportId: z
    .uuid()
    .describe("The report ID that start_sales_report returned; it is also the Workflow run's ID."),
}).strict();

const taskIdInput = z.object({ taskId: z.string().uuid() }).strict();
const taskConfirmationResponse = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ confirm: z.boolean() }).strict().optional(),
}).strict();
const taskUpdateInput = z.object({
  taskId: z.string().uuid(),
  inputResponses: z.object({ [REPORT_CONFIRMATION_REQUEST_KEY]: taskConfirmationResponse }).partial().strict(),
}).strict();
const TASK_EXTENSION = "io.modelcontextprotocol/tasks";
const TASK_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const taskResult = z.object({
  resultType: z.literal("task"),
  taskId: z.string().uuid(),
  status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.number().int().nonnegative().optional(),
  pollIntervalMs: z.number().int().positive().optional(),
  statusMessage: z.string().optional(),
  inputRequests: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.record(z.string(), z.unknown()).optional(),
});

function clientSupportsTasks(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } })?.mcpReq?.envelope;
  const meta = envelope?.[TASK_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(meta?.extensions?.[TASK_EXTENSION]);
}

function requireTasksCapability(ctx: unknown): void {
  if (!clientSupportsTasks(ctx)) {
    throw new ProtocolError(
      ProtocolErrorCode.MissingRequiredClientCapability,
      `This request requires the ${TASK_EXTENSION} client capability.`,
    );
  }
}

const approveReportInput = z.object({
  reportId: z.uuid().describe("The report ID returned by start_sales_report."),
}).strict();

export const approveReportOutput = z.object({
  reportId: z.string(),
  status: z.literal("approval_received"),
});

/** Exported so a test can check the tool's real payload against the contract. */
export const reportStatusOutput = z.object({
  reportId: z.string(),
  year: z.number().int(),
  /** The report's own state, which is what a person should be told. */
  status: z.enum(REPORT_STATUSES),
  /** True once the report can no longer change: published, refused, expired or failed. */
  finished: z.boolean(),
  currentStep: z.string(),
  /** The Workflow instance's state, or null while the run is not readable yet. */
  runStatus: z.enum(RUN_STATUSES).nullable(),
  orderCount: z.number().int(),
  pageCount: z.number().int(),
  pagesDone: z.number().int(),
  /** Null until the totals are ready; then the whole report, top ten included. */
  summary: reportSummary.nullable(),
  error: z.string().nullable(),
  refusalReason: z.string().nullable(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/**
 * Ask the Workflow instance how the run itself is doing.
 *
 * Only called once the report row has been read for this company, so a guessed
 * ID from another company never reaches another company's run. A failure to
 * read the instance is not an error worth failing the tool for: the report row
 * is the answer, and the instance may simply not have been created yet.
 */
async function readRun(env: Env, reportId: string): Promise<RunState | null> {
  return withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "get_status", async (span) => {
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
      const status = await instance.status();
      span.setAttribute("workflow.run_status", status.status);
      return {
        status: status.status,
        error: status.error ? "The Workflow failed because an internal operation failed." : null,
      };
    } catch {
      span.setAttribute("workflow.run_status", "unavailable");
      return null;
    }
  });
}

/** The figures in one short paragraph: the whole year, then the top three. */
function describeTotals(summary: ReportSummary): string {
  const products = summary.products
    .slice(0, 3)
    .map((product) => `${product.name} ${product.revenue}`)
    .join(", ");
  const customers = summary.customers
    .slice(0, 3)
    .map((customer) => `${customer.name} ${customer.revenue}`)
    .join(", ");

  const parts = [
    `Revenue ${summary.totals.revenue} from ${summary.totals.orders} order(s) ` +
      `and ${summary.totals.units} unit(s), summed over ${summary.pages} page(s).`,
  ];
  if (products) parts.push(`Top products: ${products}.`);
  if (customers) parts.push(`Top customers: ${customers}.`);
  return parts.join(" ");
}

/** What a text-only client shows for one report. */
function describeReport(report: ReportRecord, run: RunState | null): string {
  let head: string;
  switch (report.status) {
    case "queued":
      head = `The ${report.year} sales report is queued and has not started yet.`;
      break;
    case "running":
      head =
        report.pageCount > 0
          ? `The ${report.year} sales report is still running: ${report.currentStep} ` +
            `(${report.pagesDone} of ${report.pageCount} page(s) read).`
          : `The ${report.year} sales report is still running: ${report.currentStep}.`;
      break;
    case "awaiting_approval":
      head =
        `The ${report.year} sales report is built and waiting for a company admin ` +
        "to approve publishing.";
      break;
    case "published":
      head =
        `The ${report.year} sales report was published` +
        `${report.publishedAt ? ` on ${report.publishedAt}` : ""}.`;
      break;
    case "refused":
      head =
        `The ${report.year} sales report was refused: ` +
        `${report.refusalReason ?? "no reason was recorded."}`;
      break;
    case "expired":
      head =
        `The ${report.year} sales report expired before it was approved, so it was never ` +
        "published. Start a new report if it is still needed.";
      break;
    case "failed":
      head =
        `The ${report.year} sales report failed: ${report.error ?? "no reason was recorded."} ` +
        "Start a new report with start_sales_report.";
      break;
    case "cancelled":
      head = `The ${report.year} sales report was cancelled: ${report.error ?? "the task was cancelled."}`;
      break;
  }

  const lines = [head];
  if (report.summary) lines.push(describeTotals(report.summary));

  // The runtime can stop a run without the run's own failure step recording why.
  // Say so plainly instead of showing a report that says "running" forever.
  if (
    run &&
    (run.status === "errored" || run.status === "terminated") &&
    !isFinishedReportStatus(report.status)
  ) {
    lines.push(
      `The run itself is ${run.status}${run.error ? `: ${run.error}` : "."} ` +
        "Start a new report if you still need these figures.",
    );
  }

  return lines.join(" ");
}

/** Register the report tools for the verified company and person. */
export function registerReportTools(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
  userState: DurableObjectStub<UserState>,
): void {
  server.server.registerCapabilities({ extensions: { [TASK_EXTENSION]: {} } });

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Use this when someone asks for a saved yearly sales report, a year-end summary, or figures that take a while to build, " +
        "especially on clients without MCP Tasks support. " +
        "It starts a background Workflow run for one calendar year and returns a report ID immediately, so the call does not wait for the work. " +
        "The run reads that year's orders in pages and saves totals by month, product and customer; ask get_report_status with the ID to follow it, " +
        "and a company admin approves it before it is published. " +
        "For clients that support MCP Tasks, use generate_sales_report instead to get a task handle. " +
        "Any member of the company may start a report. The company and user come from the verified sign-in, so never send a company or user ID. " +
        "Starting a report counts towards the write limit.",
      inputSchema: startReportInput,
      outputSchema: startReportOutput,
      annotations: {
        title: "Start a yearly sales report",
        // It writes a report row and starts a run.
        readOnlyHint: false,
        // It only adds a report; it never replaces or deletes anything.
        destructiveHint: false,
        // Two calls are two reports, on purpose: the second gets its own ID.
        idempotentHint: false,
        // Everything it needs is in the database and the year argument.
        openWorldHint: false,
      },
    },
    async ({ year }) => {
      const limited = await writeLimitError(userState);
      if (limited) return limited;

      // The report's ID is made here, before the run exists, so the tool can
      // return it at once and a status call a second later already finds the
      // row. It is also the Workflow instance's ID, so the report and the run
      // can be matched in a log line.
      const reportId = crypto.randomUUID();

      try {
        await withTenantDatabase(env, ctx, (client) =>
          createReport(client, ctx.orgId, {
            reportId,
            requestedBy: ctx.userId,
            year,
          }),
        );
      } catch (error) {
        console.error("Could not record a sales report.", {
          reportId,
          failure: "operation_failed",
        });
        return toolError(
          "The report was not started: its row could not be saved, so no run was created. Retry in a moment.",
        );
      }

      // The params carry the step 7 tenant envelope, built from the verified
      // token: a run outlives this request, so it must carry who it acts for.
      const params: SalesReportParams = { ...tenantEnvelope(ctx), year };
      try {
        await withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "create", () =>
          env.SALES_REPORT_WORKFLOW.create({ id: reportId, params }),
        );
      } catch (error) {
        const message = "The report could not be recorded because an internal operation failed.";
        console.error("Could not start a sales report run.", { reportId, message });
        // The row exists but no run will fill it. Marking it failed means a
        // status call says why instead of showing "queued" forever.
        await withTenantDatabase(env, ctx, (client) =>
          markReportFailed(
            client,
            ctx.orgId,
            reportId,
            `The Workflow run could not be started: ${message}`,
          ),
        ).catch(() => undefined);
        return toolError(
          "The report was not started: Cloudflare Workflows refused to create the run. " +
            "It is marked failed, so no figures will arrive. Retry in a moment.",
        );
      }

      return {
        content: [{
          type: "text" as const,
          text:
            `Started the ${year} sales report. Report ID: ${reportId}. ` +
            "The run builds it in the background; ask get_report_status with this ID to follow it. " +
            "A company admin must approve it before it is published.",
        }],
        structuredContent: { reportId, year, status: "queued" as const },
      };
    },
  );

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Start a background sales report as an MCP task and return its task handle immediately. " +
        "Use this on clients that support MCP Tasks so the client can follow progress with tasks/get. " +
        "For clients without MCP Tasks support, use start_sales_report and get_report_status instead. " +
        "A company admin must approve the report before it is published.",
      inputSchema: startReportInput.shape,
      annotations: { title: "Generate a sales report", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
    },
    async ({ year }, toolContext) => {
      requireTasksCapability(toolContext);
      const limited = await writeLimitError(userState);
      if (limited) return limited;
      const reportId = crypto.randomUUID();
      try {
        await withTenantDatabase(env, ctx, (client) => createReport(client, ctx.orgId, {
          reportId, requestedBy: ctx.userId, year,
        }));
      } catch (error) {
        console.error("Could not record a sales report.", { reportId, failure: "operation_failed" });
        return toolError("The report was not started: its row could not be saved, so no run was created. Retry in a moment.");
      }
      try {
        const params: SalesReportParams = { ...tenantEnvelope(ctx), year };
        await withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "create", () =>
          env.SALES_REPORT_WORKFLOW.create({ id: reportId, params }),
        );
      } catch (error) {
        const message = "The report could not be started because an internal operation failed.";
        await withTenantDatabase(env, ctx, (client) => markReportFailed(client, ctx.orgId, reportId, `The Workflow run could not be started: ${message}`)).catch(() => undefined);
        return toolError("The report was not started: Cloudflare Workflows refused to create the run. It is marked failed.");
      }
      const now = new Date().toISOString();
      return {
        resultType: "task" as const,
        content: [{ type: "text" as const, text: `Started the ${year} sales report task.` }],
        taskId: reportId,
        status: "working" as const,
        createdAt: now,
        lastUpdatedAt: now,
        ttlMs: 7 * 24 * 60 * 60 * 1000,
        pollIntervalMs: 5_000,
        statusMessage: `The ${year} sales report is queued.`,
        structuredContent: {
          taskId: reportId,
          status: "working",
          year,
          currentStep: "queued",
          orderCount: 0,
          pageCount: 0,
          pagesDone: 0,
        },
      };
    },
  );

  server.server.setRequestHandler("tasks/get", { params: taskIdInput }, async ({ taskId }, taskContext) => {
    requireTasksCapability(taskContext);
    let report: ReportRecord | null;
    try {
      report = await withTenantDatabase(env, ctx, (client) => readReport(client, ctx.orgId, taskId));
    } catch (error) {
      console.error("Could not read an MCP task.", { taskId, failure: "operation_failed" });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not read that task right now.");
    }
    if (!report || report.requestedBy !== ctx.userId) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
    }

    const run = await readRun(env, taskId);
    const waitingForConfirmation = report.currentStep.startsWith("waiting for confirmation (");
    const finished = isFinishedReportStatus(report.status);
    const failed = report.status === "failed" || run?.status === "errored";
    const cancelled = report.status === "cancelled" || run?.status === "terminated";
    const status = cancelled ? "cancelled" : failed ? "failed" : finished ? "completed" : "working";
    const effectiveStatus = waitingForConfirmation && status === "working" ? "input_required" : status;
    const result = status === "completed"
      ? { content: [{ type: "text" as const, text: describeReport(report, run) }], structuredContent: {
          reportId: report.reportId, year: report.year, status: report.status,
          currentStep: report.currentStep, orderCount: report.orderCount,
          pageCount: report.pageCount, pagesDone: report.pagesDone,
          summary: report.summary, error: report.error ?? null,
          refusalReason: report.refusalReason, publishedAt: report.publishedAt,
        } }
      : undefined;
    return {
      resultType: "complete",
      taskId, status: effectiveStatus, createdAt: report.createdAt, lastUpdatedAt: report.updatedAt,
      ttlMs: 7 * 24 * 60 * 60 * 1000, pollIntervalMs: 5_000,
      statusMessage: describeReport(report, run), ...(result ? { result } : {}),
      ...(effectiveStatus === "input_required" ? { inputRequests: {
        [REPORT_CONFIRMATION_REQUEST_KEY]: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: `This ${report.year} sales report contains ${report.orderCount.toLocaleString()} orders across ${report.pageCount} pages, above the ${LARGE_REPORT_ORDER_THRESHOLD.toLocaleString()}-order confirmation threshold. Continue?`,
            requestedSchema: {
              type: "object",
              properties: { confirm: { type: "boolean", title: "Build this report?" } },
              required: ["confirm"],
            },
          },
        },
      } } : {}),
      ...(effectiveStatus === "failed" ? { error: { code: -32603, message: report.error ?? run?.error ?? "The Workflow failed." } } : {}),
    };
  });

  server.server.setRequestHandler("tasks/update", { params: taskUpdateInput }, async ({ taskId, inputResponses }, taskContext) => {
    requireTasksCapability(taskContext);
    let report: ReportRecord | null;
    try {
      report = await withTenantDatabase(env, ctx, (client) => readReport(client, ctx.orgId, taskId));
    } catch (error) {
      console.error("Could not read a task for update.", { taskId, failure: "operation_failed" });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not update that task right now.");
    }
    if (!report || report.requestedBy !== ctx.userId) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
    }
    if (!report.currentStep.startsWith("waiting for confirmation (")) {
      return { resultType: "complete" };
    }
    const response = inputResponses[REPORT_CONFIRMATION_REQUEST_KEY] as {
      action?: string; content?: { confirm?: unknown };
    } | undefined;
    if (!response) return { resultType: "complete" };

    // The current request is already membership-checked at the MCP boundary;
    // check once more here before accepting a consequential Workflow event.
    const role = await readMemberRole(env, ctx.orgId, ctx.userId);
    if (role === null) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
    }
    const confirmed = response.action === "accept" && response.content?.confirm === true;
    try {
      await withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "send_event", async () => {
        const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
        await instance.sendEvent({
          type: REPORT_CONFIRMATION_EVENT,
          payload: { orgId: ctx.orgId, userId: ctx.userId, confirmed },
        });
      });
    } catch (error) {
      console.error("Could not send task confirmation.", { taskId, failure: "operation_failed" });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not deliver the task confirmation.");
    }
    return { resultType: "complete" };
  });

  server.server.setRequestHandler("tasks/cancel", { params: taskIdInput }, async ({ taskId }, taskContext) => {
    requireTasksCapability(taskContext);
    let report: ReportRecord | null;
    try {
      report = await withTenantDatabase(env, ctx, (client) => readReport(client, ctx.orgId, taskId));
    } catch (error) {
      console.error("Could not read a task for cancellation.", { taskId, failure: "operation_failed" });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not cancel that task right now.");
    }
    if (!report || report.requestedBy !== ctx.userId) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
    }
    if (!isFinishedReportStatus(report.status)) {
      try {
        await withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "terminate", async (span) => {
          const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
          const run = await instance.status();
          if (run.status !== "complete" && run.status !== "errored" && run.status !== "terminated") {
            await instance.terminate();
            await withTenantDatabase(env, ctx, (client) =>
              cancelReport(client, ctx.orgId, taskId, "The report task was cancelled by its owner."),
            );
            span.setAttribute("workflow.run_status", "terminated");
          } else {
            span.setAttribute("workflow.run_status", run.status);
          }
        });
      } catch (error) {
        console.error("Could not cancel a report Workflow.", { taskId, failure: "operation_failed" });
        throw new ProtocolError(ProtocolErrorCode.InternalError, "Could not terminate the report Workflow.");
      }
    }
    return { resultType: "complete" };
  });

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Use this when someone asks how a sales report started with start_sales_report is going, or wants its figures. " +
        "It returns the current step, how many pages are done, any error, and, once the totals are ready, a short summary " +
        "(year totals, months, top products and top customers). " +
        "Only reports of the signed-in company are visible, so a report ID from another company looks like one that does not exist. " +
        "Read-only: calling it twice returns the same state and changes nothing.",
      inputSchema: reportStatusInput,
      outputSchema: reportStatusOutput,
      annotations: {
        title: "Check a sales report",
        // It only reads the report row and the run's status.
        readOnlyHint: true,
        destructiveHint: false,
        // Asking twice returns the same report.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId }) => {
      // The company check comes first, and it is the row read: row-level
      // security and the explicit `org_id` filter mean a report from another
      // company is not found here, exactly like an ID that never existed.
      let report: ReportRecord | null;
      try {
        report = await withTenantDatabase(env, ctx, (client) =>
          readReport(client, ctx.orgId, reportId),
        );
      } catch (error) {
        console.error("Could not read a sales report.", {
          reportId,
          failure: "operation_failed",
        });
        return toolError("Could not read that sales report right now. Retry shortly.");
      }

      if (!report) {
        return toolError(
          `No sales report with ID "${reportId}" was started in this company. ` +
            "Check the ID that start_sales_report returned; another company's report is not visible here.",
        );
      }

      // Only now touch the run: a guessed ID from another company never gets
      // this far, so the Workflow binding is never asked about it.
      const run = await readRun(env, reportId);

      return {
        content: [{ type: "text" as const, text: describeReport(report, run) }],
        structuredContent: {
          reportId: report.reportId,
          year: report.year,
          status: report.status,
          finished: isFinishedReportStatus(report.status),
          currentStep: report.currentStep,
          runStatus: run?.status ?? null,
          orderCount: report.orderCount,
          pageCount: report.pageCount,
          pagesDone: report.pagesDone,
          summary: report.summary,
          // The row's own error wins; a run that stopped without recording one
          // still gives the model something to report.
          error: report.error ?? run?.error ?? null,
          refusalReason: report.refusalReason,
          publishedAt: report.publishedAt,
          createdAt: report.createdAt,
          updatedAt: report.updatedAt,
        },
      };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Use this when a company admin has reviewed a completed sales report and approves publishing it. " +
        "Only a current company admin may approve. Pass the report ID returned by start_sales_report; " +
        "the approval is sent to that company's Workflow run, and the run checks the approver and report starter again before publishing.",
      inputSchema: approveReportInput,
      outputSchema: approveReportOutput,
      annotations: {
        title: "Approve a sales report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId }) => {
      // `ctx.role` was re-read from the auth database at this request boundary.
      if (ctx.role !== "admin") {
        return toolError("Only a current admin of this company can approve a sales report.");
      }

      let report: ReportRecord | null;
      try {
        report = await withTenantDatabase(env, ctx, (client) =>
          readReport(client, ctx.orgId, reportId),
        );
      } catch (error) {
        console.error("Could not read a sales report for approval.", {
          reportId,
          failure: "operation_failed",
        });
        return toolError("Could not check that report right now. Retry shortly.");
      }
      if (!report) {
        return toolError("That report was not found in this company.");
      }
      if (report.status !== "awaiting_approval") {
        return toolError(
          `This report is ${report.status}; only a report awaiting approval can be approved.`,
        );
      }

      try {
        await withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "send_event", async () => {
          const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
          await instance.sendEvent({
            type: REPORT_APPROVAL_EVENT,
            payload: { approverId: ctx.userId },
          });
        });
      } catch (error) {
        console.error("Could not send report approval.", {
          reportId,
          failure: "operation_failed",
        });
        return toolError(
          "The approval could not be sent to the Workflow run. Check the report status and retry if it is still awaiting approval.",
        );
      }

      return {
        content: [{ type: "text" as const, text: "Approval received. The Workflow will re-check access before publishing the report." }],
        structuredContent: { reportId, status: "approval_received" as const },
      };
    },
  );
}
