-- Per-company settings: small, business-owned values that change how a company
-- reads its sales data (its currency, when its fiscal year starts, and the
-- threshold that marks a large sale). One row per company.
--
-- Like every business table, it carries org_id and forced RLS, so a Worker
-- query that forgets its filter still sees only the company set for the
-- transaction. The Worker reads and writes it through the tenant router.
CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD'
    CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 1
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Money is numeric, never floating point. Two decimal places match the
  -- sales values in the rest of the schema.
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The same fail-closed policy as the sales tables: FORCE applies it to the
-- owner too, so an operator must set the company explicitly.
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Tools read, create and update their own company's settings. They never
-- delete the row, so the connector has no DELETE grant. There is no INSERT
-- rule that lets a company write another company's org_id: WITH CHECK blocks
-- it, matching the explicit org_id parameter in every statement.
REVOKE ALL ON public.company_settings FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_connector;
