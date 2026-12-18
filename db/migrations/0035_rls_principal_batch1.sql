-- WASLA CORE — migration 0035: row-level security that names a principal (RLS batch 1)
-- Forward only, additive. No table here is owned by MOVE or MARKET.
-- Rollback: db/migrations/0035_rls_principal_batch1.down.sql
--
-- What was true before this migration (measured on main 631a816a):
--
--   * 0006 and every later migration ENABLE ROW LEVEL SECURITY on CORE tables
--     and create no policy — deny-by-default on paper;
--   * the runtime role `wasla_core_app` is BYPASSRLS
--     (deploy/postgres/initdb/10-core-roles.sql), so for the only role the API
--     and the relay use, no policy has ever been evaluated. Deny-by-default
--     denied nobody who connects.
--
-- What this migration does, so that BYPASSRLS can be taken away:
--
--   1. Batch 1 — `idempotency_key`. Every row belongs to one caller (0025: the
--      authenticated principal id, or 'anonymous'), and every statement CORE
--      runs on it names that caller. It is the smallest table whose rows are
--      owned by a principal and whose every reader is that principal:
--        - FORCE ROW LEVEL SECURITY, so the table owner is held by the policy
--          as well and only a superuser is not;
--        - one policy for every command: the row's `caller` must equal
--          `current_setting('wasla.principal', true)`, which the runtime sets
--          with `set_config(..., true)` (SET LOCAL) inside the statement's own
--          transaction (src/platform/persistence/postgres.ts,
--          PrincipalQueryable). With no setting, the comparison is with NULL
--          or '' and no row matches: fail-closed.
--      Rows recorded before 0025 carry 'unattributed', which no principal is,
--      so they become invisible to every caller — as 0025 already made them
--      unanswerable.
--
--   2. Every other table with RLS enabled and no policy gets one transitional
--      policy, `wasla_core_app_transitional`, that admits the runtime role
--      only (`current_user = 'wasla_core_app'`). That is exactly what
--      BYPASSRLS gave that role, and nothing more: no other role gains a row
--      (the owner owns the tables and is not held by RLS on them unless they
--      are FORCEd; a superuser is never held). The policy names the role in
--      its predicate rather than in `TO`, because on an existing host
--      migrations run before `10-core-roles.sql` creates the role.
--      Each transitional policy is a debt with a name: later batches replace
--      it table by table with a principal policy and FORCE, and
--      tests/rls-principal-batch1.test.ts lists which tables are still on it.
--
-- Order on an existing host: run this migration, then re-run
-- 10-core-roles.sql (which now says NOBYPASSRLS). The other order leaves the
-- runtime role facing policy-less tables and every request fails closed.

BEGIN;

ALTER TABLE idempotency_key FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS idempotency_key_own_caller ON idempotency_key;
CREATE POLICY idempotency_key_own_caller ON idempotency_key
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (caller = current_setting('wasla.principal', true))
  WITH CHECK (caller = current_setting('wasla.principal', true));

COMMENT ON POLICY idempotency_key_own_caller ON idempotency_key IS
  'RLS batch 1 (0035): a caller reads, claims, completes and releases only its own Idempotency-Key records. wasla.principal is set per transaction with set_config(..., true).';

DO $transitional$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p')
       AND c.relrowsecurity
       AND c.relname <> 'idempotency_key'
       AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
     ORDER BY c.relname
  LOOP
    EXECUTE format(
      'CREATE POLICY wasla_core_app_transitional ON public.%I AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (current_user = %L) WITH CHECK (current_user = %L)',
      tbl, 'wasla_core_app', 'wasla_core_app');
    EXECUTE format(
      'COMMENT ON POLICY wasla_core_app_transitional ON public.%I IS %L',
      tbl,
      'Transitional (0035): what BYPASSRLS gave the runtime role, nothing more. Replaced by a principal policy in a later RLS batch.');
  END LOOP;
END
$transitional$;

INSERT INTO schema_migrations (version) VALUES ('0035_rls_principal_batch1')
ON CONFLICT (version) DO NOTHING;

COMMIT;
