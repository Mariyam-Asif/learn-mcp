MCP server endpoint: https://learn-mcp-step-08.mariyamasif.workers.dev/mcp

## Step 08 plan

### What I'm building

Our sales assistant should answer a sales question from our own policy documents, find products by meaning, show us the exact rule and line it used, and say so when our documents don't cover something.

### How I'll know it's done

- `npm test` is green: **93 Workers-runtime tests and 64 database tests (157 total)**, with `npm run typecheck` clean.
- The cross-tenant suite still passes, extended to the new data: company A cannot read B's policy passages or products even with every `WHERE` clause removed, and the connector role under RLS returns only its own rows.
- The retrieval eval with the real model reports **found-in-top-three 10/10 and correct abstentions 2/2** at threshold 0.6; the offline embedder reports the same at 0.3. The gate exits 1 when either figure drops.
- The gate is proven to fail: pointing `POLICY_ORG_SHARED` at another company returns nothing and exits 1; `--threshold 0` returns both off-topic questions, so abstentions fall to 0/2 and it exits 1.
- The CI workflow's exact sequence runs end to end on a `pgvector/pgvector:pg17` service: every migration applied, both companies embedded with the offline model, 10/10 and 2/2, PASS.
- `EXPLAIN` shows the plan at this size: a sequential scan and sort over **15 passages in 0.15 ms**, with the HNSW index present and ignored.
- The HNSW crossover is measured, not guessed: the planner starts using the index at **1,000 rows** (2.5 ms against 14 ms), and at **20,000 rows** it is 6.1 ms against 400 ms; the index is 156 MB and takes 80 s to build.
- The cost figures match the stored bytes and the published prices: **4,100 bytes** per vector, **8.2 kB** per HNSW row, about **17.5 MB per 1,000 passages**, about **$0.0002** to embed them and **$0.006/month** to store them.
- On the deployed server, as a real client: Ayesha's company answers the credit question with the **three-invoice, 30-day** rule and the **15%** first-order discount; Bilal's company answers the same questions with the **six-invoice, 45-day** rule and **8%**; the forklift question produces no policy passage and no product; "labels that stick to our boxes" returns Label Roll at 6.25.
- What I keep as proof: the test output, the eval output, the workflow file, the EXPLAIN and benchmark tables in these notes, the two organization ids with their row counts, the client transcripts, and `claude.png` and `chatgpt.png`.
- Grade target: 9.5 out of 10, but any failed check means not done.

**Result (2026-12-10):** every check above passed, locally, in the workflow sequence and on the deployed server. The full run is 157 tests; the eval is 10/10 and 2/2 with both models; the deployed demo has 15 passages and 8 products for the shared company and 14 and 8 for the dedicated one, and both clients returned each company's own rule. The screenshots are the one piece of evidence still to save, and the commit and tag are still by hand.

### What the AI may do

- **Without asking:** read files, edit files in this step's folder, run the checks.
- **Ask me first:** install anything, change a database, publish anything (including `wrangler deploy`), anything that costs money.
- **Never:** commit or push, show or copy passwords and keys, touch another step's folder.
- **Stop and tell me if:** a check fails twice in a row, or a change touches sign-in, money or another company's data.

### The plan

