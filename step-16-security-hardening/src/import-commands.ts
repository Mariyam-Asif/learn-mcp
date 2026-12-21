import type { Client } from "pg";

/**
 * Writing an import's header row.
 *
 * The tool records the import before it queues anything, so the consumer can
 * always prove that the import named in a message belongs to the company in the
 * message's envelope.
 */

export const IMPORT_STATUSES = [
  "queued",
  "running",
  "done",
  "done_with_errors",
  "refused",
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

/**
 * The roles allowed to start and run an order import.
 *
 * A member may create orders one at a time through the order form, so a member
 * may import them in bulk too. The list is explicit rather than "not a viewer"
 * so a future read-only role starts with no import right at all.
 */
export const ORDER_IMPORT_ROLES = ["admin", "member"] as const;

export function mayImportOrders(role: string): boolean {
  return (ORDER_IMPORT_ROLES as readonly string[]).includes(role);
}

export type NewImport = {
  importId: string;
  /** Better Auth user id of the person who started the import. */
  createdBy: string;
  sourceName: string | null;
  rowCount: number;
  orderCount: number;
  messageCount: number;
};

export type RecordedImport = {
  importId: string;
  status: ImportStatus;
  rowCount: number;
  orderCount: number;
  messageCount: number;
};

/**
 * Insert the import header on the caller's tenant transaction.
 *
 * Callers must reach this through `withTenantDatabase` (or `forTenant`), so the
 * explicit `org_id` and the transaction's tenant agree. The status starts as
 * `queued`: the messages exist, but no consumer has run yet.
 */
export async function recordImport(
  client: Client,
  orgId: string,
  input: NewImport,
): Promise<RecordedImport> {
  const { rows } = await client.query<{
    status: ImportStatus;
    row_count: number;
    order_count: number;
    message_count: number;
  }>(
    `INSERT INTO public.imports
       (org_id, import_id, created_by, source_name, row_count, order_count, message_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING status, row_count, order_count, message_count`,
    [
      orgId,
      input.importId,
      input.createdBy,
      input.sourceName,
      input.rowCount,
      input.orderCount,
      input.messageCount,
    ],
  );

  const row = rows[0];
  if (!row) {
    throw new Error("The import header was not written.");
  }

  return {
    importId: input.importId,
    status: row.status,
    rowCount: row.row_count,
    orderCount: row.order_count,
    messageCount: row.message_count,
  };
}

/**
 * Mark a whole import refused, with the reason a person can act on.
 *
 * A refused import is never written by the consumer: it reads the status first,
 * so a message that was queued before the failure is discarded rather than
 * turning into orders. Returns false when the row is not visible to this
 * company, which is itself a reason not to touch it.
 */
export async function refuseImport(
  client: Client,
  orgId: string,
  importId: string,
  reason: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE public.imports
        SET status = 'refused',
            refusal_reason = $3,
            updated_at = now(),
            finished_at = now()
      WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, reason.slice(0, 500)],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Serialise the messages of one import.
 *
 * An import's status is computed from the rows its transaction can see. If two
 * messages of the same import ran at once, each would miss the other's
 * uncommitted rows and the import could be left looking unfinished after both
 * commit. A transaction-scoped advisory lock makes the second message wait for
 * the first to commit; the lock is released automatically, including on
 * rollback. The key is the verified company and the import id, never anything
 * from a tool call.
 */
export async function lockImport(
  client: Client,
  orgId: string,
  importId: string,
): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`${orgId}:${importId}`],
  );
}

/** What the consumer needs to know about an import before it writes anything. */
export type ImportRecord = {
  importId: string;
  /** Better Auth user id of the person who started the import. */
  createdBy: string;
  status: ImportStatus;
  rowCount: number;
  orderCount: number;
  messageCount: number;
  refusalReason: string | null;
};

/**
 * Read one import for the company in the transaction.
 *
 * Row-level security means another company's import is simply not found, which
 * is exactly what the consumer needs: a message whose import it cannot see must
 * never write an order.
 */
