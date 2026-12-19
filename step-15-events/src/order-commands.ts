import type { Client } from "pg";
import type { TenantEnvelope } from "./tenant";
import { ORDER_CREATED_EVENT, SALES_THRESHOLD_REACHED_EVENT } from "./events";

export const CREATABLE_ORDER_STATUSES = ["pending", "paid"] as const;
export type CreatableOrderStatus = (typeof CREATABLE_ORDER_STATUSES)[number];

export type NewOrderLine = { productName: string; quantity: number };

export type NewOrderInput = {
  customerEmail: string;
  orderedAt: string;
  status: CreatableOrderStatus;
  lines: NewOrderLine[];
  /**
   * The Durable Object draft this order is being submitted from. The order
   * stores it under a unique `(org_id, draft_id)` index, so a retried submit
   * finds the order instead of creating a second one. Omitted by the order form.
   */
  draftId?: string;
  /**
   * The import this order belongs to, and the file's own reference for it.
   * They are stored together under a unique `(org_id, import_id, source_ref)`
   * index, so a queue message delivered twice finds the first order instead of
   * creating a duplicate. Set both or neither.
   */
  importId?: string;
  sourceRef?: string;
};

export type CreatedOrderLine = {
  lineNumber: number;
  productName: string;
  quantity: number;
  unitPriceAtSale: string;
  lineTotal: string;
};

export type CreatedOrder = {
  orderId: string;
  orderNumber: string;
  orderedAt: string;
  status: CreatableOrderStatus;
  customerName: string;
  customerEmail: string;
  lines: CreatedOrderLine[];
  lineCount: number;
  total: string;
  outboxEventIds: string[];
};

/** A problem the model can fix by changing its arguments and retrying. */
export class OrderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderValidationError";
  }
}

type PgError = { code?: string };

function isPgError(error: unknown): error is PgError {
  return typeof error === "object" && error !== null && "code" in error;
}

/**
 * Load an order that an earlier attempt already created, in the shape
 * createOrder returns.
 *
 * Used only on the retry path: a unique index refused a second insert, so this
 * reads back what the first attempt saved. A draft submission is keyed by its
 * draft id, an imported order by its import id and the CSV's own reference.
 */
