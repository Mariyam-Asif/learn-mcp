https://learn-mcp-step-09.mariyamasif.workers.dev/mcp

## Step 09 plan

### What I'm building

Stockroom's staff read long text tables in chat all day, so I'm giving the sales assistant a face: an orders table, a sales chart and an order form as real React screens that appear inside Claude and ChatGPT when someone asks for them.

### How I'll know it's done

- `npm run typecheck` passes for both projects: the Worker's `tsc` pass and the widgets' own DOM/JSX pass.
- `npm run test:worker` passes in full, including the widget unit tests for paging, formatting and error text.
- Each widget builds to a single self-contained `widgets/dist/<name>.html` with its JavaScript and CSS inlined, so a host needs no second request to render it.
- In **Claude**: "Show the 10 most recent orders" renders the table with order number, date, customer, status, line count and total; "Chart monthly sales" renders the SVG chart with an exact values table; the form creates an order only after I press **Create order**.
- In **ChatGPT** (custom MCP server): the same three widgets render and the form submits.
- A bad email or product in the form shows the **server's own message**, not a generic network sentence, in both clients.
- A rejected call is never reported as if Stockroom were unreachable when it answered with a validation message.
- Tenant isolation: no tool or widget takes a company or user ID; a widget's tool call runs on the signed-in connector and re-checks the caller's company, so it can only see the connected company's rows.
- What I'll keep as proof: the passing test output, the deployed version ID, order numbers `SO-2026-0135` and `SO-2026-0136` created from the two clients, and screenshots of each widget rendering in Claude and ChatGPT.
- Grade target: **9.5 out of 10**, but any failed check means not done.

### What the AI may do

- **Without asking:** read files, edit files in this step's folder, build the widgets, run the typecheck and the tests, read only the deployment status.
- **Ask me first:** install or remove a dependency, change a database or its migrations, create a Cloudflare or Neon resource, deploy or publish anything, anything that costs money.
- **Never:** commit or push, show or copy passwords, keys or connection strings, read `.dev.vars`, or touch another step's folder.
- **Stop and tell me if:** a check fails twice in a row, or a change touches sign-in, money or another company's data.

### The plan

1. **Start from step 08, as its own deployment.** Copy the source and config into `step-09-generative-ui-mcp-apps/`, change the Worker name to `learn-mcp-step-09`, and give the step its own D1 database (`learn-mcp-step-09-auth`), KV namespace, Neon branch (`step-09`) and Hyperdrive configurations. Earlier steps stay live and gradable while this one changes, and a queue, database or Hyperdrive mistake cannot reach back into step 08.
2. **Build one widget at a time.** A small Vite project per widget (`vite.widgets.config.ts`, driven by `scripts/build-widgets.ts`) uses `vite-plugin-singlefile` to inline all JavaScript and CSS into `widgets/dist/<name>.html`. The Worker imports that HTML with `?raw` and registers it as a `ui://` resource with the MCP Apps MIME type, `text/html;profile=mcp-app`.
3. **One shared host hook.** `widgets/shared/host.tsx` wraps `useApp` from `@modelcontextprotocol/ext-apps/react`: it opens the connection, copies the host's theme with `useHostStyles`, and keeps the latest tool result and tool input. Every widget starts here, so theming and connection handling are written once.
4. **The orders table.** `list_orders` returns a page of orders plus a cursor. `OrdersTable` renders a semantic `<table>` with a caption and row headers, the status as words plus colour (never colour alone), UTC dates and localised totals. **Load more** calls `list_orders` again through `app.callServerTool`, passing the filters the model used (`toolInput`) plus the cursor, so page two answers the same question. If the host never sends tool input, the button is hidden rather than guessing.
5. **The sales chart.** `SalesChart` draws a small SVG line chart by hand and repeats every value in an accessible table. I chose no chart library: the drawing is a few lines of arithmetic, the bundle stays small, and a learner can read all of it.
6. **The order form.** `open_order_form` is read-only and exists only to render the form; opening a form must never create anything. `create_order` is an **app-only helper** (`_meta.ui.visibility: ["app"]`), so the model cannot call it directly and the write happens only when I press **Create order**. The server looks up the customer by email and each product by exact name inside the caller's company, copies the catalog price into the line, and writes the header and lines in one transaction.
7. **Move the step to the Cloudflare CLI and the Vite plugin.** `cf migrate` converted the Wrangler config into a typed `cloudflare.config.ts`; the Worker then builds with Cloudflare's Vite plugin rather than Wrangler's bundler. The step now uses `cf dev`, `cf deploy` and `cf workers types`, and `wrangler` is gone from `devDependencies`.
8. **Make failure readable.** The form, the table's paging and all three connection states go through one shared `describeCallError` helper, so a host that rejects a tool call cannot hide the server's message.
9. **Test the pieces that can be tested without a host.** Unit tests cover page shape validation, date and total formatting, and the error reader. The Worker suite also covers the tools themselves; the database suite covers the tenant-scoped queries.
10. **Deploy, then test in both clients for real.** Claude and ChatGPT get the deployed `/mcp` URL as a connector, I sign in, choose my company, and run the same three requests in each.

