# Level 3 browser verification checklist: Step 18 staging release

Driver chosen in `verification/oracle.md`: **Claude in Chrome** (or the browser built into the Claude app), signed in by the learner as a staging test user. The assistant never types a password. Run these five read-only widget prompts against the **staging** connector at `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp`, after the staging oracle comparison and before the production release. Save screenshots to `verification/browser/staging/`.

## Set up the staging browser test user (once)

1. Open `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/sign-in` directly in Chrome. Under **Create account**, sign up with a staging-only test email and a password you choose. Do not reuse a production or personal password.
2. In the step folder, run `npm run staging:grant -- --email <that-staging-test-email> --profile third-account`. This adds your staging account as admin of the seed company `demo-stockroom`; it does not read or set your password.
3. In claude.ai, add or reconnect the custom MCP server `https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp`. Sign in with that staging test email and password (or continue if the browser is already signed in), and on the company picker choose **demo-stockroom**. Approve the connection scopes so read tools can be used.
4. Confirm no production connector is selected for these prompts. Keep the staging test user signed in only in the browser; the assistant never enters a password or reads a secret.

## Prompts

Run these prompts in order against the staging connector and save a screenshot for each in `verification/browser/staging/`. Record the exact figures shown in the widget and any console error.

| # | Prompt to ask Claude | Expected tool / widget | What to record | Screenshot file |
| --- | --- | --- | --- | --- |
| 1 | Show me a chart of our monthly revenue for 2025. | `get_sales_summary` (month, 2025) / SalesChart | All 12 month labels and values; December should show 240.95 and the 2025 total should be 7589.95 if shown. | `staging-01-monthly-sales-2025.png` |
| 2 | Show me a chart of our top five products by revenue in 2025. | `get_sales_summary` (product, 2025, limit 5) / SalesChart | Coffee Beans 1kg 3675.00, Olive Oil 1L 3291.75, Organic Apples 442.40, Storage Tote 20L 74.00, Paper Cups 500ct 40.50. | `staging-02-top-products-2025.png` |
| 3 | Show me the orders placed in December 2025. | `list_orders` (2025-12-01 to 2025-12-31) / OrdersTable | Two orders: SO-2025-0021 and SO-2025-0020. | `staging-03-orders-dec-2025.png` |
| 4 | Show me the orders placed on 31 December 2025. | `list_orders` (2025-12-31 to 2025-12-31) / OrdersTable | One order: SO-2025-0021. | `staging-04-orders-2025-12-31.png` |
| 5 | Show me the orders placed in January 2020. | `list_orders` (2020-01-01 to 2020-01-31) / OrdersTable | Empty result and a clear message that no orders matched for this company. | `staging-05-orders-empty-2020.png` |

## Console check

For each prompt, open Chrome DevTools (F12) and look at the Console tab. Record any error text, or write "none observed" if the console is clean. Ignore known claude.ai host-page messages (for example favicon 404s, Datadog RUM, Claude settings, CSP/preload warnings and `[MCP Apps]` handler notices); record only widget or `/mcp` errors and say which host-page messages you saw.

## Results: fill after the staging run

- Date and browser: 26 December 2026 — ChatGPT web in Chrome, against the staging connector `STOCKROOM 18 STAGING` (`https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp`). **Deviation from the planned driver:** the run was done in ChatGPT web rather than claude.ai. It proves staging widget rendering in ChatGPT; claude.ai widget rendering is covered by the 30-prompt manual pass in `evals/manual-pass.md`.
- Signed-in staging test user/company: `mariyamasif.dev@gmail.com` / `demo-stockroom`
- Widget contents observed:
  1. **Monthly revenue, 2025** (`staging-01-monthly-sales-2025.png`): SalesChart "Sales by month" ("12 results; values are shown as returned by Stockroom.") with 12 points from 2025-01 to 2025-12. Table values: January 932.75; February 840.35; March 264.65; April 745.85; May 886.55; June 479.50; July 558.95; August 834.05; September 840.35; October 220.15; November 745.85; December 240.95. December shows 240.95 and the twelve months sum to 7589.95. The screenshot shows the chart and the first four table rows; the learner read the remaining rows from the same widget. All values match `verification/oracle-results.md`.
  2. **Top five products by revenue, 2025** (`staging-02-top-products-2025.png`): SalesChart "Sales by product" ("5 results") and the table: Coffee Beans 1kg — 175 units, 3675.00; Olive Oil 1L — 209 units, 3291.75; Organic Apples — 158 units, 442.40; Storage Tote 20L — 4 units, 74.00; Paper Cups 500ct — 3 units, 40.50.
  3. **Orders in December 2025** (`staging-03-orders-dec-2025.png`): OrdersTable "Orders — 2 orders." **SO-2025-0021**, Dec 31 2025, Harborview Deli, Paid, 1 line, **78.75**; **SO-2025-0020**, Dec 11 2025, Bilal Traders, Paid, 3 lines, **162.20**. The reply text repeated the same two orders for 1–31 December 2025.
  4. **Orders on 31 December 2025** (`staging-04-orders-2025-12-31.png`): OrdersTable "Orders — 1 order." **SO-2025-0021**, Dec 31 2025, Harborview Deli, Paid, 1 line, **78.75**. Reply text gave order number SO-2025-0021, date 31 December 2025, customer Harborview Deli (`owner@harborviewdeli.example`), status Paid.
  5. **Orders in January 2020** (`staging-05-orders-empty-2020.png`): OrdersTable "Orders — No orders." with the row message "No orders matched those filters." Reply text: "No orders were found for January 2020." and "there are no matching orders recorded for that period in your company's Stockroom data."
- Console errors observed: **no errors from the Stockroom widget, its `ui://` resource or the deployed `/mcp` endpoint.** All console messages were ChatGPT host-page messages:
  - Chrome deprecation warning that the `anchors-visible` value is deprecated; use the singular `anchor-visible`.
  - Uncaught minified React error #418 (hydration mismatch) thrown from ChatGPT's host chunk `403331.ea4f642a58.js`. The Stockroom widgets mount client-side with `createRoot` (no server rendering or hydration), so this is not a widget error.
  - 403 on `/backend-api/bazaar/obi/sync-token` (twice).
  - Statsig warnings from ChatGPT's host chunk `569553.870023c4dd.js`: the user lacks the required `id_type "workspace_id"` for several Gates and Dynamic configs.
  - ChatGPT "App connect OAuth callback request started/completed" logs.
  - Five 404s for ChatGPT connector logo URLs under `/backend-api/aip/connectors/.../logo?theme=light`.
  - CSP violation in ChatGPT's `runner.html:366` blocking an inline script.
  - Browser warnings: "`allow` attribute will take precedence over `allowfullscreen`" and "An iframe which has both `allow-scripts` and `allow-same-origin` for its sandbox attribute can escape its sandboxing".
- Screenshots saved: 5 — `staging-01-monthly-sales-2025.png`, `staging-02-top-products-2025.png`, `staging-03-orders-dec-2025.png`, `staging-04-orders-2025-12-31.png`, `staging-05-orders-empty-2020.png`.
- What this does not prove: the browser run covers only the signed-in test company on staging and was run in ChatGPT web, not claude.ai; claude.ai widget rendering is covered by the manual pass in `evals/manual-pass.md`, not by this run. It also does not prove production. Cross-tenant isolation is proven at the MCP level by `verification/staging-tenancy-results.md` and oracle case 12, not by a second browser sign-in.

The earlier Step 17 production browser run is kept in `checklist.md` for history; this staging run is the evidence `VERIFICATION.md` uses for the Step 18 release.
