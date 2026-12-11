-- Rollback for migration 0024.
--
-- Provider captures and refunds are money WASLA was paid and paid back; they
-- cannot be re-derived from anything else in CORE once MOVE PRO stops being
-- the system of record for them. The rollback therefore refuses while any
-- exists rather than discarding ledger history; the operator has to remove
-- (and account for) those rows deliberately first.

BEGIN;

DO $guard$
DECLARE
  held bigint;
BEGIN
  SELECT count(*) INTO held FROM ledger_transaction
  WHERE kind IN ('provider_capture', 'provider_refund');
  IF held > 0 THEN
    RAISE EXCEPTION 'refusing to roll back 0024: % provider ledger transaction(s) exist', held;
  END IF;
END
$guard$;

DROP TRIGGER IF EXISTS ledger_transaction_provider_payment_agrees ON ledger_transaction;
DROP FUNCTION IF EXISTS ledger_provider_payment_agrees();
DROP INDEX IF EXISTS ledger_transaction_provider_payment_idx;
ALTER TABLE ledger_transaction DROP CONSTRAINT IF EXISTS ledger_transaction_provider_payment_presence;
ALTER TABLE ledger_transaction DROP CONSTRAINT IF EXISTS ledger_transaction_authorization_presence;
ALTER TABLE ledger_transaction
  ADD CONSTRAINT ledger_transaction_authorization_presence
  CHECK ((kind = 'credit') = (authorization_id IS NULL));
ALTER TABLE ledger_transaction DROP COLUMN IF EXISTS provider_payment_id;
ALTER TABLE ledger_transaction DROP CONSTRAINT IF EXISTS ledger_transaction_kind_check;
ALTER TABLE ledger_transaction
  ADD CONSTRAINT ledger_transaction_kind_check
  CHECK (kind IN ('credit', 'capture', 'refund'));

DELETE FROM schema_migrations WHERE version = '0024_provider_payments';

COMMIT;
