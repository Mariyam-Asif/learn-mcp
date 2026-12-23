import "./worker-telemetry";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  countReportOrders,
  cancelReport,
  expireReport,
  isFinishedReportStatus,
  markReportFailed,
  openReport,
  publishReport,
  readReportPage,
  refuseReport,
  REPORT_PAGE_SIZE,
  salesReportParamsSchema,
  totalReport,
  updateReportProgress,
  type ReportStatus,
  type SalesReportParams,
} from "./report-commands";
import { readMemberRole } from "./tenant";
import { withTenantDatabase } from "./tenant-router";
import {
  LARGE_REPORT_ORDER_THRESHOLD,
  REPORT_APPROVAL_EVENT,
  REPORT_CONFIRMATION_EVENT,
  SALES_REPORT_WORKFLOW_NAME,
} from "./report-events";
import { withWorkflowSpan } from "./telemetry";

export { SALES_REPORT_WORKFLOW_NAME } from "./report-events";

/**
 * Run one Workflow step with a custom span named for its fixed step definition.
 * Step work replays after a resume, so the span shows which attempt ran and the
 * database or membership spans inside it nest underneath.
 */
async function runStep<T extends Rpc.Serializable<T>>(
  step: WorkflowStep,
  name: string,
  config: WorkflowStepConfig,
  callback: () => Promise<T>,
): Promise<T> {
  return step.do(name, config, () =>
    withWorkflowSpan(SALES_REPORT_WORKFLOW_NAME, "step", callback, {
      "cloudflare.workflow.step.name": name,
    }),
  );
}

/** Event name is part of the durable Workflow contract; keep it stable. */
const REPORT_APPROVAL_TIMEOUT = "7 days";
const REPORT_CONFIRMATION_TIMEOUT = "7 days";

/**
 * Building one company's yearly sales report, as a durable Cloudflare Workflow.
 *
 * Why a Workflow and not a long tool call: a year of orders takes longer than a
 * request may stay open, and a tool call that dies has no memory. A Workflow
 * saves each finished step's result, so a redeploy, an eviction or a Neon blip
 * resumes after the last finished page instead of starting the year again.
 *
 * What it cannot keep: the report itself, because a step result is capped at
 * 1 MiB. The numbers go to Neon (`public.reports` and `report_part_totals`)
 * while the run works, and the model reads them back through a tool.
 */

/**
 * Retry policy for the steps that touch the database.
 *
 * Five attempts over roughly five minutes with exponential backoff rides out a
 * dropped Neon connection or a Hyperdrive restart. Two minutes per attempt is
 * generous for one page of grouped SQL and small enough that a stuck query
 * fails the step while somebody is still watching.
 */
const DATABASE_STEP = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const satisfies WorkflowStepConfig;

/** What `run()` returns, and what `instance.status().output` holds. */
export type SalesReportRunResult = {
  reportId: string;
  status: ReportStatus;
  /** Pages the run read; 0 when the year had no orders. */
  pages: number;
  /** Orders read across those pages. */
  orders: number;
};

