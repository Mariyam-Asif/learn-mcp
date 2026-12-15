import type { Client } from "pg";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "sales_by_city",
  "average_order_value",
  "order_count_by_status",
  "repeat_customers",
  "units_sold_by_product",
  "largest_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];
export type QuestionParams = { year?: number; limit: number };
export type BusinessRow = { label: string; value: string; detail: string | null };

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

/** The fixed question behind each summary grouping, so both tools share SQL. */
export const SUMMARY_QUESTIONS: Record<SummaryGroup, BusinessQuestion> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "top_customers",
};

export type SchemaTable = {
  schema: string;
  table: string;
  columns: Array<{ name: string; type: string; nullable: boolean }>;
  primaryKey: string[];
  foreignKeys: Array<{
    columns: string[];
    references: string;
    referencedColumns: string[];
  }>;
};

type QuestionSql = { flat: string; normalized: string };

const flatCte = `WITH sales AS (
  SELECT f.org_id, f.order_number, f.order_date, f.customer_name,
         f.customer_email, f.customer_city,
         btrim(item.product_name) AS product_name,
         btrim(item.category_name) AS category_name,
         btrim(item.quantity)::integer AS quantity,
         btrim(item.unit_price)::numeric(12, 2) AS unit_price,
         'paid'::text AS status
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product_name, ';'),
    string_to_array(f.category_name, ';'),
    string_to_array(f.quantity, ';'),
    string_to_array(f.unit_price, ';')
  ) AS item(product_name, category_name, quantity, unit_price)
  WHERE f.org_id = $1
    AND ($2::integer IS NULL OR extract(year FROM f.order_date)::integer = $2)
)`;

const normalizedCte = `WITH sales AS (
  SELECT orders.org_id, orders.order_number,
         orders.ordered_at AS order_date,
         customers.name AS customer_name, customers.email AS customer_email,
         customers.city AS customer_city,
         products.name AS product_name, categories.name AS category_name,
         order_items.quantity, order_items.unit_price_at_sale AS unit_price,
         orders.status
  FROM public.orders
  JOIN public.customers
    ON (customers.org_id, customers.customer_id) = (orders.org_id, orders.customer_id)
  JOIN public.order_items
    ON (order_items.org_id, order_items.order_id) = (orders.org_id, orders.order_id)
  JOIN public.products
    ON (products.org_id, products.product_id) = (order_items.org_id, order_items.product_id)
  JOIN public.categories
    ON (categories.org_id, categories.category_id) = (products.org_id, products.category_id)
  WHERE orders.org_id = $1
    AND ($2::integer IS NULL OR extract(year FROM orders.ordered_at)::integer = $2)
)`;

