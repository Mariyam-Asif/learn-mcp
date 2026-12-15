import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { IMPORT_STATUSES, type ImportStatus } from "./import-commands";
import type { TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-router";

/**
 * The import report: how far one import got, and why rows were left behind.
 *
 * The report is read, never written, so it cannot change an import. It is scoped
 * by the company in the tenant transaction (row-level security) and by the
 * signed-in person (`created_by`), so a colleague sees their own imports rather
 * than everyone's. That also makes a guessed ID from another person or company
 * look exactly like one that does not exist.
 */

/** The most failed rows one response lists; the rest are counted, not shown. */
export const MAX_REPORTED_FAILURES = 10;

const importStatusInput = z.object({
  importId: z
    .uuid()
    .describe("The import ID that bulk_import_orders returned for the file you sent."),
});

const importFailure = z.object({
  line: z.number().int().describe("The line in the CSV file, counting the header as line 1."),
  externalRef: z.string(),
  productName: z.string(),
  reason: z.string(),
});

const importStatusOutput = z.object({
  importId: z.string(),
  status: z.enum(IMPORT_STATUSES),
  /** True once the import can no longer change: done, done with errors, or refused. */
  finished: z.boolean(),
  rowCount: z.number().int(),
  /** Orders actually created so far; an order that failed is not counted. */
  orderCount: z.number().int(),
  messageCount: z.number().int(),
  rowsDone: z.number().int(),
  rowsFailed: z.number().int(),
  /** Rows with no result yet; on a refused import these will never be attempted. */
  rowsPending: z.number().int(),
  refusalReason: z.string().nullable(),
  /** Up to MAX_REPORTED_FAILURES rows, in file order. */
  failures: z.array(importFailure),
  /** Failed rows this response does not list because there were too many. */
  failuresOmitted: z.number().int(),
});

export type ImportFailure = z.infer<typeof importFailure>;
export type ImportStatusReport = z.infer<typeof importStatusOutput>;

/** The finished statuses, where no later queue message can change the import. */
const FINISHED_STATUSES: readonly ImportStatus[] = ["done", "done_with_errors", "refused"];

/**
 * Read one import's progress for one person.
 *
 * Counts are a query over the import's rows, not a counter, so they agree with
 * the report the consumer wrote. Only the signed-in person's own imports are
 * visible: `created_by` is part of the WHERE clause, and row-level security
 * already limits the query to the company in the transaction.
 */
export async function readImportReport(
  client: Client,
  orgId: string,
  userId: string,
  importId: string,
): Promise<ImportStatusReport | null> {
  const { rows } = await client.query<{
    import_id: string;
    status: ImportStatus;
    row_count: number;
    message_count: number;
    refusal_reason: string | null;
    created_orders: string;
    done_rows: string;
    failed_rows: string;
  }>(
    `SELECT imports.import_id::text AS import_id,
            imports.status,
            imports.row_count,
            imports.message_count,
            imports.refusal_reason,
            count(DISTINCT rows.order_number) FILTER (WHERE rows.status = 'done')::text AS created_orders,
            count(rows.source_line) FILTER (WHERE rows.status = 'done')::text AS done_rows,
            count(rows.source_line) FILTER (WHERE rows.status = 'failed')::text AS failed_rows
       FROM public.imports AS imports
       LEFT JOIN public.import_rows AS rows
         ON rows.org_id = imports.org_id AND rows.import_id = imports.import_id
      WHERE imports.org_id = $1
        AND imports.import_id = $2
        AND imports.created_by = $3
      GROUP BY imports.import_id, imports.status, imports.row_count,
               imports.message_count, imports.refusal_reason`,
    [orgId, importId, userId],
  );
  const row = rows[0];
  if (!row) return null;

  const rowsDone = Number(row.done_rows);
  const rowsFailed = Number(row.failed_rows);
  const failures: ImportFailure[] = [];
  if (rowsFailed > 0) {
    const reported = await client.query<{
      source_line: number;
      external_ref: string;
      product_name: string;
      error: string;
    }>(
      `SELECT source_line, external_ref, product_name,
              coalesce(error, 'No reason was recorded.') AS error
         FROM public.import_rows
        WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
        ORDER BY source_line
        LIMIT $3`,
      [orgId, importId, MAX_REPORTED_FAILURES],
    );
    for (const failure of reported.rows) {
      failures.push({
        line: failure.source_line,
        externalRef: failure.external_ref,
        productName: failure.product_name,
        reason: failure.error,
      });
    }
  }

  return {
    importId: row.import_id,
    status: row.status,
    finished: FINISHED_STATUSES.includes(row.status),
    rowCount: row.row_count,
    orderCount: Number(row.created_orders),
    messageCount: row.message_count,
    rowsDone,
    rowsFailed,
    rowsPending: Math.max(row.row_count - rowsDone - rowsFailed, 0),
    refusalReason: row.refusal_reason,
    failures,
    failuresOmitted: Math.max(rowsFailed - MAX_REPORTED_FAILURES, 0),
  };
}

/** One short paragraph a text-only client can show, with at most ten failures. */
export function summarizeImport(report: ImportStatusReport): string {
  const counts =
    `${report.rowsDone} done, ${report.rowsFailed} failed, ` +
    `${report.rowsPending} not yet attempted`;

  let head: string;
  switch (report.status) {
    case "queued":
      head = `Import ${report.importId} is queued and has not started (${report.rowCount} row(s): ${counts}).`;
      break;
    case "running":
      head = `Import ${report.importId} is still running (${report.rowCount} row(s): ${counts}).`;
      break;
    case "done":
      head =
        `Import ${report.importId} is finished: all ${report.rowCount} row(s) were imported ` +
        `as ${report.orderCount} order(s).`;
      break;
    case "done_with_errors":
      head =
        `Import ${report.importId} finished with ${report.rowsFailed} failed row(s) out of ` +
        `${report.rowCount}; the other ${report.rowsDone} were imported as ${report.orderCount} order(s).`;
      break;
    case "refused":
      head =
        `Import ${report.importId} was stopped before it finished: ` +
        `${report.refusalReason ?? "no reason was recorded."} ` +
        `${report.rowsDone} of ${report.rowCount} row(s) were imported.`;
      break;
  }

  if (report.failures.length === 0) return head;

  const lines = report.failures.map(
    (failure) =>
      `- line ${failure.line} (${failure.externalRef}, "${failure.productName}"): ${failure.reason}`,
  );
  if (report.failuresOmitted > 0) {
    lines.push(`- and ${report.failuresOmitted} more failed row(s)`);
  }

  return (
    `${head}\nFailed rows:\n${lines.join("\n")}\n` +
    "Fix those rows and import only them as a new file. This server does not compare a new " +
    "import with an earlier one, so sending the whole file again would create the successful " +
    "orders a second time."
  );
}

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Register the read-only import report for the verified company and person. */
export function registerImportStatusTool(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Use this when someone asks how an import from bulk_import_orders is going, or why some rows did not arrive. " +
        "It returns rows done, rows failed with the line and reason, rows not yet attempted, and whether the import is finished; " +
        `at most ${MAX_REPORTED_FAILURES} failed rows are listed and the rest are counted. ` +
        "Only imports started by the signed-in person in the signed-in company are visible, so never send a company or user ID. " +
        "Refused and finished-with-errors imports are finished too. A new import does not skip orders an earlier one wrote, " +
        "so advise importing only the corrected rows.",
      inputSchema: importStatusInput,
      outputSchema: importStatusOutput,
      annotations: {
        title: "Check an order import",
        // It only reads.
        readOnlyHint: true,
        destructiveHint: false,
        // Asking twice returns the same report.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      const report = await withTenantDatabase(env, ctx, (client) =>
        readImportReport(client, ctx.orgId, ctx.userId, importId),
      );
      if (!report) {
        return toolError(
          `No import with ID "${importId}" was started by you in this company. ` +
            "Check the ID that bulk_import_orders returned; another person's import is not visible here.",
        );
      }
      return {
        content: [{ type: "text" as const, text: summarizeImport(report) }],
        structuredContent: report,
      };
    },
  );
}
