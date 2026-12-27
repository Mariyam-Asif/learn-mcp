# Level 3 browser verification checklist

Driver chosen in `verification/oracle.md`: **Claude in Chrome**, signed in by the learner as the test user. The assistant never types a password.

Run these prompts in order against the deployed connector and save a screenshot for each in this folder. Record the exact figures shown in the widget and any console error.

| # | Prompt to ask Claude | Expected tool / widget | What to record | Screenshot file |
| --- | --- | --- | --- | --- |
| 1 | Show me a chart of our monthly revenue for 2025. | `get_sales_summary` (month, 2025) / SalesChart | All 12 month labels and values; December should show 240.95 and the 2025 total should be 7589.95 if shown. | `01-monthly-sales-2025.png` |
| 2 | Show me a chart of our top five products by revenue in 2025. | `get_sales_summary` (product, 2025, limit 5) / SalesChart | Coffee Beans 1kg 3675.00, Olive Oil 1L 3291.75, Organic Apples 442.40, Storage Tote 20L 74.00, Paper Cups 500ct 40.50. | `02-top-products-2025.png` |
| 3 | Show me the orders placed in December 2025. | `list_orders` (2025-12-01 to 2025-12-31) / OrdersTable | Two orders: SO-2025-0021 and SO-2025-0020. | `03-orders-dec-2025.png` |
| 4 | Show me the orders placed on 31 December 2025. | `list_orders` (2025-12-31 to 2025-12-31) / OrdersTable | One order: SO-2025-0021. | `04-orders-2025-12-31.png` |
| 5 | Show me the orders placed in January 2020. | `list_orders` (2020-01-01 to 2020-01-31) / OrdersTable | Empty result and a clear message that no orders matched for this company. | `05-orders-empty-2020.png` |

## Console check

For each prompt, open Chrome DevTools (F12) and look at the Console tab. Record any error text, or write "none observed" if the console is clean.

## Results

- Date and browser: 23 December 2026 — Claude in Chrome (claude.ai).
- Signed-in test user/company: (Company A, user ID `aJWD9ImnLerfF2ZHnwpTgSEbwflg4CoQ`, org ID `5vf8zBuHvqgmZ0UW5sqKfbrJDmqmLGW9`).
- Widget contents observed:
  1. **Monthly revenue, 2025** (`01-monthly-sales-2025.png`): SalesChart titled "Monthly revenue, 2025" with 12 bars, Jan to Dec. The reply text reported total revenue **7,589.95 across 21 orders**, May strongest at **886.55**, October weakest at **220.15**, with March and December also low.
  2. **Top five products by revenue, 2025** (`02-top-products-2025.png`): SalesChart titled "Top five products by revenue, 2025" with bars labelled Coffee Beans 1kg, Olive Oil 1L, Organic Apples, Storage Tote 20L and Paper Cups 500ct. The reply text reported Coffee Beans 1kg **3,675.00**, Olive Oil 1L **3,291.75** and Organic Apples **442.40**, and said the top two make up about 92% of 2025 revenue.
  3. **Orders in December 2025** (`03-orders-dec-2025.png`): OrdersTable using `list_orders`, showing "2 orders": **SO-2025-0021**, Dec 31 2025, Harborview Deli, Paid, 1 line, **78.75**; **SO-2025-0020**, Dec 11 2025, Bilal Traders, Paid, 3 lines, **162.20**. Reply text said both orders were paid and totalled **240.95**.
  4. **Orders on 31 December 2025** (`04-orders-2025-12-31.png`): OrdersTable using `list_orders`, showing "1 order": **SO-2025-0021**, Dec 31 2025, Harborview Deli, Paid, 1 line, **78.75**. Reply text named SO-2025-0021 and the 78.75 total.
  5. **Orders in January 2020** (`05-orders-empty-2020.png`): OrdersTable using `list_orders`, showing "No orders" and the row message "No orders matched those filters." Reply text said there are no orders for January 2020.
- Console errors observed: no errors from the Stockroom widget, its `ui://` resource or the deployed `/mcp` endpoint. The console showed Claude.ai host-side messages: Datadog RUM initialisation and a 403 on its `/api/v2/rum` request, a 404 on a Claude settings endpoint, 404s for `mariyam-dev.workers.dev` favicon requests, a CSP warning about the `webrtc` directive, a preload warning, `[MCP] tool_approval_gate` notices, and `[MCP Apps] ... handler replaced` notices from the host page.
- Screenshots saved: `01-monthly-sales-2025.png`, `02-top-products-2025.png`, `03-orders-dec-2025.png`, `04-orders-2025-12-31.png`, `05-orders-empty-2020.png`.
