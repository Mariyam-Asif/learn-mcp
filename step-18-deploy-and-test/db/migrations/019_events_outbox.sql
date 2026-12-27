-- The transactional outbox for business events and the crossing ledger that
-- keeps threshold alerts from repeating.
--
-- An event is written in the same Neon transaction as the order change that
-- caused it. If that transaction rolls back, neither the order nor the event
-- exists. A later publisher drains unpublished rows to the event queue, so a
-- slow subscriber never holds up a tool call and a failed queue send never
-- loses an event that was already committed.
--
-- `cursor_position` is a monotonic database position, not a client-supplied
-- number. Poll and `list_recent_events` hand it out as an opaque cursor and
-- accept it back to page through history. `published_at` is the outbox's
-- delivery status: NULL means the row still needs to be put on the queue.
-- Attempts and the last error are recorded for the recovery sweep.
--
-- `created_by` and `request_id` keep the step 7 tenant envelope with the event,
-- so the queue message carries who caused it and which request it belongs to.
CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id text NOT NULL,
  event_id uuid NOT NULL,
  event_name text NOT NULL CHECK (
    event_name IN ('order.created', 'sales.threshold_reached')
  ),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  cursor_position bigint GENERATED ALWAYS AS IDENTITY,
  created_by text NOT NULL,
  request_id text NOT NULL,
  published_at timestamptz,
  publish_attempts integer NOT NULL DEFAULT 0 CHECK (publish_attempts >= 0),
  last_publish_error text,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (cursor_position)
);

-- Replay and the fallback tool read one company's events in cursor order.
CREATE INDEX IF NOT EXISTS event_outbox_org_cursor_idx
  ON public.event_outbox (org_id, cursor_position);

-- The publisher only looks for rows that have not been queued yet.
CREATE INDEX IF NOT EXISTS event_outbox_unpublished_idx
  ON public.event_outbox (org_id, cursor_position)
  WHERE published_at IS NULL;

-- A threshold crossing is keyed by company, calendar month and the exact
-- configured threshold value. The first order to reach a threshold inserts
-- the key and an event; later orders in that month with the same threshold
-- conflict and do nothing. Changing the threshold creates a new key, while
-- returning to a threshold already announced for that month finds the old key.
CREATE TABLE IF NOT EXISTS public.sales_threshold_crossings (
  org_id text NOT NULL,
  month text NOT NULL CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  threshold numeric(14, 2) NOT NULL CHECK (threshold > 0),
  event_id uuid NOT NULL,
  crossed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month, threshold)
);

CREATE INDEX IF NOT EXISTS sales_threshold_crossings_org_crossed_idx
  ON public.sales_threshold_crossings (org_id, crossed_at DESC);

-- The same fail-closed policy as every other business table: a statement sees
-- only the company set for its transaction, and FORCE applies it to owners too.
ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.event_outbox;
CREATE POLICY tenant_isolation ON public.event_outbox
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.sales_threshold_crossings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_threshold_crossings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_threshold_crossings;
CREATE POLICY tenant_isolation ON public.sales_threshold_crossings
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector inserts events and lets the publisher mark them queued. It
-- never deletes outbox history. Threshold crossings are only inserted and read,
-- so a crossed alert cannot be rewritten.
REVOKE ALL ON public.event_outbox FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON public.event_outbox TO stockroom_connector;

REVOKE ALL ON public.sales_threshold_crossings FROM stockroom_connector;
GRANT SELECT, INSERT ON public.sales_threshold_crossings TO stockroom_connector;

-- The identity column draws from this sequence. Earlier migrations grant new
-- sequences to the connector through owner default privileges, but grant it
-- explicitly here too so a database set up in a different order still works.
GRANT USAGE, SELECT ON SEQUENCE public.event_outbox_cursor_position_seq
  TO stockroom_connector;

COMMENT ON TABLE public.event_outbox IS
  'Business events written in the transaction that caused them; published to the event queue later.';
COMMENT ON COLUMN public.event_outbox.cursor_position IS
  'Monotonic position handed out as an opaque replay cursor.';
COMMENT ON COLUMN public.event_outbox.published_at IS
  'NULL until the event queue accepted the message; attempts carry retry history.';
COMMENT ON TABLE public.sales_threshold_crossings IS
  'One row per company, month and threshold value already announced.';
