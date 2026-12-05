import { withPostgresClient } from "../src/database";
import { readDatabaseUrl } from "./migrate";

function requestedOrgId(args: string[]): string {
  const flagIndex = args.findIndex((arg) => arg === "--org-id" || arg.startsWith("--org-id="));
  const value = flagIndex < 0
    ? undefined
    : args[flagIndex]?.startsWith("--org-id=")
      ? args[flagIndex].slice("--org-id=".length)
      : args[flagIndex + 1];
  if (!value || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Usage: npm run seed:demo -- --org-id YOUR_COMPANY_ID");
  }
  if (value === "demo-stockroom") {
    throw new Error("Choose your own company ID, not the demo company ID.");
  }
  return value;
}

const targetOrgId = requestedOrgId(process.argv.slice(2));
const connectionString = await readDatabaseUrl();

const copied = await withPostgresClient(connectionString, async (client) => {
  await client.query("BEGIN");
  try {
    const source = await client.query<{ customers: string; products: string; orders: string }>(
      `SELECT
         (SELECT count(*)::text FROM public.customers WHERE org_id = 'demo-stockroom') AS customers,
         (SELECT count(*)::text FROM public.products WHERE org_id = 'demo-stockroom') AS products,
         (SELECT count(*)::text FROM public.orders WHERE org_id = 'demo-stockroom') AS orders`,
    );
    if (source.rows[0]?.customers !== "7" || source.rows[0]?.products !== "8" || source.rows[0]?.orders !== "21") {
      throw new Error("The normalized demo company is incomplete. Apply all migrations first.");
    }

    const flatSales = await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_number, order_date, customer_name, customer_email, customer_city,
         product_name, category_name, quantity, unit_price
       )
       SELECT $1, order_number, order_date, customer_name, customer_email, customer_city,
              product_name, category_name, quantity, unit_price
       FROM staging.flat_sales source
       WHERE source.org_id = 'demo-stockroom'
         AND NOT EXISTS (SELECT 1 FROM staging.flat_sales target WHERE target.org_id = $1)`,
      [targetOrgId],
    );
    const customers = await client.query(
      `INSERT INTO public.customers (org_id, name, email, city)
       SELECT $1, name, email, city FROM public.customers WHERE org_id = 'demo-stockroom'
       ON CONFLICT (org_id, email) DO NOTHING`,
      [targetOrgId],
    );
    const categories = await client.query(
      `INSERT INTO public.categories (org_id, name)
       SELECT $1, name FROM public.categories WHERE org_id = 'demo-stockroom'
       ON CONFLICT (org_id, name) DO NOTHING`,
      [targetOrgId],
    );
    const products = await client.query(
      `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
       SELECT $1, target_category.category_id, source.name, source.current_unit_price
       FROM public.products source
       JOIN public.categories source_category
         ON source_category.org_id = source.org_id AND source_category.category_id = source.category_id
       JOIN public.categories target_category
         ON target_category.org_id = $1 AND target_category.name = source_category.name
       WHERE source.org_id = 'demo-stockroom'
       ON CONFLICT (org_id, name) DO NOTHING`,
      [targetOrgId],
    );
    const orders = await client.query(
      `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
       SELECT $1, target_customer.customer_id, source.order_number, source.ordered_at, source.status
       FROM public.orders source
       JOIN public.customers source_customer
         ON source_customer.org_id = source.org_id AND source_customer.customer_id = source.customer_id
       JOIN public.customers target_customer
         ON target_customer.org_id = $1 AND target_customer.email = source_customer.email
       WHERE source.org_id = 'demo-stockroom'
       ON CONFLICT (org_id, order_number) DO NOTHING`,
      [targetOrgId],
    );
    const orderItems = await client.query(
      `INSERT INTO public.order_items (
         org_id, order_id, line_number, product_id, quantity, unit_price_at_sale
       )
       SELECT $1, target_order.order_id, source.line_number, target_product.product_id,
              source.quantity, source.unit_price_at_sale
       FROM public.order_items source
       JOIN public.orders source_order
         ON source_order.org_id = source.org_id AND source_order.order_id = source.order_id
       JOIN public.orders target_order
         ON target_order.org_id = $1 AND target_order.order_number = source_order.order_number
       JOIN public.products source_product
         ON source_product.org_id = source.org_id AND source_product.product_id = source.product_id
       JOIN public.products target_product
         ON target_product.org_id = $1 AND target_product.name = source_product.name
       WHERE source.org_id = 'demo-stockroom'
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [targetOrgId],
    );
    await client.query("COMMIT");
    return {
      flatSalesRows: flatSales.rowCount ?? 0,
      customers: customers.rowCount ?? 0,
      categories: categories.rowCount ?? 0,
      products: products.rowCount ?? 0,
      orders: orders.rowCount ?? 0,
      orderItems: orderItems.rowCount ?? 0,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
});

console.log(`Demo sales copied into company ${targetOrgId}: ${JSON.stringify(copied)}`);
