-- Search by meaning: pgvector stores an embedding next to the text it belongs
-- to, and a search orders a company's rows by cosine distance to the question.
--
-- pgvector is installed per database, not per branch, so this migration must
-- run in every tenant database (the shared one and each dedicated one). The
-- step 7 fan-out (`npm run migrate:all`) does that and then compares ledgers.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

-- One row per policy document. `document_id` is the file slug (`discounts.md`),
-- not a database identity, so a citation stays stable when the text is
-- replaced by a new version.
CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL
    CHECK (document_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  title text NOT NULL
    CHECK (length(title) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. Short passages are what an answer cites: "Discounts, line
-- 4" points at the rule that answered, while a whole-document chunk could only
-- point at the document.
--
-- The company and the vector share a row on purpose. An approximate vector
-- index picks its candidates before any join filter runs, so if embeddings
-- lived in a separate table the index could hand back another company's
-- passages and a later join would silently drop them, shortening the result.
-- With org_id beside the embedding, the database narrows to one company first.
CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  -- The line number in the source document, so a citation is checkable.
  line integer NOT NULL CHECK (line > 0),
  content text NOT NULL
    CHECK (length(content) BETWEEN 1 AND 2000),
  -- 1024 is bge-m3's dimension count. A vector of any other size cannot be
  -- compared with a question embedded by the same model.
  embedding public.vector(1024) NOT NULL,
  -- The model that made the embedding. Search reads only rows from the current
  -- model, because numbers from two models are not comparable even when both
  -- are 1024 long.
  embedding_model text NOT NULL
    CHECK (length(embedding_model) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, document_id, line),
  -- Deleting a document deletes its passages with it, so a replace cannot
  -- leave orphans behind.
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Product descriptions give the catalog a second thing to search by meaning:
-- "keeping vaccines cold" should find a cold-storage product whose name never
-- says so. Existing products have no description yet, so both columns allow
-- NULL until `npm run embed` fills them.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description text
    CHECK (description IS NULL OR length(description) BETWEEN 1 AND 1000),
  ADD COLUMN IF NOT EXISTS description_embedding public.vector(1024),
  ADD COLUMN IF NOT EXISTS description_embedding_model text
    CHECK (description_embedding_model IS NULL
      OR length(description_embedding_model) BETWEEN 1 AND 100);

-- One plain sentence per sample product, so the demo catalog is searchable as
-- soon as the embeddings are loaded. Matching on the name keeps this harmless
-- for a company whose catalog differs: it simply updates nothing.
UPDATE public.products AS product
SET description = sample.description
FROM (VALUES
  ('Organic Apples',
   'Fresh organic apples sold by the crate to grocery and produce retailers.'),
  ('Basmati Rice 5kg',
   'A five-kilogram bag of long-grain basmati rice for grocery shelves.'),
  ('Olive Oil 1L',
   'A one-litre bottle of olive oil for cooking and retail sale.'),
  ('Paper Cups 500ct',
   'A five-hundred-count pack of disposable paper cups for food service counters.'),
  ('Shipping Carton',
   'A sturdy cardboard carton for packing and shipping wholesale orders.'),
  ('Coffee Beans 1kg',
   'A one-kilogram bag of roasted coffee beans for cafes and grocery buyers.'),
  ('Label Roll',
   'A roll of adhesive labels for printing product and shelf price stickers.'),
  ('Storage Tote 20L',
   'A twenty-litre plastic storage tote for organising and moving stock.')
) AS sample(name, description)
WHERE product.name = sample.name
  AND product.description IS NULL;

-- The same fail-closed policy as step 6's sales tables: PUBLIC keeps it for the
-- owner, connector and any future role, and FORCE makes it apply to table
-- owners. An empty or missing app.tenant_id matches no row, so a query that
-- forgets its transaction fails closed instead of reading everyone's data.
DO $$
DECLARE
  target_table text;
BEGIN
  FOREACH target_table IN ARRAY ARRAY[
    'policy_documents', 'policy_passages'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', target_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', target_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL TO PUBLIC USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      target_table
    );
  END LOOP;
END
$$;

-- Start from no rights, then grant only what the policy tools use. A replace
-- upserts the document and deletes then inserts its passages, so documents get
-- INSERT and UPDATE and passages get INSERT and DELETE. Passages get no UPDATE:
-- their text and embedding change together, and the only way to change them is
-- to replace the whole document, which keeps text and embedding in step.
REVOKE ALL ON public.policy_documents, public.policy_passages FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, DELETE ON public.policy_passages TO stockroom_connector;

-- Row-level security does not apply to TRUNCATE, so deny it explicitly, as
-- migration 008 does for the sales tables.
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages
  FROM stockroom_connector, PUBLIC;
