-- WASLA CORE — migration 0024: provider payments in the ledger (W-7, DEP-CORE-002)
-- Forward only, additive. Widens ledger_transaction; no new table.
-- Rollback: db/migrations/0024_provider_payments.down.sql
--
-- What this is.
--
-- MOVE PRO takes driver subscription payments through payment providers (Tap,
-- Moyasar). Ownership of the ledger for that money moved to CORE (MOVE PRO PR
-- #50, W-7, DEP-CORE-002): MOVE PRO keeps the provider adapters and reports
-- what a provider confirmed with `move.payment.provider_captured` and
-- `move.payment.provider_refunded`; CORE records it, once, in the same
-- double-entry ledger as wallet money.
--
-- The money never passes through a CORE wallet and there is no hold, so the
-- existing `capture` and `refund` kinds — which are defined against a
-- `payment_authorization` — do not describe it. Two new kinds do:
--
--   provider_capture  provider:<provider> +amount, revenue:move:<purpose> -amount
--   provider_refund   the exact reversal, against the same two accounts
--
-- Both carry `provider_payment_id` (MOVE PRO's payment id) instead of an
-- `authorization_id`. It is not a foreign key: the payment is MOVE PRO's
-- record, and CORE's only copy of it is the ledger itself.
--
-- The rule a provider payment obeys is enforced at COMMIT by a deferred
-- constraint trigger, as the authorization agreement is in 0009: at most one
-- capture, no refund without it, every refund against the capture's provider
-- account and currency, refunds never exceeding the capture. A transaction-
-- scoped advisory lock on the payment id serialises the check, so two refunds
-- committing concurrently cannot each see only the other's absence.
--
-- What this migration deliberately does not do: settlement of provider
-- balances into a bank account, and provider fees. Neither has a contract yet
-- (docs/settlement.md, declared gap).

BEGIN;

ALTER TABLE ledger_transaction DROP CONSTRAINT ledger_transaction_kind_check;
ALTER TABLE ledger_transaction
  ADD CONSTRAINT ledger_transaction_kind_check
  CHECK (kind IN ('credit', 'capture', 'refund', 'provider_capture', 'provider_refund'));

ALTER TABLE ledger_transaction ADD COLUMN provider_payment_id uuid;

ALTER TABLE ledger_transaction DROP CONSTRAINT ledger_transaction_authorization_presence;
ALTER TABLE ledger_transaction
  ADD CONSTRAINT ledger_transaction_authorization_presence
  CHECK ((kind IN ('credit', 'provider_capture', 'provider_refund')) = (authorization_id IS NULL));

ALTER TABLE ledger_transaction
  ADD CONSTRAINT ledger_transaction_provider_payment_presence
  CHECK ((kind IN ('provider_capture', 'provider_refund')) = (provider_payment_id IS NOT NULL));

CREATE INDEX ledger_transaction_provider_payment_idx
  ON ledger_transaction (provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

CREATE FUNCTION ledger_provider_payment_agrees() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_id uuid;
  captures integer;
  refunds integer;
  capture_account text;
  capture_currency char(3);
  captured bigint;
  refunded bigint;
  stray integer;
BEGIN
  target_id := NEW.provider_payment_id;
  IF target_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Serialise every check for this payment. Without it two refunds committing
  -- at once each read a ledger without the other and both pass the ceiling.
  PERFORM pg_advisory_xact_lock(hashtextextended('provider_payment:' || target_id::text, 0));

  SELECT
    count(*) FILTER (WHERE kind = 'provider_capture'),
    count(*) FILTER (WHERE kind = 'provider_refund')
    INTO captures, refunds
  FROM ledger_transaction
  WHERE provider_payment_id = target_id;

  IF captures > 1 THEN
    RAISE EXCEPTION 'provider payment %: more than one provider capture', target_id;
  END IF;
  IF captures = 0 THEN
    IF refunds > 0 THEN
      RAISE EXCEPTION 'provider payment %: refund recorded before its capture', target_id;
    END IF;
    RETURN NULL;
  END IF;

  SELECT e.account_reference, e.currency, e.amount_minor
    INTO capture_account, capture_currency, captured
  FROM ledger_transaction t
  JOIN ledger_entry e ON e.transaction_id = t.transaction_id
  WHERE t.provider_payment_id = target_id
    AND t.kind = 'provider_capture'
    AND e.account_reference LIKE 'provider:%'
    AND e.amount_minor > 0
  LIMIT 1;
  IF capture_account IS NULL THEN
    RAISE EXCEPTION 'provider payment %: capture has no positive provider leg', target_id;
  END IF;

  -- A refund must reverse the capture's own provider account, in its currency.
  SELECT count(*) INTO stray
  FROM ledger_transaction t
  WHERE t.provider_payment_id = target_id
    AND t.kind = 'provider_refund'
    AND NOT EXISTS (
      SELECT 1 FROM ledger_entry e
      WHERE e.transaction_id = t.transaction_id
        AND e.account_reference = capture_account
        AND e.currency = capture_currency
        AND e.amount_minor < 0
    );
  IF stray > 0 THEN
    RAISE EXCEPTION 'provider payment %: refund does not reverse the capture''s provider account', target_id;
  END IF;

  SELECT COALESCE(-SUM(e.amount_minor), 0) INTO refunded
  FROM ledger_transaction t
  JOIN ledger_entry e ON e.transaction_id = t.transaction_id
  WHERE t.provider_payment_id = target_id
    AND t.kind = 'provider_refund'
    AND e.account_reference = capture_account;
  IF refunded > captured THEN
    RAISE EXCEPTION 'provider payment %: refunds of % exceed the capture of %', target_id, refunded, captured;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_transaction_provider_payment_agrees
AFTER INSERT ON ledger_transaction DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION ledger_provider_payment_agrees();

INSERT INTO schema_migrations (version) VALUES ('0024_provider_payments')
ON CONFLICT (version) DO NOTHING;

COMMIT;
