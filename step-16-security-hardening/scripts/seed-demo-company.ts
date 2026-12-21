import { forTenant, withPostgresClient } from "../src/database";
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

const targetOrgId = 
requestedOrgId(process.argv.slice(2));
const connectionString = await readDatabaseUrl();
const sourceOrgId = "demo-stockroom";

const copied = await withPostgresClient(connectionString, async (client) => {
  const source = await forTenant(client, { orgId: sourceOrgId }, async (tenant) => {
    const counts = await tenant.query<{ customers: string; products: string; orders: string }>(
      `SELECT (SELECT count(*)::text FROM public.customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::text FROM public.products WHERE org_id = $1) AS products,
              (SELECT count(*)::text FROM public.orders WHERE org_id = $1) AS orders`,
      [sourceOrgId],
    );
    if (counts.rows[0]?.customers !== "7" || counts.rows[0]?.products !== "8" || counts.rows[0]?.orders !== "21") {
      throw new Error("The normalized demo company is incomplete. Apply all migrations first.");
    }
    const flatSales = await tenant.query(
      `SELECT order_number, order_date::text, customer_name, customer_email,
              customer_city, category_name, product_name, quantity, unit_price::text
       FROM staging.flat_sales WHERE org_id = $1 ORDER BY source_row_id`,
      [sourceOrgId],
    );
    const customers = await tenant.query(
      "SELECT name, email, city FROM public.customers WHERE org_id = $1 ORDER BY customer_id",
      [sourceOrgId],
    );
    const categories = await tenant.query(
      "SELECT name FROM public.categories WHERE org_id = $1 ORDER BY category_id",
      [sourceOrgId],
    );
    const products = await tenant.query<{ name: string; category: string; price: string; description: string | null }>(
      `SELECT products.name, categories.name AS category,
              products.current_unit_price::text AS price,
              products.description
       FROM public.products JOIN public.categories USING (org_id, category_id)
       WHERE products.org_id = $1 ORDER BY products.product_id`,
      [sourceOrgId],
    );
    const orders = await tenant.query<{ order_number: string; email: string; date: string; status: string }>(
      `SELECT orders.order_number, customers.email,
              orders.ordered_at::text AS date, orders.status
       FROM public.orders JOIN public.customers USING (org_id, customer_id)
       WHERE orders.org_id = $1 ORDER BY orders.order_id`,
      [sourceOrgId],
    );
    const items = await tenant.query<{ order_number: string; line_number: number; product: string; quantity: number; price: string }>(
      `SELECT orders.order_number, order_items.line_number, products.name AS product,
              order_items.quantity, order_items.unit_price_at_sale::text AS price
       FROM public.order_items
       JOIN public.orders USING (org_id, order_id)
       JOIN public.products USING (org_id, product_id)
       WHERE orders.org_id = $1 ORDER BY orders.order_id, order_items.line_number`,
      [sourceOrgId],
    );
    return {
      flatSales: flatSales.rows,
      customers: customers.rows,
      categories: categories.rows,
      products: products.rows,
      orders: orders.rows,
      items: items.rows,
    };
  });

  return forTenant(client, { orgId: targetOrgId }, async (tenant) => {
    const flatSales = await tenant.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_number, order_date, customer_name, customer_email,
         customer_city, category_name, product_name, quantity, unit_price
       ) SELECT $1, item.order_number, item.order_date::date,
                item.customer_name, item.customer_email, item.customer_city,
                item.category_name, item.product_name, item.quantity, item.unit_price
         FROM jsonb_to_recordset($2::jsonb) AS item(
           order_number text, order_date text, customer_name text,
           customer_email text, customer_city text, category_name text, product_name text,
           quantity text, unit_price text)
         WHERE NOT EXISTS (SELECT 1 FROM staging.flat_sales target WHERE target.org_id = $1)
       ON CONFLICT DO NOTHING`,
      [targetOrgId, JSON.stringify(source.flatSales)],
    );
    await tenant.query(
      `INSERT INTO staging.sales_1nf (
         org_id, source_row_id, split_line_number, order_number, order_date,
         customer_name, customer_email, customer_city, product_name, category_name,
         quantity, unit_price
       )
       SELECT f.org_id, f.source_row_id, item.line_number::integer, f.order_number,
              f.order_date, f.customer_name, f.customer_email, f.customer_city,
              btrim(item.product_name), btrim(item.category_name),
              btrim(item.quantity)::integer, btrim(item.unit_price)::numeric(12,2)
       FROM staging.flat_sales f
       CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ';'), string_to_array(f.category_name, ';'),
         string_to_array(f.quantity, ';'), string_to_array(f.unit_price, ';')
       ) WITH ORDINALITY AS item(product_name, category_name, quantity, unit_price, line_number)
       WHERE f.org_id = $1 ON CONFLICT DO NOTHING`,
      [targetOrgId],
    );
    await tenant.query(
      `INSERT INTO staging.sales_2nf_orders (
         org_id, order_number, order_date, customer_name, customer_email, customer_city
       )
       SELECT DISTINCT ON (org_id, order_number)
         org_id, order_number, order_date, customer_name, customer_email, customer_city
       FROM staging.sales_1nf WHERE org_id = $1
       ORDER BY org_id, order_number, source_row_id, split_line_number
       ON CONFLICT DO NOTHING`,
      [targetOrgId],
    );
    await tenant.query(
      `INSERT INTO staging.sales_2nf_order_items (
         org_id, order_number, line_number, product_name, category_name, quantity, unit_price
       )
       SELECT org_id, order_number,
              row_number() OVER (PARTITION BY org_id, order_number
                                 ORDER BY source_row_id, split_line_number)::integer,
              product_name, category_name, quantity, unit_price
       FROM staging.sales_1nf WHERE org_id = $1
       ON CONFLICT DO NOTHING`,
      [targetOrgId],
    );
    for (const customer of source.customers) {
      await tenant.query(
        `INSERT INTO public.customers (org_id, name, email, city)
         VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, email) DO NOTHING`,
        [targetOrgId, customer.name, customer.email, customer.city],
      );
    }
    for (const category of source.categories) {
      await tenant.query(
        `INSERT INTO public.categories (org_id, name) VALUES ($1, $2)
         ON CONFLICT (org_id, name) DO NOTHING`,
        [targetOrgId, category.name],
      );
    }
    for (const product of source.products) {
      await tenant.query(
        `INSERT INTO public.products
           (org_id, category_id, name, current_unit_price, description)
         SELECT $1, category_id, $3, $4::numeric, $5 FROM public.categories
         WHERE org_id = $1 AND name = $2 ON CONFLICT (org_id, name) DO NOTHING`,
        [targetOrgId, product.category, product.name, product.price, product.description],
      );
    }
    for (const order of source.orders) {
      await tenant.query(
        `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
         SELECT $1, customer_id, $3, $4::date, $5 FROM public.customers
         WHERE org_id = $1 AND email = $2 ON CONFLICT (org_id, order_number) DO NOTHING`,
        [targetOrgId, order.email, order.order_number, order.date, order.status],
      );
    }
    for (const item of source.items) {
      await tenant.query(
        `INSERT INTO public.order_items (
           org_id, order_id, line_number, product_id, quantity, unit_price_at_sale
         )
         SELECT $1, orders.order_id, $3, products.product_id, $4, $5::numeric
         FROM public.orders JOIN public.products ON products.org_id = orders.org_id
         WHERE orders.org_id = $1 AND orders.order_number = $2 AND products.name = $6
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [targetOrgId, item.order_number, item.line_number, item.quantity, item.price, item.product],
      );
    }
    return { flatSalesRows: flatSales.rowCount ?? 0, customers: source.customers.length,
      categories: source.categories.length, products: source.products.length,
      orders: source.orders.length, orderItems: source.items.length };
  });
});

console.log(`Demo sales copied into company ${targetOrgId}: ${JSON.stringify(copied)}`);
