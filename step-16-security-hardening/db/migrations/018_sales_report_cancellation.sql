-- A task can be cancelled while its Workflow is working or waiting for input.
-- Keep that outcome distinct from a report that failed due to an error.
ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_status_check;

ALTER TABLE public.reports
  ADD CONSTRAINT reports_status_check CHECK (
    status IN (
      'queued', 'running', 'awaiting_approval', 'published',
      'refused', 'expired', 'failed', 'cancelled'
    )
  );
