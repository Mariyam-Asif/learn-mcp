import { useState, type FormEvent } from "react";
import { describeCallError } from "../shared/errors";
import { textOf, useToolApp } from "../shared/host";

type Line = { productName: string; quantity: string };

export function OrderForm() {
  const { app, isConnected, error } = useToolApp("Stockroom order form");
  const [customerEmail, setCustomerEmail] = useState("");
  const [orderedAt, setOrderedAt] = useState(new Date().toISOString().slice(0, 10));
  const [status, setStatus] = useState<"pending" | "paid">("pending");
  const [lines, setLines] = useState<Line[]>([{ productName: "", quantity: "1" }]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  function updateLine(index: number, key: keyof Line, value: string) {
    setLines((current) => current.map((line, at) => at === index ? { ...line, [key]: value } : line));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app || busy) return;
    setBusy(true);
    setFailure(null);
    setMessage(null);
    try {
      // The iframe never calls the MCP endpoint directly. The host brokers this
      // request so it runs with the signed-in connector and server-side checks.
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerEmail: customerEmail.trim(),
          orderedAt,
          status,
          lines: lines.map((line) => ({ productName: line.productName.trim(), quantity: Number(line.quantity) })),
        },
      });
      if (result.isError) {
        setFailure(textOf(result.content) || "Stockroom could not create the order. Check the details and try again.");
        return;
      }
      const created = result.structuredContent as { orderNumber?: unknown; customerName?: unknown; total?: unknown } | undefined;
      if (typeof created?.orderNumber === "string") {
        setMessage(`Order ${created.orderNumber} created for ${typeof created.customerName === "string" ? created.customerName : customerEmail}. Total: ${typeof created.total === "string" ? created.total : "see result"}.`);
      } else {
        setMessage(textOf(result.content) || "Order created.");
      }
    } catch (callError) {
      // The host rejected the call itself, so keep its reason: it is usually
      // the server's validation message, just wrapped differently per client.
      console.error("create_order was rejected.", callError);
      setFailure(`Stockroom could not create the order: ${describeCallError(callError)} Your details are still here, so correct anything it names and press Create order again.`);
    } finally {
      setBusy(false);
    }
  }

  if (error) return <p className="sr-alert" role="alert">The order form could not connect: {describeCallError(error)} Reopen it and try again.</p>;
  if (!isConnected) return <p className="sr-muted">Connecting…</p>;

  return (
    <section className="sr-widget">
      <h1 className="sr-title">Enter an order</h1>
      <p className="sr-muted">Submit sends these details to Stockroom for validation and recording.</p>
      <form className="order-form" onSubmit={(event) => { void submit(event); }}>
        <label>Customer email
          <input type="email" required maxLength={320} autoComplete="email" value={customerEmail} onChange={(event) => setCustomerEmail(event.target.value)} />
        </label>
        <div className="order-form-row">
          <label>Order date
            <input type="date" required value={orderedAt} onChange={(event) => setOrderedAt(event.target.value)} />
          </label>
          <label>Status
            <select value={status} onChange={(event) => setStatus(event.target.value as "pending" | "paid")}>
              <option value="pending">Pending</option>
              <option value="paid">Paid</option>
            </select>
          </label>
        </div>
        <fieldset className="order-lines">
          <legend>Products</legend>
          {lines.map((line, index) => (
            <div className="order-line" key={index}>
              <label>Product name
                <input required maxLength={120} value={line.productName} onChange={(event) => updateLine(index, "productName", event.target.value)} />
              </label>
              <label>Quantity
                <input type="number" required min={1} max={100000} step={1} value={line.quantity} onChange={(event) => updateLine(index, "quantity", event.target.value)} />
              </label>
              {lines.length > 1 && <button className="sr-button line-remove" type="button" onClick={() => setLines((current) => current.filter((_, at) => at !== index))} aria-label={`Remove product line ${index + 1}`}>Remove</button>}
            </div>
          ))}
          {lines.length < 50 && <button className="sr-button" type="button" onClick={() => setLines((current) => [...current, { productName: "", quantity: "1" }])}>Add product</button>}
        </fieldset>
        {failure && <p className="sr-alert" role="alert">{failure}</p>}
        {message && <p className="order-success" role="status">{message}</p>}
        <button className="sr-button order-submit" type="submit" disabled={busy || !app}>{busy ? "Submitting…" : "Create order"}</button>
      </form>
    </section>
  );
}
