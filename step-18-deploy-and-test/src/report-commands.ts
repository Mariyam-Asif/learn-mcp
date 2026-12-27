import type { Client } from "pg";
import { z } from "zod";

/**
 * Reading and writing a sales report in Neon.
 *
 * Every function here takes the verified company as `orgId` and the report it
 * works on, so row-level security and the explicit `org_id = $1` filter agree.
 * The Workflow calls these through `withTenantDatabase`; the tools call the
 * same helpers, so a report the Workflow writes and a report a person reads are
 * read and written by one piece of SQL each.
 */

/** The statuses a report row may have, in the order a run goes through them. */
export const REPORT_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Statuses where the run is over and nothing more will change the report. */
export const FINISHED_REPORT_STATUSES: readonly ReportStatus[] = [
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
];

export function isFinishedReportStatus(status: ReportStatus): boolean {
  return FINISHED_REPORT_STATUSES.includes(status);
}

/** Persist the Workflow's current step so stateless tasks/get calls can report progress. */
export async function updateReportProgress(
  client: Client,
  orgId: string,
  reportId: string,
  progress: { currentStep: string; orderCount?: number; pageCount?: number; pagesDone?: number },
): Promise<void> {
  await client.query(
    `UPDATE public.reports
        SET current_step = $3,
            order_count = coalesce($4::integer, order_count),
            page_count = coalesce($5::integer, page_count),
            pages_done = coalesce($6::integer, pages_done),
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [orgId, reportId, progress.currentStep.slice(0, 200), progress.orderCount ?? null,
      progress.pageCount ?? null, progress.pagesDone ?? null],
  );
}

/** Record an intentional task cancellation, distinct from a failed Workflow. */
export async function cancelReport(
  client: Client,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE public.reports
        SET status = 'cancelled', current_step = 'cancelled', error = $3,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2
        AND status IN ('queued', 'running', 'awaiting_approval')`,
    [orgId, reportId, reason.slice(0, 500)],
  );
}

/**
 * How many orders one page of the report covers.
 *
 * Small enough that one page's grouped rows stay far below a Workflow step's
 * 1 MiB result limit, and that one page's SQL run comfortably inside a step's
 * two-minute timeout. A year of 12,000 orders is 24 pages, well inside the
 * Free plan's 1,024 steps.
 */
export const REPORT_PAGE_SIZE = 500;

/** How many products and customers the finished summary names. */
export const REPORT_TOP_LIMIT = 10;

/**
 * The Workflow's parameters: the step 7 tenant envelope plus the year.
 *
 * The envelope is written by the tool from the verified token and carried into
 * the run, because a run outlives the request that started it. Every step
 * re-derives its own transaction from `orgId` and trusts nothing else.
 */
export const salesReportParamsSchema = z.object({
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
  year: z.number().int().min(2000).max(2100),
});
export type SalesReportParams = z.infer<typeof salesReportParamsSchema>;

/** One month, product or customer as it appears in the finished report. */
export type ReportGroupTotal = {
  revenue: string;
  units: string;
  orders: number;
};

export type ReportSummary = {
  year: number;
  /** Pages the report was summed from; also the number of page steps that ran. */
  pages: number;
  /** Revenue, units and orders for the whole year. */
  totals: ReportGroupTotal;
  months: Array<ReportGroupTotal & { month: string }>;
  products: Array<ReportGroupTotal & { name: string }>;
  customers: Array<ReportGroupTotal & { name: string }>;
};

