-- The Worker connects as stockroom_connector through Hyperdrive. Create it in
-- SQL, not in the Neon Console or API: those roles join neon_superuser and
-- inherit BYPASSRLS, which would skip every row-level security policy. The
-- owner role keeps running migrations and operator scripts.
--
-- No password is set here. A password in a migration would live in Git, the
-- migration history and query logs. Set the first password once with a
-- throwaway value, then reset it in the Neon Console so the real credential is
-- stored only as a SCRAM verifier. psql is preferred because it keeps the
-- throwaway value out of the SQL Editor history; the editor also works because
-- the value is replaced immediately.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      LOGIN
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    -- Neon roles are shared by every database on a branch. The connector role
    -- may already have been created by this migration in the shared database;
    -- the branch owner cannot ALTER ROLE ... NOSUPERUSER on Neon, even when the
    -- role is already non-superuser. Verify the security-critical attributes
    -- instead of trying to change a role that is already configured.
    IF EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = 'stockroom_connector'
        AND (rolsuper OR rolbypassrls OR NOT rolcanlogin)
    ) THEN
      RAISE EXCEPTION
        'stockroom_connector must be a login role without SUPERUSER or BYPASSRLS';
    END IF;
  END IF;
END
$$;

-- A SQL-created role does not join neon_superuser, and the project owner does
-- not hold ADMIN OPTION on that role, so it cannot revoke a membership it never
-- granted. The test in test/database/migrations.node.test.ts asserts that the
-- connector has no role memberships at all, so a manual grant is caught there.

-- The connector may connect, but not create databases, schemas or temporary
-- objects.
DO $$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM stockroom_connector', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_connector', current_database());
END
$$;

REVOKE ALL ON SCHEMA public, staging FROM stockroom_connector;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- Start from no table rights, then grant only the business rows the server
-- needs. TRUNCATE, REFERENCES, TRIGGER, CREATE and DROP are never granted.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM stockroom_connector;
REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_connector;
GRANT SELECT ON staging.flat_sales TO stockroom_connector;

-- Identity columns draw from sequences, so the connector needs USAGE and
-- SELECT on them. It gets no rights on public.schema_migrations.
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM stockroom_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO stockroom_connector;
