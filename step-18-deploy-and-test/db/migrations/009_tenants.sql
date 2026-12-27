-- The tenant registry: one row per company that uses this server, naming the
-- database that holds its business data.
--
-- This table lives in the shared database and is read by the tenant router
-- inside the caller's transaction, so row-level security returns only the
-- caller's own row. `database_key` is an allowlisted name, mapped by the router
-- to a binding declared in cloudflare.config.ts; it is never a connection string.
--
-- A company with no row uses the shared database. That is the default for every
-- new company; a company is promoted to the enterprise tier by writing a row
-- here first (as the owner, with app.tenant_id set for the company).
CREATE TABLE IF NOT EXISTS public.tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL DEFAULT 'shared'
    CHECK (tier IN ('shared', 'dedicated')),
  database_key text NOT NULL DEFAULT 'shared'
    CHECK (database_key ~ '^[a-z][a-z0-9_]{0,31}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Shared data stays in the shared database; a dedicated company must name a
  -- different one. The router checks the same rule before opening a connection.
  CONSTRAINT tenants_tier_matches_database CHECK (
    (tier = 'shared' AND database_key = 'shared')
    OR (tier = 'dedicated' AND database_key <> 'shared')
  )
);

-- Keep the same fail-closed policy as every business table: FORCE makes it
-- apply to the table owner too, so an operator must set the company explicitly.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenants;
CREATE POLICY tenant_isolation ON public.tenants
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role may read its own routing row, and nothing else. Only the
-- owner changes tiers, so the Worker cannot promote itself to another database.
GRANT SELECT ON public.tenants TO stockroom_connector;
