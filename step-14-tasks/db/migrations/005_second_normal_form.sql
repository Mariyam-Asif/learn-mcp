-- 2NF: remove facts that depend only on the order key from the composite
-- order-line key. Customer details intentionally remain on the order header
-- here; their transitive dependency is removed in the next migration.
CREATE TABLE staging.sales_2nf_orders (
  org_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_number)
);

CREATE TABLE staging.sales_2nf_order_items (
  org_id text NOT NULL,
  order_number text NOT NULL,
  line_number integer NOT NULL CHECK (line_number > 0),
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_number, line_number),
  FOREIGN KEY (org_id, order_number)
    REFERENCES staging.sales_2nf_orders (org_id, order_number)
);

INSERT INTO staging.sales_2nf_orders (
  org_id, order_number, order_date, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_number)
  org_id, order_number, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_number, source_row_id, split_line_number;

INSERT INTO staging.sales_2nf_order_items (
  org_id, order_number, line_number, product_name, category_name, quantity, unit_price
)
SELECT
  org_id,
  order_number,
  row_number() OVER (
    PARTITION BY org_id, order_number
    ORDER BY source_row_id, split_line_number
  )::integer,
  product_name,
  category_name,
  quantity,
  unit_price
FROM staging.sales_1nf;
