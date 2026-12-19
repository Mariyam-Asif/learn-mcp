-- Where each CSV line ended up: written, or failed with a reason.
--
-- A queue delivers at least once, so the same message may be handled twice and
-- two invocations may overlap. The primary key is (org_id, import_id,
-- source_line): the first attempt records the line and every later attempt
-- leaves it alone, so a retry can never create a second order or double-count a
-- failure. `source_line` is the line in the CSV file, not a position in the
-- batch, so it stays stable across re-packing and retries.
CREATE TABLE IF NOT EXISTS public.import_rows (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  source_line integer NOT NULL CHECK (source_line > 0),
  -- The order this line belongs to, copied from the file for the report.
  external_ref text NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL CHECK (status IN ('done', 'failed')),
  -- Why this line failed, required exactly when the status is failed.
  error text,
  -- What the line became, when it was written.
  order_number text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, source_line),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.imports (org_id, import_id),
  CONSTRAINT import_rows_error_present CHECK (
    status <> 'failed' OR error IS NOT NULL
  ),
  CONSTRAINT import_rows_order_present CHECK (
    status <> 'done' OR order_number IS NOT NULL
  )
);

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.import_rows;
CREATE POLICY tenant_isolation ON public.import_rows
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker records a line once and never edits or deletes it. The consumer
-- gets no UPDATE or DELETE grant: a status it already reported must not change
-- underneath the person reading the report.
REVOKE ALL ON public.import_rows FROM stockroom_connector;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_connector;

-- Order-level idempotency for imports.
--
-- Migration 014 gave draft submissions a unique `(org_id, draft_id)`. An
-- imported order needs the same protection for the same reason: a message can be
-- delivered twice, and the second attempt must find the order the first one
-- wrote instead of creating a duplicate. `source_ref` is the CSV's own
-- external_ref, so it is unique inside one import only.
ALTER TABLE public.orders ADD COLUMN import_id uuid;
ALTER TABLE public.orders ADD COLUMN source_ref text;

-- Both columns are set together for an imported order, and both stay NULL for
-- an order created by the form, a draft or the demo data.
ALTER TABLE public.orders ADD CONSTRAINT orders_import_pair
  CHECK ((import_id IS NULL) = (source_ref IS NULL));

-- PostgreSQL treats NULLs as distinct in a unique index, so every ordinary
-- order (import_id NULL) is exempt and any number of them may share the NULLs.
CREATE UNIQUE INDEX orders_org_import_ref_unique
  ON public.orders (org_id, import_id, source_ref);

COMMENT ON COLUMN public.orders.import_id IS
  'The import that created this order; makes a retried queue message safe.';
COMMENT ON COLUMN public.orders.source_ref IS
  'The CSV external_ref of this order, unique inside its import.';
