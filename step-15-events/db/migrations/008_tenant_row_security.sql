-- Business rows are isolated by the company set for the current transaction.
-- PUBLIC keeps the same fail-closed policy for the owner, connector and any
-- future role; FORCE makes it apply to table owners too.
DO $$
DECLARE
  target_table text;
  target_schema text;
BEGIN
  FOREACH target_table IN ARRAY ARRAY[
    'customers', 'categories', 'products', 'orders', 'order_items'
  ] LOOP
    target_schema := 'public';
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', target_schema, target_table);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', target_schema, target_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I.%I', target_schema, target_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I FOR ALL TO PUBLIC USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      target_schema, target_table
    );
  END LOOP;

  FOREACH target_table IN ARRAY ARRAY[
    'flat_sales', 'sales_1nf', 'sales_2nf_orders', 'sales_2nf_order_items'
  ] LOOP
    target_schema := 'staging';
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', target_schema, target_table);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', target_schema, target_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I.%I', target_schema, target_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I FOR ALL TO PUBLIC USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      target_schema, target_table
    );
  END LOOP;
END
$$;

-- Keep the connector limited to the base tables used by Worker tools. In
-- particular, new views and materialized views receive no implicit access.
REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_connector;
GRANT SELECT ON staging.flat_sales TO stockroom_connector;

-- RLS does not apply to TRUNCATE. The connector is explicitly denied it.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM stockroom_connector, PUBLIC;

-- Functions default to EXECUTE for PUBLIC in PostgreSQL. Remove that path for
-- existing and future application-schema functions and procedures.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC, stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_connector;
