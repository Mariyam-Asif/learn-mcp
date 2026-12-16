-- Order imports: one row per CSV a person asked the server to import.
--
-- The row is written before any message is queued, in the caller's tenant
-- transaction. The queue consumer reads it to prove the import belongs to the
-- company in its envelope, and it is where progress and failures are reported
-- from step 12 onward.
--
-- The counts describe the file that was accepted, not progress. Progress is
-- recorded per source row (016) so a retried message can rewrite nothing and
-- the totals are always a query, never a counter two consumers could race on.
CREATE TABLE IF NOT EXISTS public.imports (
  org_id text NOT NULL,
  import_id uuid NOT NULL DEFAULT gen_random_uuid(),
  -- Better Auth user id of the person who started the import. The consumer
  -- re-checks this person's membership before it writes anything.
  created_by text NOT NULL,
  -- Optional label from the tool, for example a file name or a report period.
  source_name text,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'done', 'done_with_errors', 'refused')),
  row_count integer NOT NULL CHECK (row_count > 0),
  order_count integer NOT NULL CHECK (order_count > 0),
  message_count integer NOT NULL CHECK (message_count > 0),
  -- Why the whole import was refused (membership gone, messages could not be
  -- queued). Required exactly when the status is refused.
  refusal_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (org_id, import_id),
  CONSTRAINT imports_refusal_reason CHECK (
    status <> 'refused' OR refusal_reason IS NOT NULL
  )
);

-- A company's imports are listed newest first, one page at a time.
CREATE INDEX IF NOT EXISTS imports_org_created_idx
  ON public.imports (org_id, created_at DESC);

-- The same fail-closed policy as every business table: FORCE applies it to the
-- owner too, so an operator must set the company explicitly.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker creates an import and later moves its status. It never deletes an
-- import, so the connector gets no DELETE grant and an import stays as a record
-- of what was asked for.
REVOKE ALL ON public.imports FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON public.imports TO stockroom_connector;
