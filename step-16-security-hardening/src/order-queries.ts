import type { Client } from "pg";

export const ORDER_STATUSES = ["pending", "paid", "shipped", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type OrderListItem = {
  orderNumber: string;
  orderedAt: string;
  status: OrderStatus;
  customerName: string;
  customerEmail: string | null;
  total: string;
  lineCount: number;
};

export type OrderListPage = {
  orders: OrderListItem[];
  nextCursor: string | null;
};

export type OrderListFilters = {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  status?: OrderStatus;
  limit: number;
  cursor?: string;
};

type OrderListRow = {
  order_id: string;
  order_number: string;
  ordered_at: string;
  status: OrderStatus;
  customer_name: string;
  customer_email: string | null;
  total: string;
  line_count: string;
};

type OrderCursor = { orderedAt: string; orderId: string };

/** A cursor the tool can reject clearly, so the model can retry without one. */
export class InvalidOrderCursorError extends Error {
  constructor() {
    super("The cursor is not valid. Start again without a cursor.");
    this.name = "InvalidOrderCursorError";
  }
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isOrderCursor(value: unknown): value is OrderCursor {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.orderedAt === "string" &&
    isIsoDate(candidate.orderedAt) &&
    typeof candidate.orderId === "string" &&
    /^\d+$/.test(candidate.orderId)
  );
}

function encodeOrderCursor(cursor: OrderCursor): string {
  // URL-safe base64 keeps the cursor safe to paste back into a tool call.
  return btoa(JSON.stringify(cursor))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function decodeOrderCursor(value: string): OrderCursor {
  let parsed: unknown;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    parsed = JSON.parse(atob(padded));
  } catch {
    throw new InvalidOrderCursorError();
  }
  if (!isOrderCursor(parsed)) throw new InvalidOrderCursorError();
  return parsed;
}

/**
 * Return one page of a company's orders, newest first.
 *
 * The cursor is the previous page's last `(ordered_at, order_id)` pair, so the
 * ordering is stable even when several orders share a date. Fetching one extra
 * row tells us whether another page exists without a second count query.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  filters: OrderListFilters,
): Promise<OrderListPage> {
  const cursor = filters.cursor ? decodeOrderCursor(filters.cursor) : null;

  const result = await client.query<OrderListRow>(
    `SELECT o.order_id::text AS order_id,
            o.order_number,
            to_char(o.ordered_at, 'YYYY-MM-DD') AS ordered_at,
            o.status,
            c.name AS customer_name,
            c.email AS customer_email,
            coalesce(sum(oi.quantity * oi.unit_price_at_sale), 0)::numeric(14, 2)::text AS total,
            count(oi.line_number)::text AS line_count
     FROM public.orders o
     JOIN public.customers c
       ON (c.org_id, c.customer_id) = (o.org_id, o.customer_id)
     LEFT JOIN public.order_items oi
       ON (oi.org_id, oi.order_id) = (o.org_id, o.order_id)
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.ordered_at >= $2)
       AND ($3::date IS NULL OR o.ordered_at <= $3)
       AND ($4::text IS NULL OR c.name ILIKE '%' || $4 || '%' OR c.email ILIKE '%' || $4 || '%')
       AND ($5::text IS NULL OR EXISTS (
         SELECT 1
         FROM public.order_items item
         JOIN public.products product
           ON (product.org_id, product.product_id) = (item.org_id, item.product_id)
         WHERE item.org_id = o.org_id
           AND item.order_id = o.order_id
           AND product.name ILIKE '%' || $5 || '%'
       ))
       AND ($6::text IS NULL OR o.status = $6)
       AND ($7::date IS NULL OR (o.ordered_at, o.order_id) < ($7::date, $8::bigint))
     GROUP BY o.org_id, o.order_id, o.order_number, o.ordered_at, o.status, c.name, c.email
     ORDER BY o.ordered_at DESC, o.order_id DESC
     LIMIT $9`,
    [
      orgId,
      filters.from ?? null,
      filters.to ?? null,
      filters.customer ?? null,
      filters.product ?? null,
      filters.status ?? null,
      cursor?.orderedAt ?? null,
      cursor?.orderId ?? null,
      filters.limit + 1,
    ],
  );

  const hasMore = result.rows.length > filters.limit;
  const rows = hasMore ? result.rows.slice(0, filters.limit) : result.rows;
  const last = rows[rows.length - 1];

  return {
    orders: rows.map((row) => ({
      orderNumber: row.order_number,
      orderedAt: row.ordered_at,
      status: row.status,
      customerName: row.customer_name,
      customerEmail: row.customer_email,
      total: row.total,
      lineCount: Number(row.line_count),
    })),
    nextCursor:
      hasMore && last
        ? encodeOrderCursor({ orderedAt: last.ordered_at, orderId: last.order_id })
        : null,
  };
}
