-- WASLA CORE — migration 0032: finance documents and the provider-event inbox
-- (ADR 0029 §5–§8). Forward only, additive: two new tables, no existing table
-- touched. Rollback: db/migrations/0032_finance_documents.down.sql
--
-- What this is.
--
-- Migration 0030 gave each book a balanced, append-only, hash-chained journal.
-- This adds the business facts those journals record, per book:
--
--   finance_document        an invoice, payment, refund, dispute (opened, won,
--                           lost), settlement or payout. Append-only: a fact,
--                           once recorded, never changes. Every document except
--                           an invoice names the journal that moved its money.
--   finance_provider_event  the inbox of verified payment-provider webhooks
--                           (Tap, Moyasar): one row per provider event per book,
--                           so a redelivery is recognised and applied once.
--
-- The invariants the database holds:
--
--   * One book and currency: a document's journal, the payment it relates to,
--     the unwind it follows and the dispute it resolves are all in its book and
--     currency (finance_document_agrees); a provider event's document is in its
--     book and from its provider (finance_provider_event_agrees).
--   * Idempotent: (book, idempotency_key) is unique; one provider object
--     (book, provider, kind, provider_reference) is recorded once; one journal
--     backs at most one document.
--   * Never refund more than was paid: refunds and lost disputes of a payment
--     form a chain. Each `follows` the payment (the first) or the previous
--     unwind, at most one document follows any other (UNIQUE follows), and each
--     carries the cumulative `unwound_minor`, which must equal its predecessor's
--     plus its own amount and may not exceed the payment. Two concurrent refunds
--     cannot both follow the same predecessor, so they cannot both pass.
--   * A dispute is resolved at most once (UNIQUE resolves), for its full amount.
--   * Immutable: no UPDATE or DELETE on either table (finance_is_append_only,
--     from 0030).
--
-- No price, rate, fee or tax value is stored. `detail` holds what was computed
-- (an invoice's breakdown under a non-production schedule, a settlement's
-- report lines); it is not configuration.

BEGIN;

CREATE TABLE finance_document (
  document_id uuid PRIMARY KEY,
  book text NOT NULL
    CONSTRAINT finance_document_book_check CHECK (book IN ('market', 'move_pro', 'trust')),
  kind text NOT NULL
    CONSTRAINT finance_document_kind_check CHECK (kind IN (
      'invoice', 'payment', 'refund', 'dispute_opened', 'dispute_won', 'dispute_lost',
      'settlement', 'payout')),
  currency char(3) NOT NULL
    CONSTRAINT finance_document_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL
    CONSTRAINT finance_document_amount_minor_check CHECK (amount_minor > 0),
  idempotency_key text NOT NULL
    CONSTRAINT finance_document_idempotency_key_check
    CHECK (btrim(idempotency_key) <> '' AND length(idempotency_key) <= 200),
  request_sha256 text NOT NULL
    CONSTRAINT finance_document_request_sha256_check CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  source_reference text NOT NULL
    CONSTRAINT finance_document_source_reference_check CHECK (btrim(source_reference) <> ''),
  related_document_id uuid REFERENCES finance_document (document_id),
  follows_document_id uuid REFERENCES finance_document (document_id),
  unwound_minor bigint
    CONSTRAINT finance_document_unwound_minor_check CHECK (unwound_minor IS NULL OR unwound_minor > 0),
  resolves_document_id uuid REFERENCES finance_document (document_id),
  journal_id uuid REFERENCES finance_journal (journal_id),
  provider text
    CONSTRAINT finance_document_provider_check CHECK (provider IS NULL OR provider IN ('tap', 'moyasar')),
  provider_reference text
    CONSTRAINT finance_document_provider_reference_check
    CHECK (provider_reference IS NULL OR btrim(provider_reference) <> ''),
  detail jsonb NOT NULL
    CONSTRAINT finance_document_detail_check CHECK (jsonb_typeof(detail) = 'object'),
  recorded_at timestamptz NOT NULL,
  -- Refunds and disputes belong to a payment; a payment may settle an invoice;
  -- invoices, settlements and payouts stand alone.
  CONSTRAINT finance_document_related_check CHECK (
    CASE
      WHEN kind IN ('refund', 'dispute_opened', 'dispute_won', 'dispute_lost') THEN related_document_id IS NOT NULL
      WHEN kind = 'payment' THEN true
      ELSE related_document_id IS NULL
    END),
  -- Exactly the unwinds (refund, lost dispute) are links in a payment's chain.
  CONSTRAINT finance_document_unwind_check CHECK (
    (kind IN ('refund', 'dispute_lost')) = (follows_document_id IS NOT NULL)
    AND (follows_document_id IS NOT NULL) = (unwound_minor IS NOT NULL)),
  CONSTRAINT finance_document_resolution_check CHECK (
    (kind IN ('dispute_won', 'dispute_lost')) = (resolves_document_id IS NOT NULL)),
  -- An invoice is a claim, not a movement; everything else moved money.
  CONSTRAINT finance_document_journal_check CHECK ((kind = 'invoice') = (journal_id IS NULL)),
  CONSTRAINT finance_document_provider_pair_check CHECK ((provider IS NULL) = (provider_reference IS NULL)),
  CONSTRAINT finance_document_book_idempotency_key_key UNIQUE (book, idempotency_key),
  CONSTRAINT finance_document_journal_id_key UNIQUE (journal_id),
  CONSTRAINT finance_document_provider_object_key UNIQUE (book, provider, kind, provider_reference),
  CONSTRAINT finance_document_follows_document_id_key UNIQUE (follows_document_id),
  CONSTRAINT finance_document_resolves_document_id_key UNIQUE (resolves_document_id)
);

