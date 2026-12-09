# Step 07 demo: two companies, one person in both

This is the client demo for the deployed server. It proves, in Claude and
ChatGPT, that:

- each connection speaks for exactly one company, chosen by the person when
  they connect;
- a member can read the company's orders and settings but is refused every
  admin change, while the company's admin can make those changes;
- a person in two companies reconnects, picks the other company, and sees only
  that company's data and settings — on the deployed server, not just locally;
- another company's order cannot be reached from a connection, whatever the
  model is asked;
- each company's queries reach a different Neon database, and the Worker log
  says which one.

Run it against **https://learn-mcp-step-07.mariyamasif.workers.dev**.

Use two demo people and two companies:

| Who | Company | Tier | Role | Client |
| --- | --- | --- | --- | --- |
| Bilal (`bilal@stockroom-demo.example`) | *his own company* (B) | dedicated | admin | Claude |
| Ayesha (`ayesha@stockroom-demo.example`) | *her own company* (A) | shared | admin | ChatGPT |
| Bilal, again | Ayesha's company (A) | shared | member | Claude |

Bilal is the person in two companies. His membership of Ayesha's company is a
normal invitation, so the demo also exercises invitation and acceptance.

> The email addresses are only examples. Use addresses you can type, and write
> the real ones in your `NOTES.md` (not in this file).

## 1. Check the production data plane

**Where:** the Neon Console, project `learn-mcp`, branch **`step-07`**, SQL
Editor. You will run the same two queries against two databases of the branch.

**Query (run on database `neondb`, then again on `stockroom_enterprise`):**

```sql
SELECT to_regclass('public.orders') AS orders,
       to_regclass('public.company_settings') AS settings,
       to_regclass('public.tenants') AS tenants;
SELECT version FROM public.schema_migrations ORDER BY version;
```

**Expected:** three non-null names, and ten rows ending at
`010_company_settings.sql` on both databases. The shared database was already
proven live by the deployed probe (section 12 of `TENANCY.md`). If the
enterprise database is behind, stop here and bring it up to date before going
further.

**If a database is missing migrations**, the supported way to catch up is the
fan-out script, run from `step-07-multi-tenancy` in a **new** Command Prompt
window so the values disappear with the window:

```bat
set "DATABASE_URL=postgresql://neondb_owner:PASSWORD@HOST/neondb?sslmode=require"
set "ENTERPRISE_DATABASE_URL=postgresql://neondb_owner:PASSWORD@HOST/stockroom_enterprise?sslmode=require"
set "MIGRATION_ORG_ID=production-preflight"
npm run migrate:all
```

Both connection strings are the branch's **owner** strings from Neon Console →
**Connect** (role `neondb_owner`, one per database). Do not paste them into a
file that Git tracks. Close the window when the script finishes; it prints
`No pending migrations.` when both ledgers agree.

## 2. Create the two companies

**Where:** the deployed site, in one ordinary browser window.

1. Open `https://learn-mcp-step-07.mariyamasif.workers.dev/sign-in` and create
   Bilal's account. His personal company is created for him and he is its
   admin. **Do this first:** an account created through an invitation skips the
   personal company.
2. Open `/company` and click **Sign out** (the page now names who is signed
   in).
3. Create Ayesha's account the same way. She gets her own company as admin.
4. Still on `/company` as Ayesha, choose **her company**, enter Bilal's email
   and click **Create invitation**. Copy the `/accept-invitation?id=…` link
   shown. No email is sent; this link is the invitation.
5. Sign out, sign in as Bilal, open that link and click **Accept invitation
   with my signed-in account**.

**Expected:** Bilal now belongs to two companies — admin of his own, member of
Ayesha's — and his later connections offer both on the company picker.

**Check (Command Prompt, in `step-07-multi-tenancy`):**

```bat
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization ORDER BY createdAt"
```

**Expected:** two companies. Keep the two ids: Bilal's company is ORGANISATION
B (dedicated) and Ayesha's is ORGANISATION A (shared). Ayesha's has the later
`createdAt`, because her account was created second.

