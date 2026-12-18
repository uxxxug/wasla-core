-- Rollback for 0033. Removes the TRUNCATE guards; the row-level guards are
-- untouched. Rolling back re-opens F-17c.
BEGIN;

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
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', tbl || '_no_truncate', target_schema, tbl);
  END LOOP;
END
$migration$;

DROP FUNCTION IF EXISTS refuse_truncate();

DELETE FROM schema_migrations WHERE version = '0033_append_only_refuses_truncate';

COMMIT;
