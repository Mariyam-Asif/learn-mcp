import { withPostgresClient } from "../src/database";
import { readDatabaseUrl } from "./migrate";

// Operator check for the role the Worker uses. It prints attributes and
// privilege booleans only, never the connection string or a password.
const connectionString = await readDatabaseUrl();

const report = await withPostgresClient(connectionString, async (client) => {
  const connected = await client.query<{ current_user: string }>(
    "SELECT current_user",
  );

  const role = await client.query<{
    rolcanlogin: boolean;
    rolbypassrls: boolean;
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
  }>(
    `SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
     FROM pg_roles
     WHERE rolname = 'stockroom_connector'`,
  );

  if (role.rowCount === 0) {
    throw new Error(
      "Role stockroom_connector does not exist. Apply migration 007_connector_role.sql first, then tenant isolation migration 008.",
    );
  }

  const memberships = await client.query<{ role: string }>(
    `SELECT granted.rolname AS role
     FROM pg_auth_members membership
     JOIN pg_roles granted ON granted.oid = membership.roleid
     JOIN pg_roles member ON member.oid = membership.member
     WHERE member.rolname = 'stockroom_connector'
     ORDER BY granted.rolname`,
  );

  const privileges = await client.query<{
    can_create_in_public: boolean;
    can_truncate_orders: boolean;
    can_select_orders: boolean;
    can_insert_orders: boolean;
    can_read_migrations: boolean;
    can_read_flat_sales: boolean;
    can_read_unsafe_views: boolean;
    can_execute_security_definer: boolean;
  }>(
    `SELECT
       has_schema_privilege('stockroom_connector', 'public', 'CREATE') AS can_create_in_public,
       has_table_privilege('stockroom_connector', 'public.orders', 'TRUNCATE') AS can_truncate_orders,
       has_table_privilege('stockroom_connector', 'public.orders', 'SELECT') AS can_select_orders,
       has_table_privilege('stockroom_connector', 'public.orders', 'INSERT') AS can_insert_orders,
       has_table_privilege('stockroom_connector', 'public.schema_migrations', 'SELECT') AS can_read_migrations,
       has_table_privilege('stockroom_connector', 'staging.flat_sales', 'SELECT') AS can_read_flat_sales,
       EXISTS (
         SELECT 1 FROM pg_class relation
         JOIN pg_namespace ns ON ns.oid = relation.relnamespace
         WHERE ns.nspname IN ('public', 'staging')
           AND relation.relkind IN ('v', 'm')
           AND (relation.relkind = 'm' OR NOT ('security_invoker=true' = ANY(coalesce(relation.reloptions, ARRAY[]::text[]))))
           AND has_table_privilege('stockroom_connector', relation.oid, 'SELECT')
       ) AS can_read_unsafe_views,
       EXISTS (
         SELECT 1 FROM pg_proc proc
         JOIN pg_namespace ns ON ns.oid = proc.pronamespace
         WHERE ns.nspname IN ('public', 'staging') AND proc.prosecdef
           AND has_function_privilege('stockroom_connector', proc.oid, 'EXECUTE')
       ) AS can_execute_security_definer`,
  );

  return {
    connectedAs: connected.rows[0]!.current_user,
    role: role.rows[0]!,
    memberships: memberships.rows.map((row) => row.role),
    privileges: privileges.rows[0]!,
  };
});

const { connectedAs, role, memberships, privileges } = report;

console.log(`connected as: ${connectedAs}`);
console.log(
  `stockroom_connector: login=${role.rolcanlogin} bypassrls=${role.rolbypassrls} ` +
    `superuser=${role.rolsuper} createdb=${role.rolcreatedb} createrole=${role.rolcreaterole}`,
);
console.log(`memberships: ${memberships.length === 0 ? "none" : memberships.join(", ")}`);
console.log(
  `public CREATE=${privileges.can_create_in_public} ` +
    `orders TRUNCATE=${privileges.can_truncate_orders} ` +
    `SELECT=${privileges.can_select_orders} INSERT=${privileges.can_insert_orders} ` +
    `schema_migrations SELECT=${privileges.can_read_migrations} ` +
    `staging.flat_sales SELECT=${privileges.can_read_flat_sales} ` +
    `unsafe views SELECT=${privileges.can_read_unsafe_views} ` +
    `SECURITY DEFINER EXECUTE=${privileges.can_execute_security_definer}`,
);

const problems = [
  role.rolbypassrls && "stockroom_connector has BYPASSRLS",
  role.rolsuper && "stockroom_connector is a superuser",
  role.rolcreatedb && "stockroom_connector can create databases",
  role.rolcreaterole && "stockroom_connector can create roles",
  memberships.length > 0 && "stockroom_connector has role memberships",
  privileges.can_create_in_public && "stockroom_connector can create objects in public",
  privileges.can_truncate_orders && "stockroom_connector can truncate orders",
  privileges.can_read_migrations && "stockroom_connector can read schema_migrations",
  !privileges.can_select_orders && "stockroom_connector cannot select orders",
  !privileges.can_insert_orders && "stockroom_connector cannot insert orders",
  !privileges.can_read_flat_sales && "stockroom_connector cannot read staging.flat_sales",
  privileges.can_read_unsafe_views && "stockroom_connector can read an unsafe view or materialized view",
  privileges.can_execute_security_definer && "stockroom_connector can execute a SECURITY DEFINER function",
].filter((problem): problem is string => Boolean(problem));

if (problems.length > 0) {
  console.error(`Connector role check failed:\n- ${problems.join("\n- ")}`);
  process.exitCode = 1;
}
