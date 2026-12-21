import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../../scripts/migrate";
import { forTenant, withPostgresClient } from "../../src/database";
import {
  countReportOrders,
  createReport,
  markReportFailed,
  openReport,
  readReport,
  readReportPage,
  totalReport,
} from "../../src/report-commands";

/**
 * The sales report's SQL, run against a real PostgreSQL.
 *
 * The Workflow class runs in the Workers runtime, so it is not imported here.
 * What this suite proves is the part a Workflow cannot prove for itself: that
 * each page of a year is read once and totalled exactly, that running the whole
 * thing again replaces the report instead of doubling it, and that a company
 * cannot see or write another company's report. The same helpers are what the
 * Workflow calls, so a change that breaks a retry shows up here.
 */

const execFileAsync = promisify(execFile);
let containerName: string;
let containerId: string | undefined;
let databaseUrl: string;

const ORG = "report-test";
const OTHER_ORG = "report-test-other";
const YEAR = 2025;

/** A page size small enough that the seeded year spans two pages. */
const TEST_PAGE_SIZE = 2;

/** Where a report's helpers run: a tenant transaction on the test database. */
function withTenantDb<T>(
  orgId: string,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  return withPostgresClient(databaseUrl, (client) =>
    forTenant(client, { orgId }, operation),
  );
}

/**
 * The same, connected as the role the Worker uses. That role has no BYPASSRLS,
 * so this is what proves the reports table grants are enough for every
 * statement the Workflow runs.
 */
function withConnectorTenantDb<T>(
  orgId: string,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  return withPostgresClient(databaseUrl, async (client) => {
    await client.query("SET ROLE stockroom_connector");
    return forTenant(client, { orgId }, operation);
  });
}

beforeAll(async () => {
  containerName = `step16-reports-test-${randomUUID().slice(0, 8)}`;
  try {
    const started = await execFileAsync(
      "docker",
      [
        "run",
        "--rm",
        "--detach",
        "--name",
        containerName,
        "--env",
        "POSTGRES_PASSWORD=step16-report-only",
        "--env",
        "POSTGRES_DB=step16_reports",
        "--publish",
        "127.0.0.1::5432",
        // The pgvector image, because the committed migrations create the
        // `vector` type the same way Neon does.
        "pgvector/pgvector:pg17",
      ],
      { timeout: 120_000 },
    );
    containerId = started.stdout.trim();
    const portResult = await execFileAsync("docker", ["port", containerId, "5432/tcp"]);
    const port = portResult.stdout.trim().split(":").at(-1);
    if (!port || !/^\d+$/.test(port)) {
      throw new Error("Docker did not publish a PostgreSQL port.");
    }
    databaseUrl = `postgresql://postgres:step16-report-only@127.0.0.1:${port}/step16_reports`;

    let ready = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        await execFileAsync("docker", [
          "exec",
          containerId,
          "psql",
          "-U",
          "postgres",
          "-d",
          "step16_reports",
          "-c",
          "SELECT 1",
        ]);
        ready = true;
        break;
      } catch {
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      }
    }
    if (!ready) throw new Error("The PostgreSQL test container did not become ready.");

    await applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"));
  } catch (error) {
    throw new Error(
      `Could not start the test-owned PostgreSQL container. Start Docker Desktop and retry npm run test:db. (${String(error)})`,
    );
  }
}, 180_000);

afterAll(async () => {
  if (!containerId) return;
  await execFileAsync("docker", ["stop", containerId], { timeout: 30_000 }).catch(
    () => undefined,
  );
}, 30_000);

/**
 * Four orders: three in the report's year and one in the year before, so a
 * report that ignores the year is caught by its totals.
 *
 * The figures are chosen so every total can be checked by hand:
 * Ada buys 9.00 + 12.00, Bo buys 4.00, and the 2024 order is excluded.
 */