1. **Copy step 7 into its own step 8 resources.** Worker `learn-mcp-step-08`, D1 `learn-mcp-step-08-auth`, KV `learn-mcp-step-08-settings`, two Hyperdrive configs on the `step-08` Neon branch and no `nodejs_compat`. Earlier steps stay live and gradable, and nothing is shared except the account.
2. **Store one rule per row.** `011_pgvector_retrieval.sql` adds pgvector, `policy_documents` and `policy_passages` beside the sales tables, with forced row-level security and connector grants limited to what the tools use. A passage is one policy line, so a citation can name `credit-terms.md` line 4 instead of a whole page, and a stable `document_id` survives a rewrite of the text.
3. **Embed both sides with the same model.** `src/embeddings.ts` wraps `@cf/baai/bge-m3` (1,024 numbers, checked) for the Worker and the embed script, and a deterministic offline embedder for tests and CI. Every row stores `embedding_model`, and a search reads only rows from its own model, because two models are not comparable even with the same vector length.
4. **Search inside the company's transaction.** `src/semantic-search.ts` runs each query on the connection the tenant router opened, filters `org_id`, orders by cosine distance, and drops anything below the model's threshold before the model sees it. `src/search-tools.ts` exposes `search_sales_policy` (three passages, each with document and line) and `find_products` (five by default, ten at most), both read-only.
5. **Choose thresholds from the question set, not by feel.** The lowest correct answer with `bge-m3` was 0.7879 and the highest off-topic passage was 0.4358; **0.6** sits between them with about 0.16 of room on each side. The offline embedder needs its own **0.3**, because it places unrelated short texts further apart.
6. **Measure word search before adding it.** On the four product queries, word search found the same products as meaning search and then added rows that only shared a common word. The catalog has no SKU column, so the pack size (`500ct`, `1kg`, `20L`) stands in for a code. **No hybrid path was added**, and the reason is recorded for a future catalog with real SKUs.
7. **Make retrieval a gate.** `evals/retrieval.json` holds twelve questions, six per company: five answerable, each naming the expected document and line, and one off-topic that must abstain. `npm run eval:retrieval` prints the two figures and exits non-zero when either drops below the minimums recorded per model; `.github/workflows/step-08-retrieval.yml` runs it after the tests with the offline embedder, so a fork needs no Cloudflare account.
8. **Look at the plan before adding an index.** `EXPLAIN (ANALYZE, BUFFERS)` at 15 passages shows a sequential scan and sort in 0.15 ms, which is exact and cheap. `012_vector_indexes.sql` adds HNSW indexes anyway, with `vector_cosine_ops` to match the `<=>` operator, and a throwaway container measures when the planner flips to them: about 1,000 rows. The notes also record the catch that HNSW applies `org_id` after the graph walk, and the pgvector 0.8 setting to reach for when a company holds a small slice of a large shared table.
9. **Price the vectors honestly.** A 1,024-number vector is 4,100 bytes, the HNSW index adds 8.2 kB per row, and heap plus TOAST add about 5 kB. Embedding 1,000 rules costs about a fifth of a cent at $0.0118 per million `bge-m3` tokens; storing them costs about $0.006 a month at $0.35/GB-month. Query embeddings are about ten tokens, so search cost does not limit how many rules a company writes.
10. **Deploy and prove it with two companies.** Ayesha stays shared on `neondb`; Bilal is promoted with one `tenants` row and his demo catalog copied into `stockroom_enterprise`. `npm run embed` loads the shared rules into the shared database and the dedicated rules into the enterprise one, then the eval and both clients are run against the deployed server.

The eval runs as the database operator, not as `stockroom_connector`, because the branch owner is not a member of that role. Connector-level row security is proven by the tenancy suite instead, which sets that role explicitly and removes every `WHERE` clause.

### Problems and fixes

I built this step with the coding agent in OpenCode (**DeepSeek V4.1 Flash Free**), and used **Claude** and **ChatGPT** as the clients under test. The embedding model is `@cf/baai/bge-m3`; exact client model versions were not recorded. What failed, and what fixed it:

