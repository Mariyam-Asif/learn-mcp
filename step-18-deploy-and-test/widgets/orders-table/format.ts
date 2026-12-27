/**
 * Reading and formatting a `list_orders` page.
 *
 * Kept out of the component so the rules can be unit-tested in the Workers
 * runtime, where `Intl` exists but the DOM does not.
 */

export const ORDER_STATUSES = ["pending", "paid", "shipped", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** One row of `list_orders` structuredContent, as the server sends it. */
export type OrderRow = {
  orderNumber: string;
  orderedAt: string;
  status: OrderStatus;
  customerName: string;
  customerEmail?: string | null;
  total: string;
  lineCount: number;
};

export type OrderPage = {
  orders: OrderRow[];
  nextCursor: string | null;
};

const STATUS_SET = new Set<string>(ORDER_STATUSES);

const STATUS_LABELS: Record<OrderStatus, string> = {
  pending: "Pending",
  paid: "Paid",
  shipped: "Shipped",
  cancelled: "Cancelled",
};

export function statusLabel(status: OrderStatus): string {
  return STATUS_LABELS[status];
}

/**
 * The tool result crosses a trust boundary: it is JSON from the server, typed
 * here as `unknown` rather than trusted. A malformed page is refused whole, so
 * the user sees one clear message instead of a table with holes in it.
 */
export function asOrderPage(value: unknown): OrderPage | null {
  if (typeof value !== "object" || value === null) return null;
  const page = value as { orders?: unknown; nextCursor?: unknown };
  if (!Array.isArray(page.orders)) return null;

  const orders: OrderRow[] = [];
  for (const item of page.orders) {
    if (!isOrderRow(item)) return null;
    orders.push(item);
  }

  return {
    orders,
    nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null,
  };
}

function isOrderRow(value: unknown): value is OrderRow {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.orderNumber === "string" &&
    typeof row.orderedAt === "string" &&
    typeof row.customerName === "string" &&
    typeof row.status === "string" &&
    STATUS_SET.has(row.status) &&
    typeof row.total === "string" &&
    typeof row.lineCount === "number" &&
    Number.isInteger(row.lineCount)
  );
}

// Totals arrive as decimal strings ("1234.50"). Grouping and the decimal mark
// follow the reader's locale, and no currency symbol is added because the tool
// does not return a currency: inventing one would be a lie.
const amountFormat = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatTotal(total: string): string {
  if (total.trim() === "") return total;
  const amount = Number(total);
  return Number.isFinite(amount) ? amountFormat.format(amount) : total;
}

// `ordered_at` is a calendar date ("2026-12-03"). It is read as UTC midnight and
// formatted in UTC so that a reader west of Greenwich never sees the day before.
const dateFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatOrderDate(orderedAt: string): string {
  const match = ISO_DATE.exec(orderedAt);
  if (!match) return orderedAt;

  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return Number.isNaN(date.getTime()) ? orderedAt : dateFormat.format(date);
}