async function seedOrders(): Promise<void> {
  for (const [orgId, customerNames] of [
    [ORG, ["Ada Market", "Bo Deli"]],
    [OTHER_ORG, ["Other Buyer"]],
  ] as const) {
    await withTenantDb(orgId, async (client) => {
      const customers = new Map<string, string>();
      for (const name of customerNames) {
        const { rows } = await client.query<{ customer_id: string }>(
          `INSERT INTO public.customers (org_id, name, email)
           VALUES ($1, $2, $3)
           RETURNING customer_id::text`,
          [orgId, name, `${name.toLowerCase().replace(/\s+/g, ".")}@report.test`],
        );
        customers.set(name, rows[0]!.customer_id);
      }

      const category = await client.query<{ category_id: string }>(
        `INSERT INTO public.categories (org_id, name) VALUES ($1, 'Produce')
         RETURNING category_id::text`,
        [orgId],
      );

      const products = new Map<string, string>();
      for (const [name, price] of [
        ["Apples", "2.00"],
        ["Pears", "3.00"],
      ] as const) {
        const { rows } = await client.query<{ product_id: string }>(
          `INSERT INTO public.products (org_id, category_id, name, current_unit_price)
           VALUES ($1, $2, $3, $4)
           RETURNING product_id::text`,
          [orgId, category.rows[0]!.category_id, name, price],
        );
        products.set(name, rows[0]!.product_id);
      }

      const orders: Array<{
        orderNumber: string;
        customer: string;
        orderedAt: string;
        lines: Array<[string, number, string]>;
      }> = orgId === ORG
        ? [
            {
              orderNumber: "R-1001",
              customer: "Ada Market",
              orderedAt: "2025-01-10",
              lines: [
                ["Apples", 3, "2.00"],
                ["Pears", 1, "3.00"],
              ],
            },
            {
              orderNumber: "R-1002",
              customer: "Bo Deli",
              orderedAt: "2025-02-05",
              lines: [["Apples", 2, "2.00"]],
            },
            {
              orderNumber: "R-1003",
              customer: "Ada Market",
              orderedAt: "2025-02-20",
              lines: [["Pears", 4, "3.00"]],
            },
            {
              orderNumber: "R-0999",
              customer: "Ada Market",
              orderedAt: "2024-12-31",
              lines: [["Apples", 10, "2.00"]],
            },
          ]
        : [
            {
              orderNumber: "O-1",
              customer: "Other Buyer",
              orderedAt: "2025-06-01",
              lines: [["Apples", 1, "2.00"]],
            },
          ];

      for (const order of orders) {
        const header = await client.query<{ order_id: string }>(
          `INSERT INTO public.orders (org_id, customer_id, order_number, ordered_at, status)
           VALUES ($1, $2, $3, $4, 'paid')
           RETURNING order_id::text`,
          [orgId, customers.get(order.customer), order.orderNumber, order.orderedAt],
        );
        for (const [index, [productName, quantity, price]] of order.lines.entries()) {
          await client.query(
            `INSERT INTO public.order_items
               (org_id, order_id, line_number, product_id, quantity, unit_price_at_sale)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              orgId,
              header.rows[0]!.order_id,
              index + 1,
              products.get(productName),
              quantity,
              price,
            ],
          );
        }
      }
    });
  }
}

/**
 * Run the Workflow's steps in order, the way `run()` does.
 *
 * Each helper opens its own tenant transaction, exactly as a step does, so the
 * test cannot accidentally pass by reusing a connection between steps.
 */
async function buildReport(
  orgId: string,
  reportId: string,
  withTenant: <T>(company: string, operation: (client: Client) => Promise<T>) => Promise<T>,
): Promise<{ pageOrders: number[]; summary: Awaited<ReturnType<typeof totalReport>> }> {
  const counted = await withTenant(orgId, (client) =>
    countReportOrders(client, orgId, YEAR),
  );
  const pages = Math.ceil(counted.orders / TEST_PAGE_SIZE);

  let afterOrderId: string | null = null;
  const pageOrders: number[] = [];
  for (let page = 1; page <= pages; page += 1) {
    const read = await withTenant(orgId, (client) =>
      readReportPage(client, {
        orgId,
        reportId,
        year: YEAR,
        page,
        totalPages: pages,
        afterOrderId,
        pageSize: TEST_PAGE_SIZE,
      }),
    );
    pageOrders.push(read.orders);
    if (read.lastOrderId === null || read.orders < TEST_PAGE_SIZE) break;
    afterOrderId = read.lastOrderId;
  }

  const summary = await withTenant(orgId, (client) =>
    totalReport(client, orgId, reportId, YEAR),
  );
  return { pageOrders, summary };
}

/** The rows one report's page totals are made of. */
async function countPartRows(orgId: string, reportId: string): Promise<number> {
  return withTenantDb(orgId, async (client) => {
    const { rows } = await client.query<{ count: number }>(
      `SELECT count(*)::integer AS count
         FROM public.report_part_totals
        WHERE org_id = $1 AND report_id = $2`,
      [orgId, reportId],
    );
    return rows[0]?.count ?? 0;
  });
}

describe("the sales report helpers", () => {
  let reportId: string;

  beforeAll(async () => {
    await seedOrders();
    reportId = randomUUID();
    await withTenantDb(ORG, (client) =>
      createReport(client, ORG, {
        reportId,
        requestedBy: "user-who-asked",
        year: YEAR,
      }),
    );
  });

  it("sums one year into months, products and customers", async () => {
    const opened = await withTenantDb(ORG, (client) =>
      openReport(client, ORG, reportId, YEAR),
    );
    expect(opened).toEqual({ status: "running", year: YEAR });

    const built = await buildReport(ORG, reportId, withTenantDb);

    // Two pages of two and one order: the page cursor carried the boundary.
    expect(built.pageOrders).toEqual([2, 1]);
    expect(built.summary.status).toBe("awaiting_approval");

    const summary = built.summary.summary;
    expect(summary.year).toBe(YEAR);
    expect(summary.pages).toBe(2);
    // The 2024 order is not in the year, so it is not in the figures.
    expect(summary.totals).toEqual({ revenue: "25.00", units: "10", orders: 3 });
    expect(summary.months).toEqual([
      { month: "2025-01", revenue: "9.00", units: "4", orders: 1 },
      { month: "2025-02", revenue: "16.00", units: "6", orders: 2 },
    ]);
    expect(summary.products).toEqual([
      { name: "Pears", revenue: "15.00", units: "5", orders: 2 },
      { name: "Apples", revenue: "10.00", units: "5", orders: 2 },
    ]);
    expect(summary.customers).toEqual([
      { name: "Ada Market", revenue: "21.00", units: "8", orders: 2 },
      { name: "Bo Deli", revenue: "4.00", units: "2", orders: 1 },
    ]);

    // 6 grouped rows for the first page and 3 for the second.
    await expect(countPartRows(ORG, reportId)).resolves.toBe(9);

    const stored = await withTenantDb(ORG, (client) =>
      readReport(client, ORG, reportId),
    );
    expect(stored?.status).toBe("awaiting_approval");
    expect(stored?.currentStep).toBe("ready for approval");
    expect(stored?.orderCount).toBe(3);
    expect(stored?.pageCount).toBe(2);
    expect(stored?.pagesDone).toBe(2);
    expect(stored?.requestedBy).toBe("user-who-asked");
  });

  it("replaces the report when the same pages run again", async () => {
    const before = await withTenantDb(ORG, (client) =>
      readReport(client, ORG, reportId),
    );

    const rebuilt = await buildReport(ORG, reportId, withTenantDb);

    // A retried page deletes its own rows first, so a second pass adds nothing.
    await expect(countPartRows(ORG, reportId)).resolves.toBe(9);
    expect(rebuilt.summary.summary).toEqual(before?.summary);

    const after = await withTenantDb(ORG, (client) =>
      readReport(client, ORG, reportId),
    );
    expect(after?.summary).toEqual(before?.summary);
    expect(after?.status).toBe("awaiting_approval");
  });

  it("refuses to restart a report that was published", async () => {
    const published = randomUUID();
    await withTenantDb(ORG, async (client) => {
      await createReport(client, ORG, {
        reportId: published,
        requestedBy: "user-who-asked",
        year: YEAR,
      });
      await openReport(client, ORG, published, YEAR);
      await client.query(
        `UPDATE public.reports
            SET status = 'published', summary = '{"marker": true}'::jsonb
          WHERE org_id = $1 AND report_id = $2`,
        [ORG, published],
      );
    });

    await expect(
      withTenantDb(ORG, (client) => openReport(client, ORG, published, YEAR)),
    ).resolves.toEqual({ status: "published", year: YEAR });

    const total = await withTenantDb(ORG, (client) =>
      totalReport(client, ORG, published, YEAR),
    );
    expect(total.status).toBe("published");

    const stored = await withTenantDb(ORG, (client) =>
      readReport(client, ORG, published),
    );
    // The published report keeps the summary it went out with.
    expect(stored?.summary).toEqual({ marker: true });
    await expect(countPartRows(ORG, published)).resolves.toBe(0);
  });

  it("records a failure without touching a finished report", async () => {
    const running = randomUUID();
    const published = randomUUID();
    await withTenantDb(ORG, async (client) => {
      for (const [report, status] of [
        [running, "running"],
        [published, "published"],
      ] as const) {
        await createReport(client, ORG, {
          reportId: report,
          requestedBy: "user-who-asked",
          year: YEAR,
        });
        await client.query(
          `UPDATE public.reports SET status = $3
            WHERE org_id = $1 AND report_id = $2`,
          [ORG, report, status],
        );
      }
      await markReportFailed(client, ORG, running, "Neon went away.");
      await markReportFailed(client, ORG, published, "Late failure.");
    });

    await expect(
      withTenantDb(ORG, (client) => readReport(client, ORG, running)),
    ).resolves.toMatchObject({ status: "failed", error: "Neon went away." });
    await expect(
      withTenantDb(ORG, (client) => readReport(client, ORG, published)),
    ).resolves.toMatchObject({ status: "published", error: null });
  });

  it("hides a report from another company and refuses to write into it", async () => {
    await expect(
      withTenantDb(OTHER_ORG, (client) => readReport(client, OTHER_ORG, reportId)),
    ).resolves.toBeNull();

    // A run carrying the wrong company cannot fill another company's report:
    // the cursor sees none of those orders and the insert has no report row.
    await expect(
      withTenantDb(OTHER_ORG, (client) =>
        readReportPage(client, {
          orgId: OTHER_ORG,
          reportId,
          year: YEAR,
          page: 1,
          totalPages: 1,
          afterOrderId: null,
          pageSize: TEST_PAGE_SIZE,
        }),
      ),
    ).rejects.toThrow();

    await expect(countPartRows(ORG, reportId)).resolves.toBe(9);
  });
});

describe("the report helpers as the Worker's role", () => {
  it("builds the whole report with the connector's grants alone", async () => {
    const reportId = randomUUID();
    await withConnectorTenantDb(ORG, (client) =>
      createReport(client, ORG, {
        reportId,
        requestedBy: "connector-user",
        year: YEAR,
      }),
    );

    const built = await buildReport(ORG, reportId, withConnectorTenantDb);

    expect(built.summary.status).toBe("awaiting_approval");
    expect(built.summary.summary.totals).toEqual({
      revenue: "25.00",
      units: "10",
      orders: 3,
    });
    // Deleting a page's rows before rewriting them is the one grant that is easy
    // to forget; a missing DELETE would have failed inside the page step.
    await expect(countPartRows(ORG, reportId)).resolves.toBe(9);
  });
});
