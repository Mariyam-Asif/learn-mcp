-- 3NF: store each customer, category and product fact once. Orders refer to
-- customers, order lines refer to products, and every relationship carries
-- org_id so a key from one company cannot point into another company's rows.
INSERT INTO public.customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id, customer_name, customer_email, customer_city
FROM staging.sales_2nf_orders
ORDER BY org_id, customer_email, order_number
ON CONFLICT (org_id, email) DO NOTHING;

INSERT INTO public.categories (org_id, name)
SELECT DISTINCT org_id, category_name
FROM staging.sales_2nf_order_items
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.products (org_id, category_id, name, current_unit_price)
SELECT
  grouped.org_id,
  category.category_id,
  grouped.product_name,
  grouped.current_unit_price
FROM (
  SELECT org_id, product_name, category_name, min(unit_price) AS current_unit_price
  FROM staging.sales_2nf_order_items
  GROUP BY org_id, product_name, category_name
) grouped
JOIN public.categories category
  ON category.org_id = grouped.org_id AND category.name = grouped.category_name
ON CONFLICT (org_id, name) DO NOTHING;

-- The simplified spreadsheet has no payment-status column, so the sample
-- import labels these historical demo orders as paid.
INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
SELECT
  source.org_id,
  customer.customer_id,
  source.order_number,
  source.order_date,
  'paid'
FROM staging.sales_2nf_orders source
JOIN public.customers customer
  ON customer.org_id = source.org_id AND customer.email = source.customer_email
ON CONFLICT (org_id, order_number) DO NOTHING;

INSERT INTO public.order_items (
  org_id, order_id, line_number, product_id, quantity, unit_price_at_sale
)
SELECT
  source.org_id,
  orders.order_id,
  source.line_number,
  products.product_id,
  source.quantity,
  source.unit_price
FROM staging.sales_2nf_order_items source
JOIN public.orders orders
  ON orders.org_id = source.org_id AND orders.order_number = source.order_number
JOIN public.products products
  ON products.org_id = source.org_id AND products.name = source.product_name
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
