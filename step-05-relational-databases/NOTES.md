https://learn-mcp-step-05.mariyamasif.workers.dev/mcp

# Step 05 plan

## What I'm building

“Stockroom needs trustworthy sales answers, backed by well-organized company data.”

## How I'll know it's done

- Migrations 001–006 apply in order; the migration ledger records them on the intended Neon branch.
- The demo source has 60 spreadsheet rows; splitting its three multi-product rows produces 63 atomic sales lines. The normalized sample contains 7 customers, 7 categories, 8 products, 21 orders and 63 order items. The normalized revenue matches the source total of $7,589.95.
- `describe_schema` explains shared schema metadata; `answer_business_question` and `compare_designs` return only the signed-in company's data. They accept named questions, never SQL text.
- Database tests, typecheck and the deployed MCP endpoint pass their checks. A failed check means the step is not done.
- I'll keep the migration ledger, test output, query results and screenshots of successful Claude and ChatGPT calls as proof. I will not include passwords or connection strings.
- **Grade target:** 9.5 out of 10, but any failed check means not done.

## What the AI may do

- Without asking: read files, edit files in this step's folder, run the checks.
- Ask me first: install anything, change a database, publish anything, anything that costs money.
- Never: commit or push, show or copy passwords and keys, touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money or another company's data.

## The plan

1. Connect the Worker to Neon with `pg`; keep D1 for Better Auth and company membership only. The migration runner applies numbered SQL files in order and records each filename in `public.schema_migrations`, so it can skip migrations already applied.
2. Load a year of order-line sales into `staging.flat_sales` for `demo-stockroom`. Each row repeats customer and product details; a few cells contain semicolon-separated products. Migration 003 corrects the demo order number before normalization so its order rows are consistent.
3. **1NF:** each cell must hold one value, with no repeating groups. In `staging.flat_sales`, `product_name`, `category_name`, `quantity` and `unit_price` break this rule in source rows 14, 38 and 59. Migration 004 splits those lists into `staging.sales_1nf`, checks that paired lists have equal lengths, and creates 63 atomic lines from 60 source rows.
4. **2NF:** every non-key value must depend on the whole candidate key. In a line keyed by `(org_id, order_number, line_number)`, order date and customer details depend only on `(org_id, order_number)`; product facts depend on the product. Migration 005 separates order headers into `staging.sales_2nf_orders` and lines into `staging.sales_2nf_order_items`, linked with a company-scoped foreign key.
5. **3NF:** each non-key value must depend on the key, the whole key and nothing but the key. Customer name and city depend on the customer, not the order; category and catalog price depend on the product, not the order line. Migration 006 creates `customers`, `categories`, `products`, `orders` and `order_items`.
6. Every final table includes `org_id` in its primary key, and company-scoped foreign keys include `org_id` too. `NOT NULL`, `CHECK` and company-local `UNIQUE` constraints reject incomplete or invalid rows. `order_items.unit_price_at_sale` intentionally copies the price charged: a later catalog price change must not rewrite sales history. The source has no payment status, so demo orders are marked `paid` as an explicit sample assumption.
7. Register three read-only MCP tools. The schema tool returns shared table/column/key metadata. The two business tools use the verified sign-in `orgId`, fixed named questions and parameterized SQL; the model cannot provide SQL. The operator-only seed script copies demo rows into a chosen company in a transaction, keeping each company's rows separate.

### Normalized data model

```mermaid
erDiagram
  CUSTOMERS {
    text org_id PK
    bigint customer_id PK
    text name
    text email UK
    text city
  }
  CATEGORIES {
    text org_id PK
    bigint category_id PK
    text name UK
  }
  PRODUCTS {
    text org_id PK
    bigint product_id PK
    bigint category_id FK
    text name UK
    numeric current_unit_price
  }
  ORDERS {
    text org_id PK
    bigint order_id PK
    bigint customer_id FK
    text order_number UK
    date ordered_at
    text status
  }
  ORDER_ITEMS {
    text org_id PK
    bigint order_id PK, FK
    integer line_number PK
    bigint product_id FK
    integer quantity
    numeric unit_price_at_sale
  }
  CUSTOMERS ||--o{ ORDERS : places
  CATEGORIES ||--o{ PRODUCTS : groups
  ORDERS ||--|{ ORDER_ITEMS : contains
  PRODUCTS ||--o{ ORDER_ITEMS : appears_on
```

## Problems and fixes

- Docker was initially unavailable to the database test run. I restarted Docker Desktop; the database suite then passed: 3 tests.
- Recorded checks: `npm run typecheck` passed; `npm run test:db -- --reporter=verbose` passed (3 tests); `npx wrangler deploy --dry-run` passed. `npm run test:worker` did not run: Vitest reported `Module not found: cloudflare:test-internal`. I need a successful Worker test run before claiming every check passes.

## Done by hand or skipped

- I created the Neon project and its `step-05` and `step-05-dev` branches, and put the dev branch URL in the git-ignored `.dev.vars` file. I keep `.dev.vars` pointed at `step-05-dev` for local work; the deployed Worker secret must point at `step-05`.
- Migrations 001–006 were confirmed on `step-05-dev`. I must verify the same six filenames in `public.schema_migrations` on `step-05` before relying on the deployed database.
- The deploy, deployed `DATABASE_URL` secret, company-specific seed runs and live Claude/ChatGPT calls are manual evidence. I record their completion and screenshots here only after checking them. The seed script is optional for an empty start; to show demo sales, I sign in, find each intended company's ID in remote Step 05 D1, then run `npm run seed:demo -- --org-id <that-company-id>` with `.dev.vars` temporarily set to the `step-05` Neon URL. I restore the dev URL immediately afterward. I seed each distinct company ID separately.

## Reflection notes

- What I learned: I learned how normalization turns repeated spreadsheet facts into related tables, and how putting `org_id` in keys and foreign keys keeps company records linked within their own tenant. I also learned why an order item's sale price must remain a historical copy even when the product's current price changes.
- What was hard, and how I got past it: The connection URL caused PowerShell parsing errors because it contains `&`, and Docker was not initially available for database tests. I avoided putting the URL in a command, used `.dev.vars` or Wrangler's secret prompt, and restarted Docker Desktop before rerunning the database suite. The Worker test suite still needs a successful run because Vitest could not find `cloudflare:test-internal`.
- What I will learn next on my own: Next, I will learn how Step 06 uses Hyperdrive and Postgres row-level security, and how to get the Worker tests running reliably in Cloudflare's test runtime.