CREATE INDEX finance_document_related_idx ON finance_document (related_document_id);
CREATE INDEX finance_document_book_kind_idx ON finance_document (book, kind, recorded_at);

CREATE TABLE finance_provider_event (
  event_id uuid PRIMARY KEY,
  book text NOT NULL
    CONSTRAINT finance_provider_event_book_check CHECK (book IN ('market', 'move_pro', 'trust')),
  provider text NOT NULL
    CONSTRAINT finance_provider_event_provider_check CHECK (provider IN ('tap', 'moyasar')),
  provider_event_id text NOT NULL
    CONSTRAINT finance_provider_event_provider_event_id_check
    CHECK (btrim(provider_event_id) <> '' AND length(provider_event_id) <= 200),
  payload_sha256 text NOT NULL
    CONSTRAINT finance_provider_event_payload_sha256_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  provider_reference text
    CONSTRAINT finance_provider_event_provider_reference_check
    CHECK (provider_reference IS NULL OR btrim(provider_reference) <> ''),
  verified_status text
    CONSTRAINT finance_provider_event_verified_status_check
    CHECK (verified_status IS NULL OR btrim(verified_status) <> ''),
  outcome text NOT NULL
    CONSTRAINT finance_provider_event_outcome_check CHECK (outcome IN ('applied', 'ignored')),
  document_id uuid REFERENCES finance_document (document_id),
  received_at timestamptz NOT NULL,
  CONSTRAINT finance_provider_event_book_provider_event_key UNIQUE (book, provider, provider_event_id)
);

