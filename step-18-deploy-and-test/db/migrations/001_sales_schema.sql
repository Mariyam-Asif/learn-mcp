CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  source_row_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  order_status text NOT NULL,
  customer_name text NOT NULL,
  customer_email text,
  customer_city text,
  category_name text NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0)
);

CREATE TABLE public.customers (
  org_id text NOT NULL,
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name text NOT NULL,
  email text,
  city text,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id text NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id text NOT NULL,
  product_id bigint GENERATED ALWAYS AS IDENTITY,
  category_id bigint NOT NULL,
  name text NOT NULL,
  current_unit_price numeric(12, 2) NOT NULL CHECK (current_unit_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id text NOT NULL,
  order_id bigint GENERATED ALWAYS AS IDENTITY,
  customer_id bigint NOT NULL,
  order_number text NOT NULL,
  ordered_at date NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id text NOT NULL,
  order_id bigint NOT NULL,
  line_number integer NOT NULL CHECK (line_number > 0),
  product_id bigint NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_at_sale numeric(12, 2) NOT NULL CHECK (unit_price_at_sale >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

CREATE INDEX orders_org_ordered_at_idx ON public.orders (org_id, ordered_at DESC);
CREATE INDEX order_items_org_product_idx ON public.order_items (org_id, product_id);