/** A report row as the status tool needs it. */
export type ReportRecord = {
  reportId: string;
  requestedBy: string;
  year: number;
  status: ReportStatus;
  currentStep: string;
  orderCount: number;
  pageCount: number;
  pagesDone: number;
  summary: ReportSummary | null;
  approvedBy: string | null;
  publishedAt: string | null;
  refusalReason: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * The page of orders a step reads: the keyset window the next page continues
 * from.
 *
 * Pages are ordered by (ordered_at, order_id) and the cursor is the last order
 * of the previous page, so a page boundary can never split an order and never
 * depends on how many rows arrived before it. A page that returns fewer rows
 * than it asked for is the last one.
 */
const pageOrdersCte = `
  WITH page_orders AS (
    SELECT orders.order_id, orders.ordered_at, orders.customer_id
      FROM public.orders
     WHERE orders.org_id = $1
       AND orders.ordered_at >= make_date($2::integer, 1, 1)
       AND orders.ordered_at < make_date($2::integer + 1, 1, 1)
       AND (
         $3::bigint IS NULL
         OR (orders.ordered_at, orders.order_id) > (
              SELECT cursor.ordered_at, cursor.order_id
                FROM public.orders AS cursor
               WHERE cursor.org_id = $1 AND cursor.order_id = $3::bigint
            )
       )
     ORDER BY orders.ordered_at, orders.order_id
     LIMIT $4
  )`;

/**
 * Start a report row, before its Workflow instance is created.
 *
 * The tool does this so the ID it returns already exists: a status call made a
 * second later finds the row instead of "not found", and a run that fails to
 * start leaves a row that says why.
 */
export async function createReport(
  client: Client,
  orgId: string,
  input: { reportId: string; requestedBy: string; year: number },
): Promise<{ reportId: string; status: ReportStatus; year: number }> {
  const { rows } = await client.query<{
    report_id: string;
    status: ReportStatus;
    report_year: number;
  }>(
    `INSERT INTO public.reports (org_id, report_id, requested_by, report_year)
     VALUES ($1, $2, $3, $4)
     RETURNING report_id::text AS report_id, status, report_year`,
    [orgId, input.reportId, input.requestedBy, input.year],
  );

  const row = rows[0];
  if (!row) throw new Error("The report row was not written.");
  return { reportId: row.report_id, status: row.status, year: row.report_year };
}

/**
 * Move the report to `running` and read what the run is allowed to do.
 *
 * The update only matches a `queued` row, so a replayed or restarted run cannot
 * reset a report that has moved on. The read afterwards is what the Workflow
 * checks: a missing row, a different year, or a status that is already finished
 * all stop the run before it reads a single order.
 */
export async function openReport(
  client: Client,
  orgId: string,
  reportId: string,
  year: number,
): Promise<{ status: ReportStatus; year: number } | null> {
  await client.query(
    `UPDATE public.reports
        SET status = 'running',
            current_step = 'counting the year''s orders',
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'queued'`,
    [orgId, reportId],
  );

  const { rows } = await client.query<{ status: ReportStatus; report_year: number }>(
    `SELECT status, report_year
       FROM public.reports
      WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId],
  );
  const row = rows[0];
  if (!row) return null;
  return { status: row.status, year: row.report_year };
}

/** How many orders the year holds, and how many pages that makes. */
export async function countReportOrders(
  client: Client,
  orgId: string,
  year: number,
): Promise<{ orders: number; pages: number }> {
  const { rows } = await client.query<{ orders: number }>(
    `SELECT count(*)::integer AS orders
       FROM public.orders
      WHERE org_id = $1
        AND ordered_at >= make_date($2::integer, 1, 1)
        AND ordered_at < make_date($2::integer + 1, 1, 1)`,
    [orgId, year],
  );
  const orders = rows[0]?.orders ?? 0;
  return { orders, pages: Math.ceil(orders / REPORT_PAGE_SIZE) };
}

export type ReadReportPageInput = {
  orgId: string;
  reportId: string;
  year: number;
  page: number;
  totalPages: number;
  /** The last order of the previous page, or null for the first page. */
  afterOrderId: string | null;
  /** How many orders this page may hold; the Workflow passes REPORT_PAGE_SIZE. */
  pageSize?: number;
};

export type ReportPageResult = {
  page: number;
  /** Orders on this page; fewer than REPORT_PAGE_SIZE means this is the last page. */
  orders: number;
  /** Grouped rows written for this page. */
  parts: number;
  /** The order the next page continues after; null when the page is empty. */
  lastOrderId: string | null;
};

/**
 * Read one page of the year and write its month, product and customer totals.
 *
 * Safe to retry because the page is identified by `page` and the cursor, not by
 * "whatever comes next": the totals for that page are deleted and rewritten in
 * the same transaction, so a second run of this step replaces its own rows
 * instead of adding a second copy. The page's order count and the cursor come
 * from the same CTE as the totals, so they always describe the same rows.
 */
export async function readReportPage(
  client: Client,
  input: ReadReportPageInput,
): Promise<ReportPageResult> {
  const { orgId, reportId, year, page, totalPages, afterOrderId } = input;
  const pageSize = input.pageSize ?? REPORT_PAGE_SIZE;

  // An unknown cursor would silently return an empty page and truncate the
  // report. It can only come from a bug or a tampered row, so stop instead.
  if (afterOrderId !== null) {
    const cursor = await client.query<{ found: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM public.orders
          WHERE org_id = $1 AND order_id = $2::bigint
       ) AS found`,
      [orgId, afterOrderId],
    );
    if (!cursor.rows[0]?.found) {
      throw new Error(`The page cursor ${afterOrderId} is not an order of this company.`);
    }
  }

  const { rows: pageRows } = await client.query<{
    orders: number;
    last_order_id: string | null;
  }>(
    `${pageOrdersCte}
     SELECT (SELECT count(*) FROM page_orders)::integer AS orders,
            (SELECT page_orders.order_id::text
               FROM page_orders
              ORDER BY page_orders.ordered_at DESC, page_orders.order_id DESC
              LIMIT 1) AS last_order_id`,
    [orgId, year, afterOrderId, pageSize],
  );
  const orders = pageRows[0]?.orders ?? 0;
  const lastOrderId = pageRows[0]?.last_order_id ?? null;
  if (orders === 0 || lastOrderId === null) {
    return { page, orders: 0, parts: 0, lastOrderId: null };
  }

  // Replace this page's rows, so a retry of the same page replaces its own work
  // rather than adding to it. The statement is in this step's transaction, so a
  // failure after the delete leaves the old rows in place.
  await client.query(
    `DELETE FROM public.report_part_totals
      WHERE org_id = $1 AND report_id = $2 AND page_no = $3`,
    [orgId, reportId, page],
  );

  const written = await client.query(
    `${pageOrdersCte},
     page_lines AS (
       SELECT orders.order_id, orders.ordered_at,
              customers.name AS customer_name,
              products.name AS product_name,
              items.quantity::bigint AS quantity,
              items.unit_price_at_sale AS unit_price
         FROM page_orders AS orders
         JOIN public.order_items AS items
           ON items.org_id = $1 AND items.order_id = orders.order_id
         JOIN public.products AS products
           ON products.org_id = $1 AND products.product_id = items.product_id
         JOIN public.customers AS customers
           ON customers.org_id = $1 AND customers.customer_id = orders.customer_id
     ),
     page_parts AS (
       SELECT 'month'::text AS kind,
              to_char(date_trunc('month', ordered_at), 'YYYY-MM') AS label,
              sum(quantity * unit_price)::numeric(14, 2) AS revenue,
              sum(quantity)::bigint AS units,
              count(DISTINCT order_id)::integer AS orders
         FROM page_lines
        GROUP BY 1, 2
       UNION ALL
       SELECT 'product'::text,
              product_name,
              sum(quantity * unit_price)::numeric(14, 2),
              sum(quantity)::bigint,
              count(DISTINCT order_id)::integer
         FROM page_lines
        GROUP BY 1, 2
       UNION ALL
       SELECT 'customer'::text,
              customer_name,
              sum(quantity * unit_price)::numeric(14, 2),
              sum(quantity)::bigint,
              count(DISTINCT order_id)::integer
         FROM page_lines
        GROUP BY 1, 2
     )
     INSERT INTO public.report_part_totals
       (org_id, report_id, page_no, kind, label, revenue, units, orders)
     SELECT $1, $5::uuid, $6::integer,
            page_parts.kind, page_parts.label,
            page_parts.revenue, page_parts.units, page_parts.orders
       FROM page_parts`,
    [orgId, year, afterOrderId, pageSize, reportId, page],
  );

  // Progress a person can read in chat. The same page number writes the same
  // value, so a retry does not move the counter backwards.
  await client.query(
    `UPDATE public.reports
        SET pages_done = $3::integer,
            current_step = $4,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [orgId, reportId, page, `reading orders (page ${page} of ${totalPages})`],
  );

  return { page, orders, parts: written.rowCount ?? 0, lastOrderId };
}

/** The finished report, and the status the row ended up with. */
export type TotalReportResult = {
  summary: ReportSummary;
  status: ReportStatus;
};

/**
 * Sum the page totals into the report and mark it ready for approval.
 *
 * The sums are SQL over the rows the page steps wrote, grouped by label across
 * pages: an order sits in exactly one page, so summing page totals counts it
 * once. The summary is written as one JSON value, so a retry replaces the whole
 * summary rather than merging into it, and the update refuses to touch a report
 * that is already published or refused.
 */
export async function totalReport(
  client: Client,
  orgId: string,
  reportId: string,
  year: number,
): Promise<TotalReportResult> {
  const { rows } = await client.query<{
    revenue: string;
    units: string;
    orders: number;
    months: Array<ReportGroupTotal & { month: string }>;
    products: Array<ReportGroupTotal & { name: string }>;
    customers: Array<ReportGroupTotal & { name: string }>;
    pages: number;
  }>(
    // The CTEs stay numeric so they can be summed again; only the JSON and the
    // final row turn a numeric into text, where PostgreSQL keeps its two
    // decimal places ("25.00", not "25").
    `WITH month_groups AS (
       SELECT label,
              sum(revenue)::numeric(14, 2) AS revenue,
              sum(units)::bigint AS units,
              sum(orders)::integer AS orders
         FROM public.report_part_totals
        WHERE org_id = $1 AND report_id = $2 AND kind = 'month'
        GROUP BY label
     ),
     group_totals AS (
       SELECT kind, label,
              sum(revenue)::numeric(14, 2) AS revenue,
              sum(units)::bigint AS units,
              sum(orders)::integer AS orders
         FROM public.report_part_totals
        WHERE org_id = $1 AND report_id = $2 AND kind <> 'month'
        GROUP BY kind, label
     ),
     months AS (
       SELECT json_agg(
                json_build_object(
                  'month', label, 'revenue', revenue::text,
                  'units', units::text, 'orders', orders
                ) ORDER BY label
              ) AS months
         FROM month_groups
     ),
     top_parts AS (
       SELECT kind, label, revenue, units, orders
         FROM (
           SELECT kind, label, revenue, units, orders,
                  row_number() OVER (PARTITION BY kind ORDER BY revenue DESC, label) AS rank
             FROM group_totals
         ) AS ranked
        WHERE rank <= ${REPORT_TOP_LIMIT}
     ),
     products AS (
       SELECT json_agg(
                json_build_object(
                  'name', label, 'revenue', revenue::text,
                  'units', units::text, 'orders', orders
                ) ORDER BY revenue DESC, label
              ) AS products
         FROM top_parts
        WHERE kind = 'product'
     ),
     customers AS (
       SELECT json_agg(
                json_build_object(
                  'name', label, 'revenue', revenue::text,
                  'units', units::text, 'orders', orders
                ) ORDER BY revenue DESC, label
              ) AS customers
         FROM top_parts
        WHERE kind = 'customer'
     ),
     totals AS (
       SELECT coalesce(sum(revenue), 0)::numeric(14, 2) AS revenue,
              coalesce(sum(units), 0)::bigint AS units,
              coalesce(sum(orders), 0)::integer AS orders
         FROM month_groups
     ),
     page_stats AS (
       SELECT count(DISTINCT page_no)::integer AS pages
         FROM public.report_part_totals
        WHERE org_id = $1 AND report_id = $2
     )
     SELECT totals.revenue::text AS revenue,
            totals.units::text AS units,
            totals.orders,
            coalesce(months.months, '[]'::json) AS months,
            coalesce(products.products, '[]'::json) AS products,
            coalesce(customers.customers, '[]'::json) AS customers,
            page_stats.pages
       FROM totals, months, products, customers, page_stats`,
    [orgId, reportId],
  );

  const row = rows[0];
  if (!row) throw new Error("The report totals could not be read.");

  const summary: ReportSummary = {
    year,
    pages: row.pages,
    totals: { revenue: row.revenue, units: row.units, orders: row.orders },
    months: row.months,
    products: row.products,
    customers: row.customers,
  };

  const updated = await client.query<{ status: ReportStatus }>(
    `UPDATE public.reports
        SET summary = $3::jsonb,
            status = 'awaiting_approval',
            current_step = 'ready for approval',
            order_count = $4::integer,
            page_count = $5::integer,
            pages_done = $5::integer,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2
        AND status IN ('queued', 'running', 'awaiting_approval')
      RETURNING status`,
    [orgId, reportId, JSON.stringify(summary), row.orders, row.pages],
  );

  const status = updated.rows[0]?.status;
  if (status) return { summary, status };

  // The row moved on without this run (published or refused meanwhile). Report
  // the truth rather than pretending this step changed it.
  const current = await readReport(client, orgId, reportId);
  return { summary, status: current?.status ?? "failed" };
}

/** Read one report for the company in the transaction. */
export async function readReport(
  client: Client,
  orgId: string,
  reportId: string,
): Promise<ReportRecord | null> {
  const { rows } = await client.query<{
    report_id: string;
    requested_by: string;
    report_year: number;
    status: ReportStatus;
    current_step: string;
    order_count: number;
    page_count: number;
    pages_done: number;
    summary: ReportSummary | null;
    approved_by: string | null;
    published_at: string | null;
    refusal_reason: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT report_id::text AS report_id,
            requested_by,
            report_year,
            status,
            current_step,
            order_count,
            page_count,
            pages_done,
            summary,
            approved_by,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at,
            refusal_reason,
            error,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
       FROM public.reports
      WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId],
  );

  const row = rows[0];
  if (!row) return null;
  return {
    reportId: row.report_id,
    requestedBy: row.requested_by,
    year: row.report_year,
    status: row.status,
    currentStep: row.current_step,
    orderCount: row.order_count,
    pageCount: row.page_count,
    pagesDone: row.pages_done,
    summary: row.summary,
    approvedBy: row.approved_by,
    publishedAt: row.published_at,
    refusalReason: row.refusal_reason,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Record that the run could not finish.
 *
 * Called from the Workflow's failure handler, so a person sees a reason instead
 * of a report that says `running` forever. It never touches a report that is
 * already published or refused, and writing the same message twice is the same
 * row.
 */
export async function markReportFailed(
  client: Client,
  orgId: string,
  reportId: string,
  message: string,
): Promise<void> {
  await client.query(
    `UPDATE public.reports
        SET status = 'failed',
            current_step = 'failed',
            error = $3,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2
        AND status IN ('queued', 'running', 'awaiting_approval')`,
    [orgId, reportId, message.slice(0, 500)],
  );
}

/** Record an approval timeout as a finished report, without calling it a failure. */
export async function expireReport(
  client: Client,
  orgId: string,
  reportId: string,
): Promise<void> {
  await client.query(
    `UPDATE public.reports
        SET status = 'expired',
            current_step = 'approval expired',
            refusal_reason = 'No company admin approved this report within 7 days.',
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId],
  );
}

/** Refuse a report when the approval or its starter no longer has authority. */
export async function refuseReport(
  client: Client,
  orgId: string,
  reportId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE public.reports
        SET status = 'refused',
            current_step = 'approval refused',
            refusal_reason = $3,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId, reason.slice(0, 500)],
  );
}

/** Publish only a report still waiting for approval; safe to retry. */
export async function publishReport(
  client: Client,
  orgId: string,
  reportId: string,
  approverId: string,
): Promise<void> {
  await client.query(
    `UPDATE public.reports
        SET status = 'published',
            current_step = 'published',
            approved_by = $3,
            published_at = now(),
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId, approverId],
  );
}

