import { describeCallError } from "../shared/errors";
import { useToolApp } from "../shared/host";
import { UntrustedText } from "../shared/UntrustedText";

type SummaryRow = { label: string; value: string; detail: string | null };
type Summary = { groupBy: "month" | "product" | "customer"; rows: SummaryRow[] };

function readSummary(value: unknown): Summary | null {
  if (typeof value !== "object" || value === null) return null;
  const result = value as { groupBy?: unknown; rows?: unknown };
  if (!["month", "product", "customer"].includes(String(result.groupBy)) || !Array.isArray(result.rows)) return null;
  const rows: SummaryRow[] = [];
  for (const item of result.rows) {
    if (typeof item !== "object" || item === null) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.label !== "string" || typeof row.value !== "string" || !(typeof row.detail === "string" || row.detail === null)) return null;
    rows.push({ label: row.label, value: row.value, detail: row.detail });
  }
  return { groupBy: result.groupBy as Summary["groupBy"], rows };
}

function numeric(value: string): number | null {
  const parsed = Number(value.replaceAll(",", ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function SalesChart() {
  const { isConnected, error, payload } = useToolApp("Stockroom sales chart");
  if (error) return <p className="sr-alert" role="alert">This chart could not connect: {describeCallError(error)} Ask for the sales summary again.</p>;
  if (!isConnected || !payload) return <p className="sr-muted">{isConnected ? "Waiting for the sales summary…" : "Connecting…"}</p>;
  if (payload.isError) return <p className="sr-alert" role="alert">{payload.text || "Stockroom could not get the sales summary."}</p>;
  const summary = readSummary(payload.structuredContent);
  if (!summary) return <p className="sr-alert" role="alert">Stockroom returned a summary this chart could not read.</p>;
  if (summary.rows.length === 0) return <section className="sr-widget"><h1 className="sr-title">Sales by {summary.groupBy}</h1><p className="sr-muted">No sales totals matched this summary.</p></section>;

  // The server caps each summary at 50 rows; the chart draws only a small,
  // bounded SVG and retains every returned row in the accessible data table.
  const points = summary.rows.slice(0, 50).map((row) => ({ ...row, amount: numeric(row.value) }));
  const max = Math.max(1, ...points.map((point) => point.amount ?? 0));
  const chartWidth = 640;
  const chartHeight = 220;
  const left = 42;
  const right = 12;
  const top = 12;
  const bottom = 32;
  const plotWidth = chartWidth - left - right;
  const plotHeight = chartHeight - top - bottom;
  const step = points.length > 1 ? plotWidth / (points.length - 1) : 0;
  const path = points.map((point, index) => {
    const x = left + (points.length === 1 ? plotWidth / 2 : index * step);
    const y = top + plotHeight - ((point.amount ?? 0) / max) * plotHeight;
    return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");

  return (
    <section className="sr-widget">
      <h1 className="sr-title">Sales by {summary.groupBy}</h1>
      <p className="sr-muted">{points.length} result{points.length === 1 ? "" : "s"}; values are shown as returned by Stockroom.</p>
      {points.every((point) => point.amount !== null) ? (
        <figure className="sales-figure">
          <svg className="sales-svg" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-labelledby="sales-chart-title sales-chart-desc">
            <title id="sales-chart-title">Sales totals by {summary.groupBy}</title>
            <desc id="sales-chart-desc">A line chart of {points.length} sales totals. The accessible table below contains exact values.</desc>
            <line x1={left} y1={top + plotHeight} x2={chartWidth - right} y2={top + plotHeight} className="sales-axis" />
            <line x1={left} y1={top} x2={left} y2={top + plotHeight} className="sales-axis" />
            <path d={path} className="sales-line" />
            {points.map((point, index) => {
              const x = left + (points.length === 1 ? plotWidth / 2 : index * step);
              const y = top + plotHeight - ((point.amount ?? 0) / max) * plotHeight;
              return <circle key={`${point.label}-${index}`} cx={x} cy={y} r="3.5" className="sales-point"><title>{`${point.label}: ${point.value}`}</title></circle>;
            })}
            <text x={left - 6} y={top + 4} textAnchor="end" className="sales-axis-label">{max.toLocaleString()}</text>
            <text x={left - 6} y={top + plotHeight} textAnchor="end" className="sales-axis-label">0</text>
            <text x={left} y={chartHeight - 8} className="sales-axis-label">{points[0]?.label}</text>
            <text x={chartWidth - right} y={chartHeight - 8} textAnchor="end" className="sales-axis-label">{points.at(-1)?.label}</text>
          </svg>
          <figcaption className="sr-visually-hidden">Exact labels and totals are listed below.</figcaption>
        </figure>
      ) : <p className="sr-alert" role="status">The summary values are not numeric, so the chart is unavailable. Exact results are listed below.</p>}
      <div className="sales-table-scroll">
        <table className="sales-data">
          <caption className="sr-visually-hidden">Sales totals by {summary.groupBy}</caption>
          <thead><tr><th scope="col">{summary.groupBy}</th><th scope="col" className="sales-value">Total</th></tr></thead>
          <tbody>{points.map((row, index) => <tr key={`${row.label}-${index}`}><th scope="row"><UntrustedText value={row.label} />{row.detail ? <span className="sr-muted"> — <UntrustedText value={row.detail} /></span> : null}</th><td className="sales-value">{row.value}</td></tr>)}</tbody>
        </table>
      </div>
    </section>
  );
}
