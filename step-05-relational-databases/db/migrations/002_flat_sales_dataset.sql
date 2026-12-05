-- This intentionally denormalized import is the source material for the next
-- step's 1NF, 2NF and 3NF migrations. Values are kept as text because the
-- spreadsheet has cells containing multiple products, quantities and prices.
-- Migration 001 was already applied to step-05-dev with an empty prototype of
-- this table. Replace that empty prototype, but stop rather than discard data
-- if anything has been inserted into it.
DO $$
BEGIN
  IF to_regclass('staging.flat_sales') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM staging.flat_sales LIMIT 1) THEN
      RAISE EXCEPTION 'Refusing to replace non-empty staging.flat_sales';
    END IF;
    DROP TABLE staging.flat_sales;
  END IF;
END
$$;

CREATE TABLE staging.flat_sales (
  source_row_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity text NOT NULL,
  unit_price text NOT NULL
);

WITH customers (customer_index, customer_name, customer_email, customer_city) AS (
  VALUES
    (0, 'Amina Khan', 'amina@cedar-grocery.example', 'Lahore'),
    (1, 'Bilal Traders', 'orders@bilaltraders.example', 'Karachi'),
    (2, 'Crescent Corner Shop', 'buying@crescentcorner.example', 'Islamabad'),
    (3, 'Dawn Market', 'purchasing@dawnmarket.example', 'Faisalabad'),
    (4, 'Evergreen Supplies', 'hello@evergreensupplies.example', 'Multan'),
    (5, 'Farah Foods', 'farah@farahfoods.example', 'Rawalpindi')
),
products (product_index, product_name, category_name, unit_price) AS (
  VALUES
    (0, 'Organic Apples', 'Produce', '2.80'),
    (1, 'Basmati Rice 5kg', 'Grocery', '12.50'),
    (2, 'Olive Oil 1L', 'Grocery', '15.75'),
    (3, 'Paper Cups 500ct', 'Food Service', '13.50'),
    (4, 'Shipping Carton', 'Packaging', '2.40'),
    (5, 'Coffee Beans 1kg', 'Beverages', '21.00'),
    (6, 'Label Roll', 'Office', '6.25'),
    (7, 'Storage Tote 20L', 'Storage', '18.50')
),
ordinary_sales AS (
  SELECT
    n,
    DATE '2025-01-03' + ((n / 3) * 18) AS order_date,
    c.customer_name,
    c.customer_email,
    c.customer_city,
    p.product_name,
    p.category_name,
    (1 + ((n * 7) % 18))::text AS quantity,
    p.unit_price
  FROM generate_series(0, 58) AS generated(n)
  JOIN customers c ON c.customer_index = ((n / 3) % 6)
  JOIN products p ON p.product_index = ((n * 5 + n / 3) % 8)
)
INSERT INTO staging.flat_sales (
  org_id, order_number, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price
)
SELECT
  'demo-stockroom',
  'SO-2025-' || lpad((n / 3 + 1)::text, 4, '0'),
  order_date,
  customer_name,
  customer_email,
  customer_city,
  CASE n
    WHEN 13 THEN 'Storage Tote 20L; Label Roll'
    WHEN 37 THEN 'Shipping Carton; Paper Cups 500ct'
    WHEN 58 THEN 'Coffee Beans 1kg; Basmati Rice 5kg'
    ELSE product_name
  END,
  CASE n
    WHEN 13 THEN 'Storage; Office'
    WHEN 37 THEN 'Packaging; Food Service'
    WHEN 58 THEN 'Beverages; Grocery'
    ELSE category_name
  END,
  CASE n
    WHEN 13 THEN '4; 2'
    WHEN 37 THEN '12; 3'
    WHEN 58 THEN '6; 2'
    ELSE quantity
  END,
  CASE n
    WHEN 13 THEN '18.50; 6.25'
    WHEN 37 THEN '2.40; 13.50'
    WHEN 58 THEN '21.00; 12.50'
    ELSE unit_price
  END
FROM ordinary_sales;

-- This one-off buyer makes the delete anomaly easy to observe: removing its
-- only order line also removes the only copy of the buyer's details.
INSERT INTO staging.flat_sales (
  org_id, order_number, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price
)
VALUES (
  'demo-stockroom', 'SO-2025-0020', DATE '2025-12-31',
  'Harborview Deli', 'owner@harborviewdeli.example', 'Peshawar',
  'Olive Oil 1L', 'Grocery', '5', '15.75'
);