async function readOrderBy(
  client: Client,
  orgId: string,
  key:
    | { kind: "draft"; draftId: string }
    | { kind: "import"; importId: string; sourceRef: string },
): Promise<CreatedOrder | null> {
  // One fixed statement for both keys, so the tenant condition is always in the
  // SQL the scope checker and a reader can see. A null key simply matches nothing.
  const draftId = key.kind === "draft" ? key.draftId : null;
  const importId = key.kind === "import" ? key.importId : null;
  const sourceRef = key.kind === "import" ? key.sourceRef : null;

  const header = await client.query<{
    order_id: string;
    order_number: string;
    ordered_at: string;
    status: CreatableOrderStatus;
    customer_name: string;
    customer_email: string;
    total: string;
    line_count: string;
  }>(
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
       AND (
         ($2::text IS NOT NULL AND o.draft_id = $2)
         OR ($3::uuid IS NOT NULL AND o.import_id = $3 AND o.source_ref = $4)
       )
     GROUP BY o.org_id, o.order_id, o.order_number, o.ordered_at, o.status, c.name, c.email`,
    [orgId, draftId, importId, sourceRef],
  );
  const order = header.rows[0];
  if (!order) return null;

  const lines = await client.query<{
    line_number: number;
    product_name: string;
    quantity: number;
    unit_price_at_sale: string;
    line_total: string;
  }>(
    `SELECT oi.line_number,
            p.name AS product_name,
            oi.quantity,
            oi.unit_price_at_sale::numeric(12, 2)::text AS unit_price_at_sale,
            (oi.quantity * oi.unit_price_at_sale)::numeric(14, 2)::text AS line_total
     FROM public.order_items oi
     JOIN public.products p
       ON (p.org_id, p.product_id) = (oi.org_id, oi.product_id)
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY oi.line_number`,
    [orgId, order.order_id],
  );

  return {
    orderId: order.order_id,
    orderNumber: order.order_number,
    orderedAt: order.ordered_at,
    status: order.status,
    customerName: order.customer_name,
    customerEmail: order.customer_email,
    lines: lines.rows.map((line) => ({
      lineNumber: line.line_number,
      productName: line.product_name,
      quantity: line.quantity,
      unitPriceAtSale: line.unit_price_at_sale,
      lineTotal: line.line_total,
    })),
    lineCount: Number(order.line_count),
    total: order.total,
    outboxEventIds: [],
  };
}

/**
 * Insert an order on the caller's transaction client. Tool callers must use
 * `forTenant` so the header and every line share one tenant-scoped transaction.
 *
 * The customer and every product are looked up with the company id, so an id
 * from another tenant can never be reached. Each line copies the product's
 * current price into `unit_price_at_sale`: a later catalog change must not
 * rewrite what the customer was charged (step 5's design).
 */
export async function createOrder(
  client: Client,
  orgId: string,
  input: NewOrderInput,
  envelope: TenantEnvelope = { orgId, userId: "test-or-system", requestId: crypto.randomUUID() },
): Promise<CreatedOrder> {
  try {
    return await (async (transaction) => {
      const customerResult = await transaction.query<{
        customer_id: string;
        name: string;
        email: string;
      }>(
        `SELECT customer_id::text AS customer_id, name, email
         FROM public.customers
         WHERE org_id = $1 AND lower(email) = lower($2)`,
        [orgId, input.customerEmail],
      );

      if (customerResult.rows.length === 0) {
        throw new OrderValidationError(
          `No matching customer uses ${input.customerEmail} in this company. Check the email.`,
        );
      }
      if (customerResult.rows.length > 1) {
        throw new OrderValidationError(
          `More than one customer uses ${input.customerEmail}. Ask a company admin to make the email unique.`,
        );
      }
      const customer = customerResult.rows[0]!;

      // Insert the header first so the database assigns order_id, then name the
      // order from that id. A temporary unique number keeps the NOT NULL unique
      // column satisfied for the instant between the two statements.
      //
      // The header carries whichever key makes a retry safe: a draft id under
      // `(org_id, draft_id)`, or an import id and CSV reference under
      // `(org_id, import_id, source_ref)`. DO NOTHING means the second attempt
      // creates no order; the branch below returns the one already saved.
      // The order form passes neither key, and NULLs never conflict.
      const importKey =
        input.importId !== undefined && input.sourceRef !== undefined
          ? { importId: input.importId, sourceRef: input.sourceRef }
          : null;
      if ((input.importId === undefined) !== (input.sourceRef === undefined)) {
        throw new Error("An imported order needs both its import id and its source ref.");
      }

      const headerResult = importKey
        ? await transaction.query<{ order_id: string }>(
            `INSERT INTO public.orders
               (org_id, customer_id, order_number, ordered_at, status, import_id, source_ref)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (org_id, import_id, source_ref) DO NOTHING
             RETURNING order_id::text AS order_id`,
            [
              orgId,
              customer.customer_id,
              `tmp-${crypto.randomUUID()}`,
              input.orderedAt,
              input.status,
              importKey.importId,
              importKey.sourceRef,
            ],
          )
        : await transaction.query<{ order_id: string }>(
            `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status, draft_id)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (org_id, draft_id) DO NOTHING
             RETURNING order_id::text AS order_id`,
            [
              orgId,
              customer.customer_id,
              `tmp-${crypto.randomUUID()}`,
              input.orderedAt,
              input.status,
              input.draftId ?? null,
            ],
          );

      if (headerResult.rows.length === 0) {
        // A conflict means an earlier attempt wrote this order. The same
        // transaction reads the row it committed, so this is the retry path.
        const existing = await readOrderBy(
          transaction,
          orgId,
          importKey
            ? { kind: "import", ...importKey }
            : { kind: "draft", draftId: input.draftId! },
        );
        if (!existing) {
          // For a draft this is the documented retry message. For an import it
          // means a concurrent attempt is not visible yet; throwing (rather
          // than recording a failure) lets the queue retry the whole message.
          if (importKey) {
            throw new Error(
              "An imported order was not readable after a conflict. Retry the import.",
            );
          }
          throw new OrderValidationError(
            "That draft was already submitted, but its order could not be read. Retry, or list orders to check.",
          );
        }
        return existing;
      }

      const orderId = headerResult.rows[0]!.order_id;
      const orderNumber = `SO-${input.orderedAt.slice(0, 4)}-${orderId.padStart(4, "0")}`;

      await transaction.query(
        `UPDATE public.orders
         SET order_number = $3
         WHERE org_id = $1 AND order_id = $2`,
        [orgId, orderId, orderNumber],
      );

      const lines: CreatedOrderLine[] = [];
      for (const [index, line] of input.lines.entries()) {
        const productResult = await transaction.query<{
          product_id: string;
          name: string;
          current_unit_price: string;
        }>(
          `SELECT product_id::text AS product_id, name,
                  current_unit_price::numeric(12, 2)::text AS current_unit_price
           FROM public.products
           WHERE org_id = $1 AND name = $2`,
          [orgId, line.productName],
        );
        const product = productResult.rows[0];
        if (!product) {
          throw new OrderValidationError(
            `No matching product was found in this company: "${line.productName}". Check the product name.`,
          );
        }

        const lineResult = await transaction.query<{ line_total: string }>(
          `INSERT INTO public.order_items
             (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING (quantity * unit_price_at_sale)::numeric(14, 2)::text AS line_total`,
          [orgId, orderId, index + 1, product.product_id, line.quantity, product.current_unit_price],
        );

        lines.push({
          lineNumber: index + 1,
          productName: product.name,
          quantity: line.quantity,
          unitPriceAtSale: product.current_unit_price,
          lineTotal: lineResult.rows[0]!.line_total,
        });
      }

      const totals = await transaction.query<{ total: string; line_count: string }>(
        `SELECT coalesce(sum(quantity * unit_price_at_sale), 0)::numeric(14, 2)::text AS total,
                count(*)::text AS line_count
         FROM public.order_items
         WHERE org_id = $1 AND order_id = $2`,
        [orgId, orderId],
      );

      const order = {
        orderId,
        orderNumber,
        orderedAt: input.orderedAt,
        status: input.status,
        customerName: customer.name,
        customerEmail: customer.email,
        lines,
        lineCount: Number(totals.rows[0]?.line_count ?? 0),
        total: totals.rows[0]?.total ?? "0.00",
      };
      const settings = await transaction.query<{ currency: string; sales_threshold: string }>(
        `SELECT currency, sales_threshold::numeric(14, 2)::text AS sales_threshold
         FROM public.company_settings WHERE org_id = $1`,
        [orgId],
      );
      const currency = settings.rows[0]?.currency ?? "USD";
      const threshold = settings.rows[0]?.sales_threshold ?? "0.00";
      const orderEventId = crypto.randomUUID();
      await transaction.query(
        `INSERT INTO public.event_outbox
           (org_id, event_id, event_name, payload, created_by, request_id)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [orgId, orderEventId, ORDER_CREATED_EVENT, JSON.stringify({
          orderId, orderNumber, orderedAt: input.orderedAt, total: order.total,
          currency, customerName: customer.name,
        }), envelope.userId, envelope.requestId],
      );

      const outboxEventIds = [orderEventId];
      const month = input.orderedAt.slice(0, 7);
      if (Number(threshold) > 0) {
        await transaction.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [orgId, month]);
        const monthly = await transaction.query<{ total: string; crossed: boolean }>(
          `SELECT coalesce(sum(oi.quantity * oi.unit_price_at_sale), 0)::numeric(14, 2)::text AS total,
                  coalesce(sum(oi.quantity * oi.unit_price_at_sale), 0) >= $4::numeric
                    AND coalesce(sum(oi.quantity * oi.unit_price_at_sale), 0) - $3::numeric < $4::numeric AS crossed
           FROM public.orders o JOIN public.order_items oi
             ON (oi.org_id, oi.order_id) = (o.org_id, o.order_id)
           WHERE o.org_id = $1 AND to_char(o.ordered_at, 'YYYY-MM') = $2`,
          [orgId, month, order.total, threshold],
        );
        const monthTotal = monthly.rows[0]?.total ?? "0.00";
        if (monthly.rows[0]?.crossed) {
          const crossingEventId = crypto.randomUUID();
          const crossing = await transaction.query(
            `INSERT INTO public.sales_threshold_crossings (org_id, month, threshold, event_id)
             VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, month, threshold) DO NOTHING
             RETURNING event_id`,
            [orgId, month, threshold, crossingEventId],
          );
          if (crossing.rowCount) {
            await transaction.query(
              `INSERT INTO public.event_outbox
                 (org_id, event_id, event_name, payload, created_by, request_id)
               VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
              [orgId, crossingEventId, SALES_THRESHOLD_REACHED_EVENT,
                JSON.stringify({ month, total: monthTotal, threshold, currency }),
                envelope.userId, envelope.requestId],
            );
            outboxEventIds.push(crossingEventId);
          }
        }
      }
      return { ...order, outboxEventIds };
    })(client);
  } catch (error) {
    if (error instanceof OrderValidationError) throw error;
    if (isPgError(error)) {
      if (error.code === "23505") {
        throw new OrderValidationError(
          "That order number is already in use. Retry the request.",
        );
      }
      if (error.code === "23503") {
        throw new OrderValidationError(
          "The customer or a product was removed while the order was being created. Retry the request.",
        );
      }
      if (error.code === "23514") {
        throw new OrderValidationError(
          "The order failed a database check. Check each quantity, price and status, then retry.",
        );
      }
    }
    throw error;
  }
}
