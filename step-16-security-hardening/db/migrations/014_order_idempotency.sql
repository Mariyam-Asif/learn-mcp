-- Idempotent draft submission.
--
-- A draft order lives in a Durable Object and becomes a real order only when
-- submit_draft calls create_order. If the response is lost after the order is
-- committed, the user retries. Storing the draft's id on the order lets the
-- retry find that order instead of creating a second one.
ALTER TABLE public.orders ADD COLUMN draft_id text;

-- PostgreSQL treats NULLs as distinct in a unique index, so orders created
-- without a draft (the order form, imports, demo data) are unaffected: any
-- number of their rows may share a NULL draft_id.
CREATE UNIQUE INDEX orders_org_draft_unique
  ON public.orders (org_id, draft_id);

COMMENT ON COLUMN public.orders.draft_id IS
  'Durable Object draft that created this order; makes a retried submit safe.';
