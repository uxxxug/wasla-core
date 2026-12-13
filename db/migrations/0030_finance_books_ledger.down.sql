-- WASLA CORE — migration 0030 down: drop the finance books ledger.
-- Drops exactly what 0030 added. The wallet ledger (ledger_*) is untouched.
-- Irreversible for any data posted into the books: run only on a database
-- whose books are empty or disposable (CI, a fresh environment).

BEGIN;

DROP TABLE IF EXISTS finance_journal_line;
DROP TABLE IF EXISTS finance_journal;
DROP TABLE IF EXISTS finance_account;

DROP FUNCTION IF EXISTS finance_journal_reversal_mirrors();
DROP FUNCTION IF EXISTS finance_journal_is_balanced();
DROP FUNCTION IF EXISTS finance_journal_line_agrees();
DROP FUNCTION IF EXISTS finance_journal_reversal_target();
DROP FUNCTION IF EXISTS finance_journal_chain();
DROP FUNCTION IF EXISTS finance_is_append_only();

DELETE FROM schema_migrations WHERE version = '0030_finance_books_ledger';

COMMIT;