export async function readImport(
  client: Client,
  orgId: string,
  importId: string,
): Promise<ImportRecord | null> {
  const { rows } = await client.query<{
    import_id: string;
    created_by: string;
    status: ImportStatus;
    row_count: number;
    order_count: number;
    message_count: number;
    refusal_reason: string | null;
  }>(
    `SELECT import_id::text AS import_id, created_by, status,
            row_count, order_count, message_count, refusal_reason
       FROM public.imports
      WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    importId: row.import_id,
    createdBy: row.created_by,
    status: row.status,
    rowCount: row.row_count,
    orderCount: row.order_count,
    messageCount: row.message_count,
    refusalReason: row.refusal_reason,
  };
}

/** Move a queued import to `running`; a later message leaves it alone. */
export async function markImportRunning(
  client: Client,
  orgId: string,
  importId: string,
): Promise<void> {
  await client.query(
    `UPDATE public.imports
        SET status = 'running', updated_at = now()
      WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
    [orgId, importId],
  );
}

/** One CSV line, with the order it belongs to, ready to be recorded. */
export type RecordedLine = {
  sourceLine: number;
  externalRef: string;
  productName: string;
  quantity: number;
};

/**
 * The source lines of this import that already have a result.
 *
 * The consumer asks this before writing an order. Because an order and all its
 * lines are written in one transaction, a line is present only when the whole
 * order was handled, so any hit means "skip this order".
 */
export async function recordedSourceLines(
  client: Client,
  orgId: string,
  importId: string,
  sourceLines: number[],
): Promise<Set<number>> {
  if (sourceLines.length === 0) return new Set();
  const { rows } = await client.query<{ source_line: number }>(
    `SELECT source_line
       FROM public.import_rows
      WHERE org_id = $1 AND import_id = $2 AND source_line = ANY($3::integer[])`,
    [orgId, importId, sourceLines],
  );
  return new Set(rows.map((row) => row.source_line));
}

/**
 * Record a line as written, once.
 *
 * `ON CONFLICT DO NOTHING` is the row-level idempotency: a message delivered
 * twice, or two invocations racing, can only ever produce one row per source
 * line. The row also proves the order was written, so a retry skips it.
 */
export async function recordLineDone(
  client: Client,
  orgId: string,
  importId: string,
  line: RecordedLine,
  orderNumber: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.import_rows
       (org_id, import_id, source_line, external_ref, product_name, quantity, status, order_number)
     VALUES ($1, $2, $3, $4, $5, $6, 'done', $7)
     ON CONFLICT (org_id, import_id, source_line) DO NOTHING`,
    [
      orgId,
      importId,
      line.sourceLine,
      line.externalRef,
      line.productName,
      line.quantity,
      orderNumber,
    ],
  );
}

/** Record a line that could not be written, with the reason a person can fix. */
export async function recordLineFailed(
  client: Client,
  orgId: string,
  importId: string,
  line: RecordedLine,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.import_rows
       (org_id, import_id, source_line, external_ref, product_name, quantity, status, error)
     VALUES ($1, $2, $3, $4, $5, $6, 'failed', $7)
     ON CONFLICT (org_id, import_id, source_line) DO NOTHING`,
    [
      orgId,
      importId,
      line.sourceLine,
      line.externalRef,
      line.productName,
      line.quantity,
      reason.slice(0, 1_000),
    ],
  );
}

/**
 * Recompute an import's status from its lines.
 *
 * The counts are a query, not a counter: two messages finishing at once can
 * both call this without losing a row, and the last writer to see every line
 * recorded is the one that finishes the import. An import with no failed line
 * is `done`; one with any failure is `done_with_errors`. A refused import never
 * reaches this because the consumer stops before writing.
 */
export async function refreshImportProgress(
  client: Client,
  orgId: string,
  importId: string,
): Promise<ImportStatus | null> {
  const { rows } = await client.query<{ status: ImportStatus }>(
    `WITH progress AS (
       SELECT count(*) FILTER (WHERE status = 'done') AS done_rows,
              count(*) FILTER (WHERE status = 'failed') AS failed_rows
         FROM public.import_rows
        WHERE org_id = $1 AND import_id = $2
     )
     UPDATE public.imports AS imports
        SET status = CASE
              WHEN progress.done_rows + progress.failed_rows < imports.row_count THEN 'running'
              WHEN progress.failed_rows = 0 THEN 'done'
              ELSE 'done_with_errors'
            END,
            finished_at = CASE
              WHEN progress.done_rows + progress.failed_rows >= imports.row_count
                THEN coalesce(imports.finished_at, now())
              ELSE imports.finished_at
            END,
            updated_at = now()
       FROM progress
      WHERE imports.org_id = $1
        AND imports.import_id = $2
        AND imports.status IN ('queued', 'running')
      RETURNING imports.status`,
    [orgId, importId],
  );
  return rows[0]?.status ?? null;
}
