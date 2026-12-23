-- Tenant-owned subscriptions and per-user inbox delivery. A database inbox
-- avoids webhook SSRF and supports clients without server-push Events support.
CREATE TABLE IF NOT EXISTS public.event_subscriptions (
  org_id text NOT NULL,
  user_id text NOT NULL,
  event_name text NOT NULL CHECK (event_name IN ('order.created', 'sales.threshold_reached')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, event_name)
);

CREATE TABLE IF NOT EXISTS public.event_deliveries (
  org_id text NOT NULL,
  event_id uuid NOT NULL,
  user_id text NOT NULL,
  delivered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id, user_id),
  FOREIGN KEY (org_id, event_id) REFERENCES public.event_outbox (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS event_subscriptions_fanout_idx
  ON public.event_subscriptions (org_id, event_name, user_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['event_subscriptions', 'event_deliveries'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I FOR ALL TO PUBLIC USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;

REVOKE ALL ON public.event_subscriptions, public.event_deliveries FROM stockroom_connector;
GRANT SELECT, INSERT, DELETE ON public.event_subscriptions TO stockroom_connector;
GRANT SELECT, INSERT ON public.event_deliveries TO stockroom_connector;
COMMENT ON TABLE public.event_subscriptions IS 'Each verified user subscribes to event types within their own company.';
COMMENT ON TABLE public.event_deliveries IS 'Idempotent per-user inbox rows created asynchronously by the event queue consumer.';
