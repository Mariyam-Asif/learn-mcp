-- 1NF: split every semicolon-separated cell into one product per row. Each
-- output row is keyed by its source spreadsheet row and its item position.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales f
    WHERE f.org_id = 'demo-stockroom'
      AND (
        cardinality(string_to_array(f.product_name, ';')) <> cardinality(string_to_array(f.category_name, ';'))
        OR cardinality(string_to_array(f.product_name, ';')) <> cardinality(string_to_array(f.quantity, ';'))
        OR cardinality(string_to_array(f.product_name, ';')) <> cardinality(string_to_array(f.unit_price, ';'))
      )
  ) THEN
    RAISE EXCEPTION 'A multi-value sales row has mismatched product, category, quantity or price lists';
  END IF;
END
$$;

CREATE TABLE staging.sales_1nf (
  org_id text NOT NULL,
  source_row_id bigint NOT NULL,
  split_line_number integer NOT NULL CHECK (split_line_number > 0),
  order_number text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, source_row_id, split_line_number)
);

INSERT INTO staging.sales_1nf (
  org_id, source_row_id, split_line_number, order_number, order_date,
  customer_name, customer_email, customer_city, product_name, category_name,
  quantity, unit_price
)
SELECT
  f.org_id,
  f.source_row_id,
  item.line_number::integer,
  f.order_number,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(item.product_name),
  btrim(item.category_name),
  btrim(item.quantity)::integer,
  btrim(item.unit_price)::numeric(12, 2)
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category_name, ';'),
  string_to_array(f.quantity, ';'),
  string_to_array(f.unit_price, ';')
) WITH ORDINALITY AS item(product_name, category_name, quantity, unit_price, line_number)
WHERE f.org_id = 'demo-stockroom';
