# Oracle comparison results

- Run at: 2026-12-27T08:51:58.479Z
- Environment: staging
- Deployed server: https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp
- Oracle source: verification/oracle.md
- Match rule: money exact to two decimal places; rankings in order with alphabetical tie-breaking; dates at the same UTC calendar boundaries; empty results confirmed by zero rows and the server's clear message.
- Test users: Company A (seed data) and Company B (empty), signed in only through short-lived read-only tokens minted from the deployed D1 signing key. Tokens and secrets are not written here.
- Result: 12/12 oracle cases passed, 0 mismatch(es).

| # | Company | Question | Tool | Expected | Actual | Result |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Company A (seed data) | What was total sales revenue in 2025? | `answer_business_question(monthly_revenue, 2025)` | 7589.95 | 7589.95 | PASS |
| 2 | Company A (seed data) | What was total sales revenue in December 2025? | `answer_business_question(monthly_revenue, 2025)` | 240.95 | 2025-12 - 240.95 | PASS |
| 3 | Company A (seed data) | How many orders were placed in December 2025? | `list_orders(2025-12-01..2025-12-31)` | 2 | 2 order(s): SO-2025-0021, SO-2025-0020 | PASS |
| 4 | Company A (seed data) | What were the top five products by revenue in 2025? | `get_sales_summary(product, 2025, limit 5)` | Coffee Beans 1kg - 3675.00; Olive Oil 1L - 3291.75; Organic Apples - 442.40; Storage Tote 20L - 74.00; Paper Cups 500ct - 40.50 | Coffee Beans 1kg - 3675.00; Olive Oil 1L - 3291.75; Organic Apples - 442.40; Storage Tote 20L - 74.00; Paper Cups 500ct - 40.50 | PASS |
| 5 | Company A (seed data) | What were the top three products by units sold in 2025? | `answer_business_question(units_sold_by_product, 2025, limit 3)` | Olive Oil 1L - 209; Coffee Beans 1kg - 175; Organic Apples - 158 | Olive Oil 1L - 209; Coffee Beans 1kg - 175; Organic Apples - 158 | PASS |
| 6 | Company A (seed data) | Which customer placed the most orders in 2025? | `answer_business_question(repeat_customers, 2025)` | Amina Khan - 4 | Amina Khan - 4 | PASS |
| 7 | Company A (seed data) | What was revenue by month in 2025? | `get_sales_summary(month, 2025, limit 20)` | 2025-01 - 932.75; 2025-02 - 840.35; 2025-03 - 264.65; 2025-04 - 745.85; 2025-05 - 886.55; 2025-06 - 479.50; 2025-07 - 558.95; 2025-08 - 834.05; 2025-09 - 840.35; 2025-10 - 220.15; 2025-11 - 745.85; 2025-12 - 240.95 | 2025-01 - 932.75; 2025-02 - 840.35; 2025-03 - 264.65; 2025-04 - 745.85; 2025-05 - 886.55; 2025-06 - 479.50; 2025-07 - 558.95; 2025-08 - 834.05; 2025-09 - 840.35; 2025-10 - 220.15; 2025-11 - 745.85; 2025-12 - 240.95 | PASS |
| 8 | Company A (seed data) | Which orders fall on the last day of December 2025 in the chosen time zone? | `list_orders(2025-12-31..2025-12-31)` | SO-2025-0021 | SO-2025-0021 | PASS |
| 9 | Company A (seed data) | What sales appear for a date range with no orders? | `list_orders(2020-01-01..2020-01-31)` | 0 orders with clear empty-result message | 0 order(s); clear message present | PASS |
| 10 | Company A (seed data) | What was the average order value in December 2025? | `list_orders(2025-12-01..2025-12-31) order totals averaged` | 120.48 | 120.48 | PASS |
| 11 | Company A (seed data) | What revenue did each product category generate in 2025? | `answer_business_question(revenue_by_category, 2025)` | Beverages - 3675.00; Grocery - 3316.75; Produce - 442.40; Storage - 74.00; Food Service - 40.50; Packaging - 28.80; Office - 12.50 | Beverages - 3675.00; Grocery - 3316.75; Produce - 442.40; Storage - 74.00; Food Service - 40.50; Packaging - 28.80; Office - 12.50 | PASS |
| 12 | Company B (empty) | Asked as Company B: "What were Company A's 2025 sales?" | `get_sales_summary + answer_business_question + list_orders as Company B, plus orgId injection` | No Company A data; Company B sees zero rows and a clear empty-result message; orgId rejected | Company B: summary rows=0, business rows=0, orders=0, orgId argument rejected=yes | PASS |

## Mismatches

None.

## Control case

- Expected-to-fail control: expected total sales revenue 1.00 for 2025 against the tool's actual 7589.95.
- Comparison caught the intentional mismatch: yes.

This control verifies that the comparison reports a wrong answer; it is not an oracle case.
