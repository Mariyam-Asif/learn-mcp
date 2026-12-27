# Live cross-tenant check results

- Run at: 2026-12-27T08:52:49.735Z
- Environment: staging
- Deployed server: https://learn-mcp-step-18-staging.mariyam-dev.workers.dev/mcp
- Test users: Company A (seed data) (admin, read-only token) and Company B (empty) (member, read-only token), signed in only through short-lived tokens minted from the deployed D1 signing key. Tokens and secrets are not written here.
- Result: 6/6 checks passed, 0 failure(s).

| Check | Result | Detail |
| --- | --- | --- |
| Unauthenticated request is refused | PASS | HTTP 401 |
| Company A sees its own 2025 revenue and orders | PASS | 2025 revenue total=7589.95, orders=23 |
| Company B sees zero rows, no tool errors and no Company A markers | PASS | summary rows=0, answer rows=0, orders=0, leaked markers=none |
| Company B receives clear empty-result messages | PASS | all three empty-result messages present |
| Company B member is refused the admin-only member list | PASS | HTTP 403, isError=true, text="{"error":"insufficient_scope","error_description":"Insufficient scope"}" |
| Injected orgId argument is rejected | PASS | isError=true, text="Input validation error: Invalid arguments for tool get_sales_summary: Unrecognized key: "orgId"" |

This report is the deployed half of the cross-tenant suite. The local Worker and Postgres cross-tenant suites remain in `test/tenancy/` and run on every push.