const questionSql: Record<BusinessQuestion, QuestionSql> = {
  monthly_revenue: {
    flat: `${flatCte}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             count(DISTINCT order_number)::text AS detail
      FROM sales GROUP BY 1 ORDER BY 1 LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             count(DISTINCT order_number)::text AS detail
      FROM sales GROUP BY 1 ORDER BY 1 LIMIT $3`,
  },
  top_products: {
    flat: `${flatCte}
      SELECT product_name AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             sum(quantity)::bigint::text AS detail
      FROM sales GROUP BY product_name
      ORDER BY sum(quantity * unit_price) DESC, product_name ASC LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT product_name AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             sum(quantity)::bigint::text AS detail
      FROM sales GROUP BY product_name
      ORDER BY sum(quantity * unit_price) DESC, product_name ASC LIMIT $3`,
  },
  top_customers: {
    flat: `${flatCte}
      SELECT customer_name AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             customer_email AS detail
      FROM sales GROUP BY customer_email, customer_name
      ORDER BY sum(quantity * unit_price) DESC, customer_name ASC LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT customer_name AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             customer_email AS detail
      FROM sales GROUP BY customer_email, customer_name
      ORDER BY sum(quantity * unit_price) DESC, customer_name ASC LIMIT $3`,
  },
  revenue_by_category: {
    flat: `${flatCte}
      SELECT category_name AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             count(DISTINCT product_name)::text AS detail
      FROM sales GROUP BY category_name
      ORDER BY sum(quantity * unit_price) DESC, category_name ASC LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT category_name AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             count(DISTINCT product_name)::text AS detail
      FROM sales GROUP BY category_name
      ORDER BY sum(quantity * unit_price) DESC, category_name ASC LIMIT $3`,
  },
  sales_by_city: {
    flat: `${flatCte}
      SELECT customer_city AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             count(DISTINCT customer_email)::text AS detail
      FROM sales GROUP BY customer_city
      ORDER BY sum(quantity * unit_price) DESC, customer_city ASC LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT customer_city AS label,
             sum(quantity * unit_price)::numeric(14, 2)::text AS value,
             count(DISTINCT customer_email)::text AS detail
      FROM sales GROUP BY customer_city
      ORDER BY sum(quantity * unit_price) DESC, customer_city ASC LIMIT $3`,
  },
  average_order_value: {
    flat: `${flatCte}, order_totals AS (
      SELECT order_number, sum(quantity * unit_price) AS total
      FROM sales GROUP BY order_number
    )
    SELECT 'all_orders'::text AS label,
           coalesce(avg(total), 0)::numeric(14, 2)::text AS value,
           count(*)::text AS detail
    FROM order_totals LIMIT $3`,
    normalized: `${normalizedCte}, order_totals AS (
      SELECT order_number, sum(quantity * unit_price) AS total
      FROM sales GROUP BY order_number
    )
    SELECT 'all_orders'::text AS label,
           coalesce(avg(total), 0)::numeric(14, 2)::text AS value,
           count(*)::text AS detail
    FROM order_totals LIMIT $3`,
  },
  order_count_by_status: {
    flat: `${flatCte}
      SELECT status AS label, count(DISTINCT order_number)::text AS value,
             NULL::text AS detail
      FROM sales GROUP BY status ORDER BY status LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT status AS label, count(DISTINCT order_number)::text AS value,
             NULL::text AS detail
      FROM sales GROUP BY status ORDER BY status LIMIT $3`,
  },
  repeat_customers: {
    flat: `${flatCte}
      SELECT customer_name AS label,
             count(DISTINCT order_number)::text AS value,
             customer_email AS detail
      FROM sales GROUP BY customer_email, customer_name
      HAVING count(DISTINCT order_number) > 1
      ORDER BY count(DISTINCT order_number) DESC, customer_name ASC LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT customer_name AS label,
             count(DISTINCT order_number)::text AS value,
             customer_email AS detail
      FROM sales GROUP BY customer_email, customer_name
      HAVING count(DISTINCT order_number) > 1
      ORDER BY count(DISTINCT order_number) DESC, customer_name ASC LIMIT $3`,
  },
  units_sold_by_product: {
    flat: `${flatCte}
      SELECT product_name AS label,
             sum(quantity)::bigint::text AS value,
             sum(quantity * unit_price)::numeric(14, 2)::text AS detail
      FROM sales GROUP BY product_name
      ORDER BY sum(quantity) DESC, product_name ASC LIMIT $3`,
    normalized: `${normalizedCte}
      SELECT product_name AS label,
             sum(quantity)::bigint::text AS value,
             sum(quantity * unit_price)::numeric(14, 2)::text AS detail
      FROM sales GROUP BY product_name
      ORDER BY sum(quantity) DESC, product_name ASC LIMIT $3`,
  },
  largest_orders: {
    flat: `${flatCte}, order_totals AS (
      SELECT order_number, max(order_date) AS order_date,
             max(customer_name) AS customer_name,
             sum(quantity * unit_price) AS total
      FROM sales GROUP BY order_number
    )
    SELECT order_number AS label,
           total::numeric(14, 2)::text AS value,
           to_char(order_date, 'YYYY-MM-DD') || ' | ' || customer_name AS detail
    FROM order_totals ORDER BY total DESC, order_number ASC LIMIT $3`,
    normalized: `${normalizedCte}, order_totals AS (
      SELECT order_number, max(order_date) AS order_date,
             max(customer_name) AS customer_name,
             sum(quantity * unit_price) AS total
      FROM sales GROUP BY order_number
    )
    SELECT order_number AS label,
           total::numeric(14, 2)::text AS value,
           to_char(order_date, 'YYYY-MM-DD') || ' | ' || customer_name AS detail
    FROM order_totals ORDER BY total DESC, order_number ASC LIMIT $3`,
  },
};

export async function answerBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  params: QuestionParams,
  source: "flat" | "normalized" = "normalized",
): Promise<BusinessRow[]> {
  const sql = questionSql[question][source];
  const result = await client.query<BusinessRow>(sql, [orgId, params.year ?? null, params.limit]);
  return result.rows;
}

export async function compareBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  params: QuestionParams,
) {
  const flatRows = await answerBusinessQuestion(client, orgId, question, params, "flat");
  const normalizedRows = await answerBusinessQuestion(client, orgId, question, params, "normalized");
  const sourceStats = await client.query<{ source_rows: number; atomic_lines: number; multi_value_rows: number }>(
    `SELECT count(*)::integer AS source_rows,
            coalesce(sum(cardinality(string_to_array(product_name, ';'))), 0)::integer AS atomic_lines,
            count(*) FILTER (WHERE product_name LIKE '%;%')::integer AS multi_value_rows
     FROM staging.flat_sales
     WHERE org_id = $1 AND ($2::integer IS NULL OR extract(year FROM order_date)::integer = $2)`,
    [orgId, params.year ?? null],
  );
  const normalizedStats = await client.query<{ normalized_lines: number }>(
    `SELECT count(*)::integer AS normalized_lines
     FROM public.orders
     JOIN public.order_items
       ON (order_items.org_id, order_items.order_id) = (orders.org_id, orders.order_id)
     WHERE orders.org_id = $1
       AND ($2::integer IS NULL OR extract(year FROM orders.ordered_at)::integer = $2)`,
    [orgId, params.year ?? null],
  );

  const flatByKey = new Map(flatRows.map((row) => [`${row.label}\u0000${row.detail ?? ""}`, row]));
  const normalizedByKey = new Map(normalizedRows.map((row) => [`${row.label}\u0000${row.detail ?? ""}`, row]));
  const keys = new Set([...flatByKey.keys(), ...normalizedByKey.keys()]);
  const differences = [...keys].flatMap((key) => {
    const flat = flatByKey.get(key);
    const normalized = normalizedByKey.get(key);
    if (flat?.value === normalized?.value) return [];
    return [{
      label: flat?.label ?? normalized?.label ?? "Unknown row",
      detail: flat?.detail ?? normalized?.detail ?? null,
      flatValue: flat?.value ?? null,
      normalizedValue: normalized?.value ?? null,
    }];
  });

  return {
    question,
    matches: differences.length === 0,
    flatRows,
    normalizedRows,
    differences,
    anomalies: {
      flatSourceRows: sourceStats.rows[0]?.source_rows ?? 0,
      flatAtomicLines: sourceStats.rows[0]?.atomic_lines ?? 0,
      rowsWithMultipleValues: sourceStats.rows[0]?.multi_value_rows ?? 0,
      normalizedLines: normalizedStats.rows[0]?.normalized_lines ?? 0,
    },
  };
}

