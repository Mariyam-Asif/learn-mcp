import { useState } from "react";
import { describeCallError } from "../shared/errors";
import { textOf, useToolApp, type ToolPayload } from "../shared/host";
import { UntrustedText } from "../shared/UntrustedText";
import {
  asOrderPage,
  formatOrderDate,
  formatTotal,
  statusLabel,
  type OrderRow,
} from "./format";

/**
 * The `list_orders` result as a table.
 *
 * The rows are exactly what `structuredContent` held, and paging calls the same
 * tool again with the filters the model used, so the table never sees more than
 * the tool already returned for this company.
 */
export function OrdersTable() {
  const { app, isConnected, error, payload, toolInput } = useToolApp("Stockroom orders");

  // The tool result is untrusted JSON; `page` is null if it does not match.
  const page = payload && !payload.isError
    ? asOrderPage(payload.structuredContent)
    : null;

  // Pages loaded after the first one, tied to the result they extend. Keeping
  // the source in the state means a new tool result starts the list over
  // without an effect, so the table is never painted with the wrong rows.
  const [paged, setPaged] = useState<{
    source: ToolPayload | null;
    rows: OrderRow[];
    cursor: string | null;
  }>({ source: null, rows: [], cursor: null });
  const [failure, setFailure] = useState<{
    source: ToolPayload | null;
    message: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);

  if (error) {
    return (
      <p className="sr-alert" role="alert">
        This view could not connect to Stockroom: {describeCallError(error)} Ask for the orders again.
      </p>
    );
  }

  if (!isConnected) {
    return <p className="sr-muted">Connecting...</p>;
  }

  if (!payload) {
    return <p className="sr-muted">Waiting for the order list...</p>;
  }

  if (payload.isError) {
    return (
      <p className="sr-alert" role="alert">
        {payload.text || "Stockroom could not list the orders."}
      </p>
    );
  }

  if (!page) {
    return (
      <p className="sr-alert" role="alert">
        Stockroom sent an order list this view could not read. Ask for the orders again.
      </p>
    );
  }

  const extendsThisResult = paged.source === payload;
  const rows = extendsThisResult ? paged.rows : page.orders;
  const nextCursor = extendsThisResult ? paged.cursor : page.nextCursor;
  const loadError = failure?.source === payload ? failure.message : null;

  // Paging needs the filters the first page was asked with, or the next page
  // would answer a different question. A host that does not send tool input
  // gets no button rather than a misleading page.
  const canPage = nextCursor !== null && toolInput !== null;

  async function loadMore(): Promise<void> {
    if (!app || !nextCursor || !toolInput) return;

    setLoading(true);
    setFailure(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...toolInput, cursor: nextCursor },
      });

      if (result.isError) {
        setFailure({
          source: payload,
          message: textOf(result.content) || "Stockroom could not load the next page.",
        });
        return;
      }

      const next = asOrderPage(result.structuredContent);
      if (!next) {
        setFailure({
          source: payload,
          message: "Stockroom returned a page this view could not read.",
        });
        return;
      }

      setPaged({
        source: payload,
        rows: [...rows, ...next.orders],
        cursor: next.nextCursor,
      });
    } catch (callError) {
      console.error("list_orders paging was rejected.", callError);
      setFailure({
        source: payload,
        message: `Stockroom could not load the next page: ${describeCallError(callError)}`,
      });
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="sr-widget">
      <div className="orders-head">
        <h1 className="sr-title">Orders</h1>
        <p className="sr-muted" aria-live="polite">
          {rows.length === 0
            ? "No orders."
            : `${rows.length} ${rows.length === 1 ? "order" : "orders"}${
              canPage ? ", more available" : ""
            }.`}
        </p>
      </div>

      <div className="orders-scroll">
        <table className="orders-table">
          <caption className="sr-visually-hidden">Orders for this company</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col">Status</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody id="orders-rows">
            {rows.map((order) => (
              <tr key={order.orderNumber}>
                <th scope="row" className="order-number">{order.orderNumber}</th>
                <td>
                  <time dateTime={order.orderedAt}>{formatOrderDate(order.orderedAt)}</time>
                </td>
                <td className="customer"><UntrustedText value={order.customerName} /></td>
                <td>
                  <span className={`status status-${order.status}`}>
                    {statusLabel(order.status)}
                  </span>
                </td>
                <td className="num">{order.lineCount}</td>
                <td className="num">{formatTotal(order.total)}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td className="orders-empty" colSpan={6}>
                  No orders matched those filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {(canPage || loadError) && (
        <div className="orders-foot">
          {loadError && <p className="sr-alert" role="alert">{loadError}</p>}
          {canPage && (
            <button
              type="button"
              className="sr-button"
              onClick={() => { void loadMore(); }}
              disabled={loading}
              aria-controls="orders-rows"
            >
              {loading ? "Loading..." : "Load more"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