Decisions worth remembering:

- The **write** tool is app-only and the **open** tool is read-only. That split is what makes "review, then submit" true instead of decorative.
- Widgets never fetch the MCP endpoint themselves. The iframe is sandboxed and has no token; the host brokers every call, so the server's sign-in and tenant checks are the only path to data.
- The form is a real `<form>` with `required` fields and a submit button, but the server validates again. Client-side checks are a courtesy, not the control.

### Problems and fixes

1. **"Could not reach Stockroom. Your form is still here; try again." in ChatGPT.** The form reached the catch-all in `OrderForm.tsx`. My first reading was wrong: I started a live log tail, saw no events, and concluded the call never left the widget. The tail was a red herring, because **Workers Logs were not enabled** for the Worker (`cf observability tail` says worker events require them). The real test was the same email in Claude, which returned *"No matching customer was found in this company. Check the email and retry."* So the server was fine and the validation was correct. Claude returns a tool error as a normal result the widget can display; ChatGPT rejected the call instead, and the old catch replaced the reason with a generic sentence. **Fix:** a new `widgets/shared/errors.ts` with `describeCallError`, which reads `Error.message`, `cause`, a protocol error's `data` and `text` content blocks, de-duplicates repeated sentences and caps the text at 300 characters. The form now shows the server's message; the table's paging and all three connection states use the same helper, and each logs the raw error to the console.
2. **The form refused a real-looking order.** Nothing was broken: `create_order` only accepts an existing customer's exact email and an exact catalog product name. My first attempt used an address that was not in the demo data. **Fix:** I used the seeded values (`amina@cedar-grocery.example`, `Organic Apples`) and seeded the company with `npm run seed:demo -- --org-id <company-id>` where it was missing. The messages are deliberately specific, so the next person can act on them.
3. **`cf migrate` refused to run.** It checks that the working tree is clean, and this step is not committed yet. **Fix:** I ran it with `--force`, which skips only that check; nothing was committed or pushed.
4. **The widget HTML was treated as a module, not text.** Wrangler's `Text` rule does not exist under the Vite plugin, so importing `widgets/dist/*.html` failed the build. **Fix:** import it with `?raw`, which also made the old HTML-as-text plugin in the Vitest config unnecessary.
5. **`cf d1 execute` does not exist.** The CLI's D1 query command is `cf d1 query <database-id> --sql "..."`. I used that to read the company ID from the auth database.
6. **A stale widget in both clients after the fix.** The widget HTML ships inside the Worker bundle, so editing `OrderForm.tsx` locally changes nothing live. **Fix:** rebuild and redeploy, then remove and re-add the connector (or start a new chat), because hosts cache the `ui://` resource per connection.
7. **`wrangler` was still a devDependency after the move to `cf`.** Nothing used it. **Fix:** removed it and ran `npm install`, which removed 33 packages. The step now builds exactly one way.
8. **One high-severity npm advisory remained after install.** It is in a transitive package; I did not run `npm audit fix --force`, because that rewrites pinned versions and is not a decision to make silently in a teaching repo.

### Done by hand or skipped

- **By hand:** I stored `BETTER_AUTH_SECRET` with `cf workers secrets update` in my own terminal, so no secret ever entered a chat. I created the D1 database, KV namespace, Neon branch and both Hyperdrive configurations from commands the agent gave me, approving each one, and kept the Hyperdrive connection strings in `.dev.vars` only. I signed up, chose my company in the connector, and ran the demo seed against that company.
- **Skipped on purpose:** Workers Logs are still off, so the live tail cannot help me debug; I used the two clients and their messages instead. There is no chart library and no Wrangler dependency. No code was imported across step folders.
- **Still to do by hand:** the six screenshots are in `screenshots/` (`claude-01` to `claude-03`, `chatgpt-01` to `chatgpt-03`), but the submission checklist expects `claude.png` and `chatgpt.png` in this step's folder, so I need to copy or rename the best two there, cropped of anything private. I have not committed, tagged or pushed; that review and the `step-09-done` tag happen in GitHub Desktop. I re-ran the Worker suite (111 tests) and the typecheck after the error-handling change, but not the database suite, which last passed with 64 tests before it.

## Reflection

- **What I learned:** a widget is a negotiation, not a page; the host decides what a view may do, and a capability such as proxying tool calls is what separates a screenshot from a working screen.
- **What was hard:** a correct server message looked like a network failure in one client, and my first log-based diagnosis was wrong because logging was off; the fix was to compare the same action in two clients and read the code path that turned a rejection into one generic sentence.
- **What I will learn next on my own:** how to detect host capabilities before offering an action, and how to keep a widget usable, not broken, when a client supports rendering but not the call behind it.