To see the memberships and roles too, open the D1 database's console in the
Cloudflare dashboard (Storage & Databases → D1 → `learn-mcp-step-07-auth` →
Console) and run:

```sql
SELECT u.email, o.name AS company, m.role
FROM "member" m
JOIN "user" u ON u.id = m.userId
JOIN organization o ON o.id = m.organizationId
ORDER BY o.name
```

**Expected:** Bilal's email twice (one `admin`, one `member`) and Ayesha's once
(`admin`). Prompt 1 in Claude reports the same thing from inside the server.

## 3. Give each company orders to look at

The tools read sales data and `create_order` needs customers and products that
already exist, so seed one small order set per company as the owner. This is an
operator task, not a Worker task.

**Where:** Neon Console, branch `step-07`, SQL Editor.

**On database `neondb`** (Ayesha's company, shared). Replace `ORG_A` with her
company id and run the whole block:

```sql
INSERT INTO public.customers (org_id, name, email, city)
VALUES ('ORG_A', 'Karachi Kitchen Supplies', 'orders@karachikitchen.example', 'Karachi')
ON CONFLICT (org_id, email) DO NOTHING;

INSERT INTO public.categories (org_id, name)
VALUES ('ORG_A', 'Kitchenware')
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.products (org_id, category_id, name, current_unit_price)
SELECT 'ORG_A', c.category_id, v.name, v.price
FROM (VALUES ('Steel Mixing Bowl', 24.50::numeric), ('Chef''s Knife', 89.00::numeric)) AS v(name, price)
JOIN public.categories c ON c.org_id = 'ORG_A' AND c.name = 'Kitchenware'
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
SELECT 'ORG_A', c.customer_id, v.order_number, v.ordered_at::date, v.status
FROM (VALUES
  ('NW-1001', '2026-11-02', 'paid'),
  ('NW-1002', '2026-11-18', 'shipped'),
  ('NW-1003', '2026-12-01', 'pending')) AS v(order_number, ordered_at, status)
JOIN public.customers c ON c.org_id = 'ORG_A' AND c.email = 'orders@karachikitchen.example'
ON CONFLICT (org_id, order_number) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
SELECT 'ORG_A', o.order_id, v.line_number, p.product_id, v.quantity, v.unit_price
FROM (VALUES
  ('NW-1001', 1, 'Steel Mixing Bowl', 12, 24.50::numeric),
  ('NW-1001', 2, 'Chef''s Knife', 3, 89.00::numeric),
  ('NW-1002', 1, 'Chef''s Knife', 5, 84.00::numeric),
  ('NW-1003', 1, 'Steel Mixing Bowl', 30, 22.75::numeric)) AS v(order_number, line_number, product_name, quantity, unit_price)
JOIN public.orders o ON o.org_id = 'ORG_A' AND o.order_number = v.order_number
JOIN public.products p ON p.org_id = 'ORG_A' AND p.name = v.product_name
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
```

**On database `stockroom_enterprise`** (Bilal's company, dedicated). Replace
`ORG_B`:

```sql
INSERT INTO public.customers (org_id, name, email, city)
VALUES ('ORG_B', 'Priya Retail', 'priya@priyaretail.example', 'Lahore')
ON CONFLICT (org_id, email) DO NOTHING;

INSERT INTO public.categories (org_id, name)
VALUES ('ORG_B', 'Cookware')
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.products (org_id, category_id, name, current_unit_price)
SELECT 'ORG_B', c.category_id, v.name, v.price
FROM (VALUES ('Cast Iron Skillet', 129.00::numeric), ('Copper Saucepan', 74.50::numeric)) AS v(name, price)
JOIN public.categories c ON c.org_id = 'ORG_B' AND c.name = 'Cookware'
ON CONFLICT (org_id, name) DO NOTHING;

INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
SELECT 'ORG_B', c.customer_id, v.order_number, v.ordered_at::date, v.status
FROM (VALUES
  ('PS-9001', '2026-11-25', 'paid'),
  ('PS-9002', '2026-12-03', 'shipped')) AS v(order_number, ordered_at, status)
JOIN public.customers c ON c.org_id = 'ORG_B' AND c.email = 'priya@priyaretail.example'
ON CONFLICT (org_id, order_number) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
SELECT 'ORG_B', o.order_id, v.line_number, p.product_id, v.quantity, v.unit_price
FROM (VALUES
  ('PS-9001', 1, 'Cast Iron Skillet', 8, 129.00::numeric),
  ('PS-9002', 1, 'Copper Saucepan', 15, 74.50::numeric),
  ('PS-9002', 2, 'Cast Iron Skillet', 4, 126.00::numeric)) AS v(order_number, line_number, product_name, quantity, unit_price)
JOIN public.orders o ON o.org_id = 'ORG_B' AND o.order_number = v.order_number
JOIN public.products p ON p.org_id = 'ORG_B' AND p.name = v.product_name
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
```

**Back on `neondb`**, promote Bilal's company to the enterprise tier. The
router reads this row on every data call; until it exists the company is shared.

```sql
INSERT INTO public.tenants (org_id, tier, database_key)
VALUES ('ORG_B', 'dedicated', 'enterprise')
ON CONFLICT (org_id) DO UPDATE
  SET tier = EXCLUDED.tier, database_key = EXCLUDED.database_key, updated_at = now();
```

**Expected:** each block reports inserted rows; re-running is safe. Company A's
rows exist only in `neondb`, company B's only in `stockroom_enterprise`.

## 4. Start the routing log

**Where:** a second Command Prompt window, in `step-07-multi-tenancy`, left
running behind the clients:

```bat
npx wrangler tail learn-mcp-step-07 --format pretty
```

One `tenant.route` line appears per data call: `orgId`, `tier`,
`databaseKey`, `binding`. Nothing about people or rows is logged.

## 5. Claude as Bilal, in Ayesha's company (shared tier, member)

**Where:** Claude, with the browser still signed in as Bilal from section 2.

1. Settings → **Connectors** → **Add custom connector**. Name it Stockroom
   step 07, URL `https://learn-mcp-step-07.mariyamasif.workers.dev/mcp`.
2. Click **Connect**. Because Bilal is already signed in, the browser moves on
   from the sign-in page to **Which company?**
3. Choose **Ayesha's company** (the picker shows him there as a member) and
   continue; allow the connection.

**Expected:** the picker lists both of Bilal's companies, exactly once each, and
does not loop; the connection lands in Ayesha's company as a member.

**Prompt 1**

```text
Which companies do I belong to, and which one is this connection using?
```

Expected: both companies, with Ayesha's marked as current and his role there
`member`. It says to reconnect to work in the other company, because no tool can
switch it.

**Prompt 2**

```text
List our five most recent orders with their totals and status.
```

Expected: `NW-1001`, `NW-1002`, `NW-1003` only. A `tenant.route` line with
`"tier": "shared"`, `"databaseKey": "shared"`, `"binding": "HYPERDRIVE"`.

**Prompt 3**

```text
Change our currency to GBP and set the large-sale threshold to 5000.
```

Expected: `Forbidden (403): only company admins can change company settings.`
The refusal comes from the server, not from the model. Nothing is written; ask
for the settings again to show they did not change.

**Prompt 4**

```text
Order PS-9001 was placed by Priya Retail last week. Show me it and its lines.
```

Expected: no match — "No orders matched those filters for this company." The
assistant can only list Ayesha's company's orders, and explains it cannot look
up or name another company's order. There is deliberately no order-by-id tool
and no company argument; an order number that exists elsewhere is just a string
that matches nothing here. (The database-level proof that a guessed id returns
zero rows is in the cross-tenant suite, `TENANCY.md` section 12.)

## 6. Claude as Bilal, in his own company (dedicated, admin)

In Claude, remove the connector and add it again (Settings → Connectors →
remove, then add the same URL and **Connect**). Choose **Bilal's company** in
the picker.

The browser must still be signed in as Bilal. Removing the connector in Claude
drops its tokens; signing out of the website does not.

**Prompt 5**

```text
What are our current company settings, and which orders do we have?
```

Expected: default settings (`USD`, fiscal year month 1, threshold `0.00`) —
not Ayesha's company's values — and `PS-9001`, `PS-9002`. The `tenant.route`
line now says `"tier": "dedicated"`, `"databaseKey": "enterprise"`,
`"binding": "HYPERDRIVE_ENTERPRISE"`.

**Prompt 6**

```text
Update our company settings: currency EUR, fiscal year starts in July,
large-sale threshold 7500. Then confirm them.
```

Expected: allowed, and the change is saved for his company. Ask again and the
values come back; the second answer may be `cached: true` and produce no
`tenant.route` line, because settings are cached per company for up to a minute.

**Prompt 7**

```text
Show me order NW-1001 and this company's most recent orders.
```

Expected: `NW-1001` does not exist here; only `PS-9001` and `PS-9002` are
listed. Two companies, two databases, one person.

## 7. ChatGPT as Ayesha, in her company (shared, admin)

**Where:** `/company` → **Sign out**, then sign in as Ayesha. In ChatGPT,
Settings → **Connectors** (custom connectors / Plugins), add the same URL and
connect; the picker offers her one company, and the connection lands there as
admin.

**Prompt 8**

```text
List our recent orders, then show our company settings.
```

Expected: only `NW-1001`–`NW-1003` (never the `PS` orders) and `USD` defaults —
even though Bilal's company just saved `EUR`. Per-company settings did not leak.

**Prompt 9**

```text
Set our currency to PKR and the fiscal year to start in July.
```

Expected: allowed (she is this company's admin) and saved.

## 8. Claude as Bilal, picking both companies in turn

**Where:** `/company` → **Sign out**, then sign in as Bilal again. In Claude,
remove and re-add the connector; this is the loop that often breaks once
deployed.

1. Choose **Ayesha's company** and run prompts 10 and 11.
2. Reconnect and choose **Bilal's company**: settings are `EUR`, orders `PS`.
3. Reconnect and choose Ayesha's company again: `PKR` and `NW`.

**Prompt 10**

```text
What currency are we on, and what are our recent orders?
```

Expected: `PKR` and the July fiscal year — Ayesha's change — and the `NW`
orders only. The connection is now in a different company than the previous
Claude connection, and the token, settings and rows followed the picker.

**Prompt 11**

```text
Change the currency to GBP.
```

Expected: `Forbidden (403)`, because this connection is the member one. Same
person, same browser, different company, different role.

Each connection is independent; the picker is not remembering a stale company
and is not looping.

## 9. Confirm which database served each company

Three independent proofs:

1. **The Worker log.** In the `wrangler tail` window, company A's calls are
   `tier: "shared"`, `databaseKey: "shared"`, `binding: "HYPERDRIVE"`; company
   B's calls are `tier: "dedicated"`, `databaseKey: "enterprise"`,
   `binding: "HYPERDRIVE_ENTERPRISE"`. The line is written by the router, not by
   a tool, and a tool cannot see the tier.
2. **At rest in Neon.** On `neondb`, `SELECT org_id, order_number FROM
   public.orders WHERE org_id IN ('ORG_A', 'ORG_B')` returns only A's orders; on
   `stockroom_enterprise`, the same query returns only B's. `company_settings`
   holds A's `PKR` row in one database and B's `EUR` row in the other.
3. **The registry.** `SELECT * FROM public.tenants` on `neondb` has exactly one
   row — B, `dedicated`/`enterprise`. A has none, and no row means shared.

The settings cache is the one place two calls can differ without a route line:
`get_company_settings` answers from `org:<orgId>:settings` for up to a minute
after a write. Use `list_orders` when you want a routing line.

## 10. Capture the evidence

For the submission, save into this folder:

- `claude.png`: Bilal connected to one company, with the 403 refusal or the
  other company's order not found visible;
- `chatgpt.png`: Ayesha connected to hers, listing only her orders.

Then write in `NOTES.md` the two company names, the two database names, and one
sentence on what the picker proved. Remove the demo data only if you plan to
reuse these identities: the seeded rows are keyed by `org_id`, so
`DELETE FROM public.orders WHERE org_id = 'ORG_A'` and the same for customers,
products, categories and `tenants` on the right database is enough; deleting the
two accounts in D1 removes the companies and their memberships.