-- ---- immutability (the function is 0030's) --------------------------------

CREATE TRIGGER finance_document_no_mutation
BEFORE UPDATE OR DELETE ON finance_document
FOR EACH ROW EXECUTE FUNCTION finance_is_append_only();

CREATE TRIGGER finance_provider_event_no_mutation
BEFORE UPDATE OR DELETE ON finance_provider_event
FOR EACH ROW EXECUTE FUNCTION finance_is_append_only();

-- ---- a document agrees with everything it names --------------------------

CREATE FUNCTION finance_document_agrees() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  journal finance_journal%ROWTYPE;
  related finance_document%ROWTYPE;
  follows finance_document%ROWTYPE;
  resolves finance_document%ROWTYPE;
  has_related boolean := false;
  prior numeric;
BEGIN
  IF NEW.journal_id IS NOT NULL THEN
    SELECT * INTO journal FROM finance_journal WHERE journal_id = NEW.journal_id;
    IF FOUND AND (journal.book <> NEW.book OR journal.currency <> NEW.currency) THEN
      RAISE EXCEPTION 'finance document %: its journal is in book % and currency %, not % and %',
        NEW.document_id, journal.book, journal.currency, NEW.book, NEW.currency;
    END IF;
  END IF;

  IF NEW.related_document_id IS NOT NULL THEN
    -- FOR UPDATE takes the payment's row lock (the no-mutation trigger fires
    -- on UPDATE, not on a lock), so unwinds of one payment queue behind each
    -- other even without the application's book lock.
    SELECT * INTO related FROM finance_document WHERE document_id = NEW.related_document_id FOR UPDATE;
    has_related := FOUND;
    IF has_related THEN
      IF related.book <> NEW.book OR related.currency <> NEW.currency THEN
        RAISE EXCEPTION 'finance document %: relates to a document in another book or currency', NEW.document_id;
      END IF;
      IF NEW.kind = 'payment' AND related.kind <> 'invoice' THEN
        RAISE EXCEPTION 'finance document %: a payment relates to an invoice, not a %', NEW.document_id, related.kind;
      END IF;
      IF NEW.kind <> 'payment' AND related.kind <> 'payment' THEN
        RAISE EXCEPTION 'finance document %: a % relates to a payment, not a %', NEW.document_id, NEW.kind, related.kind;
      END IF;
      IF NEW.kind = 'dispute_opened' AND NEW.amount_minor > related.amount_minor THEN
        RAISE EXCEPTION 'finance document %: disputes % of a payment of %', NEW.document_id, NEW.amount_minor, related.amount_minor;
      END IF;
    END IF;
  END IF;

  IF NEW.follows_document_id IS NOT NULL AND has_related THEN
    SELECT * INTO follows FROM finance_document WHERE document_id = NEW.follows_document_id;
    IF FOUND THEN
      IF follows.document_id = related.document_id THEN
        prior := 0;
      ELSIF follows.kind IN ('refund', 'dispute_lost') AND follows.related_document_id = related.document_id THEN
        prior := follows.unwound_minor;
      ELSE
        RAISE EXCEPTION 'finance document %: an unwind follows its payment or that payment''s previous unwind', NEW.document_id;
      END IF;
      IF NEW.unwound_minor::numeric <> prior + NEW.amount_minor THEN
        RAISE EXCEPTION 'finance document %: unwound_minor % is not % plus %', NEW.document_id, NEW.unwound_minor, prior, NEW.amount_minor;
      END IF;
      IF NEW.unwound_minor > related.amount_minor THEN
        RAISE EXCEPTION 'finance document %: unwinds % of a payment of %', NEW.document_id, NEW.unwound_minor, related.amount_minor;
      END IF;
    END IF;
  END IF;

  IF NEW.resolves_document_id IS NOT NULL THEN
    SELECT * INTO resolves FROM finance_document WHERE document_id = NEW.resolves_document_id;
    IF FOUND THEN
      IF resolves.kind <> 'dispute_opened' OR resolves.related_document_id IS DISTINCT FROM NEW.related_document_id THEN
        RAISE EXCEPTION 'finance document %: resolves no dispute of its payment', NEW.document_id;
      END IF;
      IF resolves.amount_minor <> NEW.amount_minor THEN
        RAISE EXCEPTION 'finance document %: resolves a dispute of % with %', NEW.document_id, resolves.amount_minor, NEW.amount_minor;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER finance_document_agrees
BEFORE INSERT ON finance_document
FOR EACH ROW EXECUTE FUNCTION finance_document_agrees();

CREATE FUNCTION finance_provider_event_agrees() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  document finance_document%ROWTYPE;
BEGIN
  IF NEW.document_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO document FROM finance_document WHERE document_id = NEW.document_id;
  IF FOUND AND (document.book <> NEW.book OR document.provider IS DISTINCT FROM NEW.provider) THEN
    RAISE EXCEPTION 'finance provider event %: names a document of another book or provider', NEW.event_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER finance_provider_event_agrees
BEFORE INSERT ON finance_provider_event
FOR EACH ROW EXECUTE FUNCTION finance_provider_event_agrees();

DO $pin$
DECLARE
  target_schema text := current_schema();
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['finance_document_agrees()', 'finance_provider_event_agrees()'] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = %I, pg_catalog', fn, target_schema);
  END LOOP;
END;
$pin$;

ALTER TABLE finance_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_provider_event ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0032_finance_documents')
ON CONFLICT (version) DO NOTHING;

COMMIT;
