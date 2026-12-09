import type { Client } from "pg";

export const CREATABLE_ORDER_STATUSES = ["pending", "paid"] as const;
export type CreatableOrderStatus = (typeof CREATABLE_ORDER_STATUSES)[number];

export type NewOrderLine = { productName: string; quantity: number };

export type NewOrderInput = {
  customerEmail: string;
  orderedAt: string;
  status: CreatableOrderStatus;
  lines: NewOrderLine[];
};

export type CreatedOrderLine = {
  lineNumber: number;
  productName: string;
  quantity: number;
  unitPriceAtSale: string;
  lineTotal: string;
};

export type CreatedOrder = {
  orderNumber: string;
  orderedAt: string;
  status: CreatableOrderStatus;
  customerName: string;
  customerEmail: string;
  lines: CreatedOrderLine[];
  lineCount: number;
  total: string;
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
          "No matching customer was found in this company. Check the email and retry.",
        );
      }
      if (customerResult.rows.length > 1) {
        throw new OrderValidationError(
          `More than one customer uses ${input.customerEmail}. Ask the user which customer to use.`,
        );
      }
      const customer = customerResult.rows[0]!;

      // Insert the header first so the database assigns order_id, then name the
      // order from that id. A temporary unique number keeps the NOT NULL unique
      // column satisfied for the instant between the two statements.
      const headerResult = await transaction.query<{ order_id: string }>(
        `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING order_id::text AS order_id`,
        [orgId, customer.customer_id, `tmp-${crypto.randomUUID()}`, input.orderedAt, input.status],
      );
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
            "No matching product was found in this company. Check the product name and retry.",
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

      return {
        orderNumber,
        orderedAt: input.orderedAt,
        status: input.status,
        customerName: customer.name,
        customerEmail: customer.email,
        lines,
        lineCount: Number(totals.rows[0]?.line_count ?? 0),
        total: totals.rows[0]?.total ?? "0.00",
      };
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