- **The eval could not act as the connector.** Exact error: `permission denied to set role "stockroom_connector"`. The Neon owner is not a member of that role. Fixed by running the eval as the operator and leaving connector-level RLS to the tenancy suite, rather than weakening the role.
- **The migration test failed after adding `012`.** Exact diff: the expected list ended at `011_pgvector_retrieval.sql` and the run returned an extra `+ 012_vector_indexes.sql`. Fixed by adding it to the expected list. The second failure in that run (`null value in column "customer_id"`) was a cascade: the first test aborted before seeding its fixtures.
- **The first threshold was too loose.** At 0.30 the run reported correct abstentions **0/2** and exited 1, because both off-topic questions returned passages. Fixed by choosing 0.6, between the measured 0.4358 and 0.7879.
- **The first deploy failed after uploading.** Exact error: the API call to `/workers/scripts/learn-mcp-step-08/subdomain` returned `This Worker does not exist on your account. [code: 10007]`. The upload had in fact created it; a second `npm run deploy` succeeded.
- **The secret could not be listed before the first deploy.** Exact error: `Worker "learn-mcp-step-08" not found.` Fixed by deploying first and setting `BETTER_AUTH_SECRET` after it.
- **A temporary script with TypeScript annotations would not run.** Exact error: `SyntaxError: Unexpected token ':'` in a `.mjs` file. Fixed by removing the annotations, and later by writing temporary checks as `.ts` under `tsx`.
- **A raw array was passed where Postgres wanted a vector.** Exact error: `invalid input syntax for type vector: "{"-0.0387…`. Fixed by formatting the embedding with the project's `toVectorLiteral` helper.
- **The first benchmark could not explain the search.** A `$1` placeholder and `\gset` in a piped `psql` session produced `LINE 4: FROM public.policy_passages AS passage`, and the output was lost. Fixed by preparing the statement once and executing `EXPLAIN` against it inside one session.
- **The embed script had no Workers AI token.** `.dev.vars` holds the database URLs, not a Cloudflare API token. Fixed by exporting `CLOUDFLARE_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` for the script only, from the Wrangler OAuth session, and never writing them into the repository.
- **Step 8 had no companies.** `SELECT … FROM organization` returned zero rows in its new D1, and the step 7 products carried `description = NULL`, which `find_products` deliberately skips. Fixed by creating two accounts against the deployed server, seeding from `demo-stockroom` (whose catalog has descriptions), adding Bilal's `tenants` row and running the embed script with the real model.
- **The dedicated company could not be seeded with the shipped script.** `seed-demo-company.ts` reads and writes one `DATABASE_URL`, so it cannot read the shared demo and write the enterprise database. Fixed with a one-off copy script that was deleted afterwards; a reusable version is noted as a possible improvement rather than added to this step.
- **The index can under-return on a large shared table.** HNSW finds neighbours before `org_id` is applied, so a tenant with a small slice can get fewer than three results. Not a failure at this size, because the planner does not use the index; recorded with the `hnsw.iterative_scan = strict_order` remedy instead of enabling a setting no query needs yet.
- **Reconnecting as the second person kept the first person's session.** The picker lists only the signed-in person's companies, so Ayesha's session only offered Ayesha. Fixed in the test by signing out or using a separate browser profile; recorded so the next run does not mistake it for a tenant bug.
- **ChatGPT answered around the tool.** The forklift prompt became a clarifying question, and the Label Roll answer carried a retailer shopping link that the tool never returns. Neither changed the data: the dedicated figures (six invoices, 45 days, 7 days, 8%) cannot come from the model alone, so the connector was used. Recorded as a client behaviour to read through, not a server fault.

### Done by hand or skipped

- **By script, with my approval:** creating the two demo accounts against the deployed server, seeding Ayesha's company, adding Bilal's `tenants` row, copying his catalog into `stockroom_enterprise`, running the real embed, and deploying the Worker. These needed no judgement once the data model was fixed, and the order they were built in is in the plan above, so the run can be repeated.
- **By hand:** signing in and out between the two people in Claude and ChatGPT, running the four prompts each, and reading the answers against the cited rules. The client sign-in needs a browser, so it cannot be scripted.
- **By hand, in GitHub Desktop:** reviewing, committing, tagging `step-08-done` and pushing. The AI never commits or pushes, and nothing in this step is committed yet.
- **Still to do by hand:** saving `claude.png` and `chatgpt.png` into this folder from the client pass.
- **Skipped:** hybrid search, because word search matched the same products as meaning search and added noise, and the catalog has no real SKU yet; enabling `hnsw.iterative_scan`, because no plan uses the index at this size; a reusable dedicated-company seed script, because a one-off copy proved the tier and a second script would have been code without a test; a dedicated **Neon project** for the enterprise company, because a second database on the same branch proves the routing and the project-per-customer decision belongs to step 7's cost discussion; and a second-model review of this step, which was not part of this pass.