/**
 * The Workflow class.
 *
 * Every step that touches data opens its own tenant transaction through
 * `withTenantDatabase`. The rules of Workflows are explicit that a Hyperdrive
 * client must not be reused across steps, and opening one per step is also what
 * makes each step safe to retry on its own.
 *
 * Each step name below is fixed: the name is the key its saved result is stored
 * under, so a name built from a timestamp or a random value would make a resumed
 * run redo work it had already finished. The page steps are the exception that
 * proves the rule: `read orders page 3` is derived from the loop counter, which
 * is the same on every replay.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep,
  ): Promise<SalesReportRunResult> {
    const parsed = salesReportParamsSchema.safeParse(event.payload);
    if (!parsed.success) {
      // The tool builds these parameters from the verified token. A payload that
      // does not match means the wrong run was started, and no retry fixes that.
      throw new NonRetryableError(
        "The sales report run was started without a valid company, user and year. Start it again with start_sales_report.",
      );
    }

    const params = parsed.data;
    const { orgId, year } = params;
    // The report row and the Workflow instance share one ID, so a status call
    // and a `cf workflows` listing are talking about the same thing.
    const reportId = event.instanceId;
    let pages = 0;
    let orders = 0;

    // A Workflow carries the original actor into service execution. Recheck
    // membership immediately before every actor-authorized write so removal
    // takes effect even after the request that started this run has ended.
    const requireActorMembership = async () => {
      const role = await readMemberRole(this.env, orgId, params.userId);
      if (role === null) {
        throw new NonRetryableError(
          "The report stopped because the user who started it is no longer a member of this company.",
        );
      }
    };

    try {
      // 1. Claim the report. Safe to retry: the update only matches a `queued`
      //    row, and the read afterwards is what decides whether to continue.
      const opened = await runStep(step, "open the report", DATABASE_STEP, async () => {
        await requireActorMembership();
        return withTenantDatabase(this.env, { orgId }, (client) =>
          openReport(client, orgId, reportId, year),
        );
      });

      if (!opened) {
        throw new NonRetryableError(
          `There is no report ${reportId} in this company, so there is nothing to build. Start a new one with start_sales_report.`,
        );
      }
      if (opened.year !== year) {
        throw new NonRetryableError(
          `Report ${reportId} was started for ${opened.year}, not ${year}. Start a new report for ${year}.`,
        );
      }
      if (isFinishedReportStatus(opened.status)) {
        // A restarted instance must not rewrite a report that is already out.
        return { reportId, status: opened.status, pages: 0, orders: 0 };
      }

      // 2. Count the year. Read-only, so a retry can only return the same count.
      const counted = await runStep(step, "count the year's orders", DATABASE_STEP, async () => {
        await requireActorMembership();
        return withTenantDatabase(this.env, { orgId }, async (client) => {
          const result = await countReportOrders(client, orgId, year);
          await updateReportProgress(client, orgId, reportId, {
            currentStep: `counted ${result.orders} orders; 0 of ${result.pages} pages read`,
            orderCount: result.orders,
            pageCount: result.pages,
            pagesDone: 0,
          });
          return result;
        });
      });
      pages = counted.pages;
      orders = 0;

      if (counted.orders > LARGE_REPORT_ORDER_THRESHOLD) {
        await runStep(step, "request confirmation for the large report", DATABASE_STEP, async () => {
          await requireActorMembership();
          return withTenantDatabase(this.env, { orgId }, (client) =>
            updateReportProgress(client, orgId, reportId, {
              currentStep: `waiting for confirmation (${counted.orders} orders across ${counted.pages} pages)`,
            }),
          );
        });

        let answer: { orgId: string; userId: string; confirmed: boolean };
        try {
          const received = await step.waitForEvent<{
            orgId: string;
            userId: string;
            confirmed: boolean;
          }>("wait for large report confirmation", {
            type: REPORT_CONFIRMATION_EVENT,
            timeout: REPORT_CONFIRMATION_TIMEOUT,
          });
          answer = received.payload;
        } catch {
          const starterRole = await runStep(step, "check report starter after confirmation timeout", DATABASE_STEP, () =>
            readMemberRole(this.env, orgId, params.userId),
          );
          const reason = starterRole === null
            ? "The large report was cancelled because the user who started it is no longer a member of this company."
            : "The large report was cancelled because confirmation was not received within seven days.";
          await runStep(step, "record missing confirmation", DATABASE_STEP, () =>
            withTenantDatabase(this.env, { orgId }, (client) => cancelReport(client, orgId, reportId, reason)),
          );
          return { reportId, status: "cancelled", pages, orders };
        }

        const authorizedAnswer = answer.orgId === orgId && answer.userId === params.userId;
        const currentRole = authorizedAnswer
          ? await runStep(step, "recheck report starter membership", DATABASE_STEP, () =>
              readMemberRole(this.env, orgId, params.userId),
            )
          : null;
        if (!authorizedAnswer || currentRole === null) {
          const reason = !authorizedAnswer
            ? "The report task was cancelled because its confirmation came from a different company or user."
            : "The report task was cancelled because the user who started it is no longer a member of this company.";
          await runStep(step, "record refused report confirmation", DATABASE_STEP, () =>
            withTenantDatabase(this.env, { orgId }, (client) => cancelReport(client, orgId, reportId, reason)),
          );
          return { reportId, status: "cancelled", pages, orders };
        }
        if (!answer.confirmed) {
          const reason = "The report was cancelled because the user declined to build this large report.";
          await runStep(step, "record declined report confirmation", DATABASE_STEP, () =>
            withTenantDatabase(this.env, { orgId }, (client) => cancelReport(client, orgId, reportId, reason)),
          );
          return { reportId, status: "cancelled", pages, orders };
        }

        await runStep(step, "record report confirmation", DATABASE_STEP, async () => {
          await requireActorMembership();
          return withTenantDatabase(this.env, { orgId }, (client) =>
            updateReportProgress(client, orgId, reportId, {
              currentStep: `confirmation received; reading 0 of ${counted.pages} pages`,
            }),
          );
        });
      }

      // 3. Read the year one page at a time. Every page step owns its rows: it
      //    deletes the rows it wrote for that page number and rewrites them in
      //    the same transaction, so a retry replaces its own work. The cursor is
      //    the previous page's last order, so no order is split or counted twice.
      let afterOrderId: string | null = null;
      for (let page = 1; page <= counted.pages; page += 1) {
        const read = await runStep(step, `read orders page ${page}`, DATABASE_STEP, async () => {
          await requireActorMembership();
          return withTenantDatabase(this.env, { orgId }, (client) =>
            readReportPage(client, {
              orgId,
              reportId,
              year,
              page,
              totalPages: counted.pages,
              afterOrderId,
            }),
          );
        });
        orders += read.orders;
        if (read.lastOrderId === null) break;
        afterOrderId = read.lastOrderId;
        // A short page is the last page: orders were deleted while the run was
        // working, so there is nothing after this cursor.
        if (read.orders < REPORT_PAGE_SIZE) break;
      }

      // 4. Sum the pages into one summary and mark it ready for approval. The
      //    sums come from the rows the page steps committed, and the whole
      //    summary is written as one JSON value, so a retry overwrites rather
      //    than merges.
      const totalled = await runStep(step, "total the report", DATABASE_STEP, async () => {
        await requireActorMembership();
        return withTenantDatabase(this.env, { orgId }, (client) =>
          totalReport(client, orgId, reportId, year),
        );
      });

      if (totalled.status !== "awaiting_approval") {
        return { reportId, status: totalled.status, pages, orders };
      }

      // The instance enters Cloudflare's waiting state here. Its completed
      // steps remain saved and it releases its execution slot until an admin
      // sends the matching event or the seven-day timeout expires.
      let approval: { approverId: string };
      try {
        const received = await step.waitForEvent<{ approverId: string }>(
          "wait for company approval",
          { type: REPORT_APPROVAL_EVENT, timeout: REPORT_APPROVAL_TIMEOUT },
        );
        approval = received.payload;
      } catch {
        await runStep(step, "expire the unapproved report", DATABASE_STEP, () =>
          withTenantDatabase(this.env, { orgId }, (client) =>
            expireReport(client, orgId, reportId),
          ),
        );
        return { reportId, status: "expired", pages, orders };
      }

      // Authorization is checked at the consequential action, not when the
      // approval tool was called. A person may have been demoted or removed
      // during the wait, and the starter may have left the company meanwhile.
      const published = await runStep(step, "recheck authority and publish", DATABASE_STEP, async () => {
        const approverRole = await readMemberRole(this.env, orgId, approval.approverId);
        if (approverRole !== "admin") {
          const reason = "Publishing was refused because the approving user is no longer a company admin.";
          await withTenantDatabase(this.env, { orgId }, (client) =>
            refuseReport(client, orgId, reportId, reason),
          );
          return { status: "refused" as const, reason };
        }

        const starterRole = await readMemberRole(this.env, orgId, params.userId);
        if (starterRole === null) {
          const reason = "Publishing was refused because the user who started this report is no longer a member of the company.";
          await withTenantDatabase(this.env, { orgId }, (client) =>
            refuseReport(client, orgId, reportId, reason),
          );
          return { status: "refused" as const, reason };
        }

        await withTenantDatabase(this.env, { orgId }, (client) =>
          publishReport(client, orgId, reportId, approval.approverId),
        );
        return { status: "published" as const, reason: null };
      });

      return { reportId, status: published.status, pages, orders };
    } catch (error) {
      // A run that cannot finish must not leave a row saying `running` forever:
      // record why, then let the instance fail so it shows up in `cf workflows`.
      const message = "The report could not finish because an internal operation failed.";
      await runStep(step, "record the failure", DATABASE_STEP, () =>
          withTenantDatabase(this.env, { orgId }, (client) =>
            markReportFailed(client, orgId, reportId, message),
          ),
        )
        .catch(() => undefined);
      throw error;
    }
  }
}