export async function describeSalesSchema(client: Client): Promise<SchemaTable[]> {
  const tableRows = await client.query<{ schema_name: string; table_name: string }>(
    `SELECT table_schema AS schema_name, table_name
     FROM information_schema.tables
     WHERE table_schema IN ('public', 'staging') AND table_type = 'BASE TABLE'
       AND table_name <> 'schema_migrations'
     ORDER BY table_schema, table_name`,
  );
  const result: SchemaTable[] = [];
  for (const table of tableRows.rows) {
    const [columnRows, keyRows] = await Promise.all([
      client.query<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2
         ORDER BY ordinal_position`,
        [table.schema_name, table.table_name],
      ),
      client.query<{
        constraint_name: string;
        constraint_type: string;
        column_name: string;
        foreign_table_schema: string | null;
        foreign_table_name: string | null;
        foreign_column_name: string | null;
        ordinal_position: number;
      }>(
        `SELECT constraint_row.conname AS constraint_name,
                CASE constraint_row.contype WHEN 'p' THEN 'PRIMARY KEY' ELSE 'FOREIGN KEY' END AS constraint_type,
                source_column.attname AS column_name,
                foreign_schema.nspname AS foreign_table_schema,
                foreign_table.relname AS foreign_table_name,
                foreign_column.attname AS foreign_column_name,
                source_key.ordinality AS ordinal_position
         FROM pg_constraint constraint_row
         JOIN pg_class source_table ON source_table.oid = constraint_row.conrelid
         JOIN pg_namespace source_schema ON source_schema.oid = source_table.relnamespace
         JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY AS source_key(attnum, ordinality) ON true
         JOIN pg_attribute source_column
           ON source_column.attrelid = source_table.oid AND source_column.attnum = source_key.attnum
         LEFT JOIN pg_class foreign_table ON foreign_table.oid = constraint_row.confrelid
         LEFT JOIN pg_namespace foreign_schema ON foreign_schema.oid = foreign_table.relnamespace
         LEFT JOIN LATERAL unnest(constraint_row.confkey) WITH ORDINALITY AS foreign_key(attnum, ordinality)
           ON foreign_key.ordinality = source_key.ordinality
         LEFT JOIN pg_attribute foreign_column
           ON foreign_column.attrelid = foreign_table.oid AND foreign_column.attnum = foreign_key.attnum
         WHERE source_schema.nspname = $1 AND source_table.relname = $2
           AND constraint_row.contype IN ('p', 'f')
         ORDER BY constraint_row.conname, source_key.ordinality`,
        [table.schema_name, table.table_name],
      ),
    ]);
    const primaryKeys = new Map<string, string[]>();
    const foreignKeys = new Map<string, { columns: string[]; references: string; referencedColumns: string[] }>();
    for (const key of keyRows.rows) {
      if (key.constraint_type === "PRIMARY KEY") {
        const columns = primaryKeys.get(key.constraint_name) ?? [];
        columns.push(key.column_name);
        primaryKeys.set(key.constraint_name, columns);
      } else {
        const foreignKey = foreignKeys.get(key.constraint_name) ?? {
          columns: [],
          references: `${key.foreign_table_schema}.${key.foreign_table_name}`,
          referencedColumns: [],
        };
        foreignKey.columns.push(key.column_name);
        if (key.foreign_column_name) foreignKey.referencedColumns.push(key.foreign_column_name);
        foreignKeys.set(key.constraint_name, foreignKey);
      }
    }
    result.push({
      schema: table.schema_name,
      table: table.table_name,
      columns: columnRows.rows.map((column) => ({
        name: column.column_name,
        type: column.data_type,
        nullable: column.is_nullable === "YES",
      })),
      primaryKey: [...primaryKeys.values()].flat(),
      foreignKeys: [...foreignKeys.values()],
    });
  }
  return result;
}
