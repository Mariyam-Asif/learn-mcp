-- The saved sales report a Workflow run builds, and the per-page totals it is
-- built from.
--
-- Why a table at all: a Workflow saves each step's result, but a step result is
-- capped at 1 MiB, and a year of order lines is bigger than that. So the report
-- lives in Neon while it is being built, every step only ever holds one page of
-- work, and the model reads the finished report through a tool instead of
-- through a Workflow's saved state.
--
-- `report_id` is also the ID of the Workflow instance that fills this row, so a
-- row and a run can be matched by eye and in a log line. The primary key is
-- (org_id, report_id) like every other business table: a report belongs to one
-- company, and row-level security below enforces that on every statement.

CREATE TABLE IF NOT EXISTS public.reports (
  org_id text NOT NULL,
  report_id uuid NOT NULL,
  -- The person who asked for the report. The whole company can read the report,
  -- because an admin may be the one who approves it, but the row always says
  -- whose request it was.
  requested_by text NOT NULL,
  report_year integer NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  -- queued: the row exists and the run has not started.
  -- running: pages are being read and totalled.
  -- awaiting_approval: the numbers are ready and a person must approve publishing.
  -- published, refused, expired, failed: the run is over, for one of those reasons.
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued', 'running', 'awaiting_approval', 'published',
      'refused', 'expired', 'failed'
    )
  ),
  -- What a status tool shows while the run is going: a step name, never a secret.
  current_step text NOT NULL DEFAULT 'queued',
  -- How many orders the year held when the run counted them, and how far through
  -- the pages the run has got. Small integers, safe to show in chat.
  order_count integer NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  page_count integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
  pages_done integer NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
  -- The finished report as JSON: totals, twelve months, top products and
  -- customers. Stored once, written by one step, and replaced as a whole so a
  -- retry cannot leave half a report behind.
  summary jsonb,
  -- Who approved publishing, and when. NULL until the approval step runs.
  approved_by text,
  published_at timestamptz,
  -- Why the run refused or expired, or what broke it. A person can act on it.
  refusal_reason text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

-- Listing a company's recent reports, newest first, without scanning the table.
CREATE INDEX IF NOT EXISTS reports_org_created_idx
  ON public.reports (org_id, created_at DESC);

-- One row per page and grouping.
--
-- A page is a fixed slice of the year's orders, and its totals are written as
-- rows so that no step result ever carries a page of numbers. `page_no` is part
-- of the key because the same product or customer appears on several pages: the
-- final total is a SUM across pages, which is exact because every order sits in
-- exactly one page.
CREATE TABLE IF NOT EXISTS public.report_part_totals (
  org_id text NOT NULL,
  report_id uuid NOT NULL,
  page_no integer NOT NULL CHECK (page_no > 0),
  -- month: one row per calendar month the page touches.
  -- product: one row per product sold on the page.
  -- customer: one row per customer who bought on the page.
  kind text NOT NULL CHECK (kind IN ('month', 'product', 'customer')),
  -- The month ('2025-04'), product name or customer name the row is about.
  label text NOT NULL CHECK (char_length(label) <= 200),
  revenue numeric(14, 2) NOT NULL,
  units bigint NOT NULL,
  -- Orders that include this group, counted once per page. Every order is in one
  -- page, so these counts add up across pages without double counting.
  orders integer NOT NULL,
  PRIMARY KEY (org_id, report_id, page_no, kind, label),
  -- Deleting a report's row deletes the totals it was built from.
  FOREIGN KEY (org_id, report_id)
    REFERENCES public.reports (org_id, report_id) ON DELETE CASCADE
);

-- The step 6 policy, applied to both new tables: a statement sees only the
-- company set for its transaction, and writing another company's row fails
-- rather than landing in the wrong place.
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.reports;
CREATE POLICY tenant_isolation ON public.reports
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.report_part_totals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_part_totals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.report_part_totals;
CREATE POLICY tenant_isolation ON public.report_part_totals
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker connects as the connector role. It starts a report, moves it
-- through its statuses, writes each page's totals and replaces a page's rows
-- when that page is retried: read, insert and update on the report, and read,
-- insert and delete on its totals. It never needs to delete a report, and it
-- never needs DDL.
REVOKE ALL ON public.reports FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON public.reports TO stockroom_connector;

REVOKE ALL ON public.report_part_totals FROM stockroom_connector;
GRANT SELECT, INSERT, DELETE ON public.report_part_totals TO stockroom_connector;

COMMENT ON TABLE public.reports IS
  'One row per sales report run; report_id is the Workflow instance ID.';
COMMENT ON COLUMN public.reports.current_step IS
  'The step the run is on, for the status tool to show while it works.';
COMMENT ON TABLE public.report_part_totals IS
  'Per-page month, product and customer totals a report is summed from.';
