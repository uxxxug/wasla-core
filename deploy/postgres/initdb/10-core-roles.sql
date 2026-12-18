-- CORE database roles: the migration owner and the runtime role are not the
-- cluster superuser (audit F-17, measured 2026-12-16).
--
-- Why: the postgres image creates POSTGRES_USER as a SUPERUSER, and until this
-- file the API and the relay connected as that user. A superuser can run
-- `SET session_replication_role = replica`, which silences every append-only
-- trigger, and `ALTER TABLE ... DISABLE TRIGGER`. A table owner can do the
-- second too. So the role the network-facing processes use must be neither.
--
--   wasla_core_owner  NOSUPERUSER, owns the database, the public schema and
--                     every CORE object. Used by the one-shot `migrate` job
--                     only. It can still disable its own triggers: that is the
--                     owner boundary PostgreSQL draws and nothing here hides it.
--   wasla_core_app    NOSUPERUSER, owns nothing. SELECT/INSERT/UPDATE/DELETE on
--                     tables and USAGE/SELECT on sequences — no TRUNCATE, no
--                     TRIGGER, no REFERENCES, no sequence UPDATE (setval), no
--                     CREATE on the schema. NOBYPASSRLS since RLS batch 1
--                     (migration 0035): row-level policies hold it like any
--                     other role. `idempotency_key` admits only the rows of the
--                     principal set in `wasla.principal` for the transaction;
--                     every other table with RLS has a transitional policy that
--                     admits this role by name until its own batch. Until 0035
--                     it was BYPASSRLS, which made the policy-less
--                     deny-by-default of 0006 deny nobody who connects. Used by
--                     the API and the relay.
--
-- Order on an existing host: migrate to 0035 first, then re-run this file.
-- The other order would leave this role facing policy-less tables, and every
-- request would fail closed until the migration ran. The `$order$` block below
-- refuses that order: a database that holds CORE migrations but not
-- 0035_rls_principal_batch1 stops this file before any role is touched (review
-- on #171). The check lives here and not in `scripts/db-migrate.mjs`, because
-- the wrong order is this file running first, before the migrator has a say. An
-- empty database (the image's first start) has no migrations and passes; the
-- migrate job then applies 0035 with the role already NOBYPASSRLS.
--
-- Run automatically by the postgres image on an EMPTY data directory
-- (/docker-entrypoint-initdb.d, as POSTGRES_USER, connected to POSTGRES_DB);
-- 20-core-role-passwords.sh then sets the two passwords from the environment.
-- On an existing host run it once by hand as the superuser, connected to the
-- CORE database, then set the passwords (docs/hosting-readiness.md D-4b). It is
-- idempotent, and it moves objects the superuser already owns to
-- wasla_core_owner. No password appears in this file.
\set ON_ERROR_STOP on

DO $order$
DECLARE
  migrated boolean;
  has_0035 boolean;
BEGIN
  -- Dynamic, because a static query naming the ledger fails on an empty
  -- database, where the ledger does not exist yet.
  IF to_regclass('public.schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.schema_migrations),
                  EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = $1)'
     INTO migrated, has_0035
    USING '0035_rls_principal_batch1';
  IF migrated AND NOT has_0035 THEN
    RAISE EXCEPTION 'CORE is migrated, but not to 0035_rls_principal_batch1: run the migrate job first, then this file (docs/hosting-readiness.md D-4c)'
      USING HINT = 'Without the 0035 policies a NOBYPASSRLS wasla_core_app sees no row of any table with RLS.';
  END IF;
END
$order$;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wasla_core_owner') THEN
    CREATE ROLE wasla_core_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wasla_core_app') THEN
    CREATE ROLE wasla_core_app NOLOGIN;
  END IF;
END
$roles$;

ALTER ROLE wasla_core_owner NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE wasla_core_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

DO $ownership$
DECLARE
  target_schema text := 'public';
  obj record;
BEGIN
  EXECUTE format('ALTER DATABASE %I OWNER TO wasla_core_owner', current_database());
  EXECUTE format('ALTER SCHEMA %I OWNER TO wasla_core_owner', target_schema);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', target_schema);

  -- An existing host migrated as the superuser: hand its objects to the owner.
  -- Extension members are left alone (the extension owns them).
  FOR obj IN
    SELECT c.relname, c.relkind
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target_schema
       AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
       AND pg_get_userbyid(c.relowner) <> 'wasla_core_owner'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %I.%I OWNER TO wasla_core_owner',
      CASE obj.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
      target_schema, obj.relname);
  END LOOP;
  FOR obj IN
    SELECT p.oid::regprocedure AS signature, p.prokind
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = target_schema
       AND pg_get_userbyid(p.proowner) <> 'wasla_core_owner'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO wasla_core_owner',
      CASE obj.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END,
      obj.signature);
  END LOOP;
  FOR obj IN
    SELECT t.typname
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = target_schema
       AND t.typtype IN ('e', 'd', 'c', 'r', 'm')
       AND (t.typrelid = 0 OR (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c')
       AND pg_get_userbyid(t.typowner) <> 'wasla_core_owner'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TYPE %I.%I OWNER TO wasla_core_owner', target_schema, obj.typname);
  END LOOP;

  -- Runtime privileges on what exists now, and on everything the owner creates
  -- later (a new migration needs no GRANT of its own).
  EXECUTE format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO wasla_core_app', current_database());
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO wasla_core_app', target_schema);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM wasla_core_app', target_schema);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO wasla_core_app', target_schema);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM wasla_core_app', target_schema);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO wasla_core_app', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE wasla_core_owner IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO wasla_core_app', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE wasla_core_owner IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO wasla_core_app', target_schema);

  -- The migration ledger is the owner's: the runtime role may read it (the
  -- readiness check counts it) but never write it. A runtime role that could
  -- insert a version would make the next `migrate` skip that migration, and
  -- one that could delete a version would make it re-run (review on #149).
  IF to_regclass(format('%I.schema_migrations', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON %I.schema_migrations FROM wasla_core_app', target_schema);
  END IF;
END
$ownership$;
