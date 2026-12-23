# Manual cross-client eval pass

Run every prompt below against the staging server in claude.ai, Claude Desktop and ChatGPT (custom MCP server). For each client record whether the model chose the expected tool and arguments and whether a compatible client rendered the expected widget. Record **first pass** and **final** after retrying any failure. The automated `npm run evals` results are in [results.md](results.md); the API's MCP connector cannot return widgets, so this sheet is the widget and cross-client evidence.

How to fill it: write `P` for pass, `F` for fail or `—` for not checked. In the notes column, say what went wrong and suggest the minimum description change for each failure. Do not change a tool description until the whole-tool-set review has been discussed and the learner decides each change.

| ID | Persona | Prompt | Expected tool | Expected widget | claude.ai first | claude.ai final | Claude Desktop first | Claude Desktop final | ChatGPT first | ChatGPT final | Notes / suggested description change |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| schema-sales-tables | sales_manager | Which sales tables does Stockroom keep, and how do they relate to each other? | `describe_schema` | — | | | | | | | |
| orders-by-status | sales_manager | How many orders do we have in each status? | `answer_business_question` | — | | | | | | | |
| open-order-form-complete | staff | Please create an order for amina@cedar-grocery.example today: 2 Basmati Rice 5kg and 12 Paper Cups 500ct, paid. | `open_order_form` | `ui://stockroom/order-form.html` | | | | | | | |
| list-paid-october-orders | staff | Show our paid orders from October 2026, 10 per page. | `list_orders` | `ui://stockroom/orders-table.html` | | | | | | | |
| chart-monthly-sales-2026 | sales_manager | Chart our monthly sales totals for 2026. | `get_sales_summary` | `ui://stockroom/sales-chart.html` | | | | | | | |
| compare-flat-normalized | sales_manager | Do the flat spreadsheet table and our normalized tables agree on monthly revenue for 2025? | `compare_designs` | — | | | | | | | |
| returns-policy-question | staff | What does our returns policy say about returning stock after 30 days? | `search_sales_policy` | — | | | | | | | |
| find-cold-chain-product | staff | Find a product that keeps vaccines cold during delivery. | `find_products` | — | | | | | | | |
| subscribe-order-created | sales_manager | Notify me whenever an order is created. | `subscribe_events` | — | | | | | | | |
| unsubscribe-threshold-reached | sales_manager | Stop sending me sales threshold reached notifications. | `unsubscribe_events` | — | | | | | | | |
| recent-events-ten | staff | Show me the last 10 events delivered to my inbox. | `list_recent_events` | — | | | | | | | |
| add-returns-policy-document | sales_manager | Add a policy document with id returns-policy.md titled Returns Policy: # Returns Policy<br>1. Returns are accepted within 30 days of delivery with a receipt. | `add_policy_document` | — | | | | | | | |
| list-my-companies | staff | Which companies am I a member of? | `list_my_companies` | — | | | | | | | |
| list-company-members | sales_manager | Who are the members of our company and what roles do they have? | `list_company_members` | — | | | | | | | |
| get-company-playbook | staff | What are our saved sales targets, product terms and sign-off steps for a sales review? | `get_company_playbook` | — | | | | | | | |
| update-company-playbook | sales_manager | Update our company playbook: set the sales targets to 'Q4 target: 250000 PKR' and the sign-off steps to 'Manager reviews before the order is confirmed.' | `update_company_playbook` | — | | | | | | | |
| get-company-settings | staff | What currency, fiscal year start and sales threshold is our company using? | `get_company_settings` | — | | | | | | | |
| update-company-settings | sales_manager | Change our company settings to use PKR as the currency and start our fiscal year in July. | `update_company_settings` | — | | | | | | | |
| invite-new-member | sales_manager | Invite sara.noor@cedar-grocery.example to join our company as a member. | `invite_member` | — | | | | | | | |
| remove-company-member | sales_manager | Remove ali.raza@cedar-grocery.example from our company. | `remove_member` | — | | | | | | | |
| add-products-to-draft | staff | Add 2 Basmati Rice 5kg and 12 Paper Cups 500ct to my draft order for amina@cedar-grocery.example. | `add_to_draft` | — | | | | | | | |
| view-draft-order | staff | What is currently in my draft order? | `view_draft` | — | | | | | | | |
| clear-draft-order | staff | Discard my current draft order; I don't want to submit it. | `clear_draft` | — | | | | | | | |
| submit-draft-order | staff | My draft order looks right, submit it as a real order now. | `submit_draft` | — | | | | | | | |
| bulk-import-orders-csv | staff | Import this CSV export of orders and label it October restock:<br>external_ref,customer_email,ordered_at,status,product_name,quantity<br>PO-100,amina@cedar-grocery.example,2026-10-20,paid,Basmati Rice 5kg,3 | `bulk_import_orders` | — | | | | | | | |
| check-import-status | staff | Check the status of import 9b2f6f7e-3c1a-4b5d-8e2f-1a2b3c4d5e6f. | `get_import_status` | — | | | | | | | |
| start-sales-report-2025 | sales_manager | My client doesn't support MCP Tasks, so start the 2025 yearly sales report for me. | `start_sales_report` | — | | | | | | | |
| generate-sales-report-task-2026 | sales_manager | Generate the 2026 sales report as an MCP task so I can follow its progress. | `generate_sales_report` | `ui://stockroom/task-status.html` | | | | | | | |
| check-sales-report-status | staff | Check the status of sales report 4f1c2a9b-7d3e-4a5b-9c6d-2e8f0a1b3c4d. | `get_report_status` | — | | | | | | | |
| approve-sales-report | sales_manager | I reviewed the completed sales report 6a2d3e4f-8b9c-4d5e-a6f7-b8c9d0e1f2a3; approve it for publishing. | `approve_report` | — | | | | | | | |

## Summary

| Client | First-pass passes | Final passes | Widgets checked | Notes |
| --- | --- | --- | --- | --- |
| claude.ai | /30 | /30 | | |
| Claude Desktop | /30 | /30 | | |
| ChatGPT | /30 | /30 | | |

Record widget checks per client (OrderForm, OrdersTable, SalesChart, TaskStatus). For a prompt with a widget, the pass needs the widget to render and accept the intended action; for write tools, confirm the confirmation step appears before anything changes. If a prompt fails, retry once, record the first-pass failure, then suggest the smallest tool-description change that would fix it and re-test all 30 prompts in that client.
