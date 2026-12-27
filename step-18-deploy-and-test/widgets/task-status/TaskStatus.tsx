import { useEffect, useState } from "react";
import { describeCallError } from "../shared/errors";
import { textOf, useToolApp } from "../shared/host";

type GroupTotal = { revenue: string; units: string; orders: number };
type ReportSummary = {
  year: number;
  pages: number;
  totals: GroupTotal;
  months: Array<GroupTotal & { month: string }>;
  products: Array<GroupTotal & { name: string }>;
  customers: Array<GroupTotal & { name: string }>;
};
type ReportStatus = {
  reportId: string;
  year: number;
  status: string;
  finished: boolean;
  currentStep: string;
  orderCount: number;
  pageCount: number;
  pagesDone: number;
  summary: ReportSummary | null;
  error: string | null;
  refusalReason: string | null;
  publishedAt: string | null;
};
type TaskHandle = { taskId: string; year: number };

function asTaskHandle(value: unknown): TaskHandle | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  return typeof item.taskId === "string" && typeof item.year === "number"
    ? { taskId: item.taskId, year: item.year }
    : null;
}

function asReportStatus(value: unknown): ReportStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.reportId !== "string" || typeof item.year !== "number" ||
    typeof item.status !== "string" || typeof item.finished !== "boolean" ||
    typeof item.currentStep !== "string" || typeof item.orderCount !== "number" ||
    typeof item.pageCount !== "number" || typeof item.pagesDone !== "number"
  ) return null;
  return {
    reportId: item.reportId,
    year: item.year,
    status: item.status,
    finished: item.finished,
    currentStep: item.currentStep,
    orderCount: item.orderCount,
    pageCount: item.pageCount,
    pagesDone: item.pagesDone,
    summary: item.summary as ReportSummary | null,
    error: typeof item.error === "string" ? item.error : null,
    refusalReason: typeof item.refusalReason === "string" ? item.refusalReason : null,
    publishedAt: typeof item.publishedAt === "string" ? item.publishedAt : null,
  };
}

function groupTable<T extends GroupTotal>(label: string, rows: T[], name: (row: T) => string) {
  if (rows.length === 0) return null;
  return (
    <section className="task-section">
      <h2 className="task-subtitle">{label}</h2>
      <div className="task-table-scroll">
        <table className="task-table">
          <thead><tr><th scope="col">Name</th><th scope="col">Revenue</th><th scope="col">Units</th><th scope="col">Orders</th></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={`${name(row)}-${index}`}>
            <th scope="row">{name(row)}</th><td>{row.revenue}</td><td>{row.units}</td><td>{row.orders.toLocaleString()}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}

export function TaskStatus() {
  const { app, isConnected, error, payload } = useToolApp("Stockroom report task");
  const handle = asTaskHandle(payload?.structuredContent);
  const [report, setReport] = useState<ReportStatus | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  useEffect(() => {
    if (!app || !isConnected || !handle) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const refresh = async () => {
      try {
        const result = await app.callServerTool({
          name: "get_report_status",
          arguments: { reportId: handle.taskId },
        });
        if (stopped) return;
        if (result.isError) {
          setPollError(textOf(result.content) || "Stockroom could not refresh this report task.");
        } else {
          const next = asReportStatus(result.structuredContent);
          if (!next) setPollError("Stockroom returned a report status this view could not read.");
          else {
            setReport(next);
            setPollError(null);
            if (next.finished) return;
          }
        }
      } catch (callError) {
        if (!stopped) setPollError(`Could not refresh the report: ${describeCallError(callError)}`);
      }
      if (!stopped) timer = setTimeout(refresh, 5_000);
    };

    void refresh();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [app, isConnected, handle?.taskId]);

  if (error) return <p className="sr-alert" role="alert">This report view could not connect: {describeCallError(error)}</p>;
  if (!isConnected || !payload) return <p className="sr-muted">{isConnected ? "Waiting for the report task…" : "Connecting…"}</p>;
  if (payload.isError) return <p className="sr-alert" role="alert">{payload.text || "Stockroom could not start this report."}</p>;
  if (!handle) return <p className="sr-alert" role="alert">The report task handle was missing. Ask Stockroom to start the report again.</p>;

  const current = report;
  const percent = current?.pageCount ? Math.min(100, Math.round((current.pagesDone / current.pageCount) * 100)) : 0;
  const finished = current?.finished === true;

  return (
    <section className="sr-widget">
      <header className="task-header">
        <div><h1 className="sr-title">Sales report · {handle.year}</h1><p className="sr-muted">Task {handle.taskId}</p></div>
        <span className={`task-state${finished ? " task-state-done" : ""}`} role="status">
          {current?.status ?? "working"}
        </span>
      </header>

      {current ? <>
        <p className="task-step" aria-live="polite">{current.currentStep}</p>
        {current.pageCount > 0 ? <div className="task-progress">
          <div className="task-progress-label"><span>{current.pagesDone} of {current.pageCount} pages read</span><span>{percent}%</span></div>
          <progress max={current.pageCount} value={current.pagesDone} aria-label="Report pages read" />
        </div> : <p className="sr-muted">{current.orderCount > 0 ? `${current.orderCount.toLocaleString()} orders found.` : "Counting orders…"}</p>}
        {pollError ? <p className="sr-alert" role="status">{pollError} The view will retry automatically.</p> : null}

        {finished && current.summary ? <>
          <section className="task-summary">
            <h2 className="task-subtitle">Finished report</h2>
            <p><strong>Revenue:</strong> {current.summary.totals.revenue}</p>
            <p><strong>Orders:</strong> {current.summary.totals.orders.toLocaleString()}</p>
            <p><strong>Units:</strong> {Number(current.summary.totals.units).toLocaleString()}</p>
            {current.publishedAt ? <p className="sr-muted">Published {current.publishedAt}</p> : null}
          </section>
          {groupTable("Monthly totals", current.summary.months, (row) => row.month)}
          {groupTable("Top products", current.summary.products, (row) => (row as typeof row & { name: string }).name)}
          {groupTable("Top customers", current.summary.customers, (row) => (row as typeof row & { name: string }).name)}
        </> : null}
        {finished && !current.summary ? <p className="task-outcome">{current.refusalReason ?? current.error ?? `The report finished with status: ${current.status}.`}</p> : null}
      </> : <>
        <p className="task-step" aria-live="polite">The task was created. Waiting for the first progress update…</p>
        {pollError ? <p className="sr-alert" role="status">{pollError} The view will retry automatically.</p> : null}
      </>}
    </section>
  );
}
