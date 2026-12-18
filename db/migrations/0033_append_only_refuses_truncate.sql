-- 0033 — append-only tables refuse TRUNCATE (audit finding F-17c, 2026-12-15).
--
-- Twelve tables refuse UPDATE and/or DELETE with BEFORE ... FOR EACH ROW
-- triggers (audit_entry, ledger_entry, the finance books, plan_grant,
-- reputation_signal, usage_record, account_link, account_link_review_case).
-- TRUNCATE fires no row trigger, so one statement emptied any of them while
-- every row-level guard stayed silent: measured on PostgreSQL 18.7 against
-- `main` ebfad787, `TRUNCATE audit_entry` succeeded with the no-mutation
-- trigger installed.
--
-- One statement-level BEFORE TRUNCATE trigger per table closes that. The
-- function reads no table, so its search_path is pg_catalog alone.
--
-- What this does not close: the table owner (CORE connects as it) can still
-- `ALTER TABLE ... DISABLE TRIGGER`, and a superuser can set
-- session_replication_role = replica. Both are deliberate privileged acts, not
-- a one-statement accident; separating the migration owner from the runtime
-- role is the control for them and is recorded as open work.

BEGIN;

CREATE FUNCTION refuse_truncate() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only and cannot be truncated', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

DO $migration$
DECLARE
  target_schema text := current_schema();
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'audit_entry', 'ledger_entry',
    'finance_account', 'finance_journal', 'finance_journal_line',
    'finance_document', 'finance_provider_event',
    'plan_grant', 'reputation_signal', 'usage_record',
    'account_link', 'account_link_review_case'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION %I.refuse_truncate()',
      tbl || '_no_truncate', target_schema, tbl, target_schema
    );
  END LOOP;
END
$migration$;

INSERT INTO schema_migrations (version) VALUES ('0033_append_only_refuses_truncate')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
