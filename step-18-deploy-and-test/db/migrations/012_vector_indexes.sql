-- Approximate nearest-neighbour indexes for search by meaning.
--
-- Before this migration every search read its company's rows and sorted them.
-- That is exact and, at the size of a real policy library (tens to a few hundred
-- rules), faster than any index: with 15 passages the planner measured 0.18 ms.
-- An HNSW index only earns its keep once a table is large enough that sorting
-- every row costs more than walking a graph, which the EXPLAIN runs in NOTES.md
-- show happening somewhere between a thousand and twenty thousand rows.
--
-- `vector_cosine_ops` must match the `<=>` operator the search uses; an index
-- built for another distance operator is silently ignored. The defaults
-- (m = 16, ef_construction = 64) are pgvector's recommended starting point, and
-- `hnsw.ef_search` (default 40) trades recall for speed at query time.
--
-- The index covers all companies. HNSW walks the graph before the `org_id`
-- filter is applied, so on a large shared table the `org_id` filter can leave
-- fewer than `LIMIT` rows for a company that holds a small slice of the table.
-- pgvector 0.8 can keep walking until enough rows pass the filter with
-- `SET LOCAL hnsw.iterative_scan = strict_order`; the measurements in NOTES.md
-- are the place to decide when that is needed.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

-- Products hold one vector per row and searches already skip rows with no
-- description, which the index does not store anyway.
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);
