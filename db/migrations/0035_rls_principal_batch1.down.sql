-- WASLA CORE — migration 0035 down: back to policy-less RLS.
--
-- Run 10-core-roles.sql from before RLS batch 1 (BYPASSRLS on wasla_core_app)
-- FIRST, or the runtime role is left facing tables with no policy at all.

BEGIN;

DO $drop$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT c.relname
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND p.polname = 'wasla_core_app_transitional'
  LOOP
    EXECUTE format('DROP POLICY wasla_core_app_transitional ON public.%I', tbl);
  END LOOP;
END
$drop$;

DROP POLICY IF EXISTS idempotency_key_own_caller ON idempotency_key;
ALTER TABLE idempotency_key NO FORCE ROW LEVEL SECURITY;

DELETE FROM schema_migrations WHERE version = '0035_rls_principal_batch1';

COMMIT;
