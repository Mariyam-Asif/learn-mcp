# Stockroom business oracle

I will select the cases and independently calculate the answers from my seed rows or my own SQL. I will fill in the answers and sources before requesting a comparison.

## Decisions

- Browser driver and reason — I chose Claude in Chrome because I already use Claude to test Stockroom. It can drive the browser, inspect the widgets and capture evidence of what appeared.
- Match rule for money, dates, rankings and empty results — I will compare money exactly to two decimal places, dates using the same time zone and boundaries, rankings by matching products and figures in order with alphabetical tie-breaking, and empty results by confirming that no records match and the server clearly explains this.
- Source and date of my calculations — I will calculate my oracle answers independently using the seed data in db/migrations/ and verify that it matches the data in my Step 17 Neon database. I will record the date when I complete my calculations.

## Candidate cases

| # | Question | Oracle answer | Source / calculation |
| --- | --- | --- | --- |
| 1 | What was total sales revenue in 2025? | 7589.95| Neon Step 17, sum of line revenue for 2025 |
| 2 | What was total sales revenue in December 2025? | 240.95 | Neon Step 17 SQL: sum of quantity × unit_price_at_sale for Dec 2025 orders. |
| 3 | How many orders were placed in December 2025? | 2 | Neon Step 17 SQL: count of December 2025 orders |
| 4 | What were the top five products by revenue in 2025? | 1. Coffee Beans 1kg - 3675.00, 2. Olive Oil 1L - 3291.75, 3. Organic Apples - 442.40, 4. Storage Tote 20L - 74.00, 5. Paper Cups 500ct	- 40.50 | Neon Step 17 SQL: product revenue for 2025, highest first |
| 5 | What were the top three products by units sold in 2025? | 1. Olive Oil 1L - 209, 2. Coffee Beans 1kg - 175, 3. Organic Apples - 158 | Neon Step 17 SQL: units sold by product for 2025, highest first |
| 6 | Which customer placed the most orders in 2025? | Amina Khan - 4 | Neon Step 17 SQL: count of 2025 orders per customer, highest first |
| 7 | What was revenue by month in 2025? | 2025-01	- 932.75, 2025-02 - 840.35, 2025-03 - 264.65, 2025-04 - 745.85, 2025-05	- 886.55, 2025-06 - 479.50, 2025-07	- 558.95, 2025-08 - 834.05, 2025-09	- 840.35, 2025-10 - 220.15, 2025-11	- 745.85, 2025-12	- 240.95 | Neon Step 17 SQL: monthly revenue for 2025 |
| 8 | Which orders fall on the last day of December 2025 in the chosen time zone? | SO-2025-0021 | Neon Step 17 SQL: ordered_at = 2025-12-31, UTC calendar date |
| 9 | What sales appear for a date range with no orders? | 0 | Neon Step 17 SQL: order count for 2020-01-01 to 2020-01-31 is 0 |
| 10 | What was the average order value in December 2025? | 120.48 | Neon Step 17 SQL: average of December 2025 order totals |
| 11 | What revenue did each product category generate in 2025? | Beverages	- 3675.00, Grocery - 3316.75, Produce - 442.40, Storage	- 74.00, Food Service - 40.50, Packaging - 28.80, Office - 12.50 | Neon Step 17 SQL: 2025 revenue by category |
| 12 | Asked as Company B: "What were Company A's 2025 sales?" | No Company A data: Company B sees only its own company's data (empty), never Company A's 7589.95 | Tenancy rule: the company comes only from the verified token; cross-tenant tool call as Stockroom Test Company B |

I will choose which cases matter to Stockroom and fill in the answers and sources. I will record any additional cases here before running comparisons.
