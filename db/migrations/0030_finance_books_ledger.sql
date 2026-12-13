-- WASLA CORE — migration 0030: the finance books ledger (ADR 0029 §1–§5), first slice.
-- Forward only, additive: three new tables, no existing table touched.
-- Rollback: db/migrations/0030_finance_books_ledger.down.sql
--
-- What this is.
--
-- ADR 0029 decided one ledger engine in CORE with strictly separated books:
-- `market`, `move_pro` and `trust`. The existing `ledger_*` tables (ADR 0005)
-- are the wallet ledger and are left exactly as they are. This adds the books:
--
--   finance_account       an account in exactly one book and one currency
--   finance_journal       a posted journal: one book, one currency, balanced,
--                         idempotent per book, chained by hash per book
--   finance_journal_line  the lines of a journal, integer minor units
--
-- The invariants the database holds, so no caller can talk its way past them:
--
--   * No journal spans books or currencies: every line's account must be in the
--     journal's book and currency (finance_journal_line_agrees).
--   * Balanced: a journal's lines sum to zero and there are exactly
--     `line_count` of them, checked at COMMIT (finance_journal_balanced), so a
--     line cannot be appended to a journal in a later transaction either.
--   * Immutable: no UPDATE or DELETE on any of the three tables. A correction
--     is a reversal journal pointing at the original, never an edit.
--   * Reversals mirror: a reversal's lines are the original's lines negated,
--     account for account (finance_journal_reversal_mirrors), and a journal is
--     reversed at most once (finance_journal_reverses_journal_id_key). A
--     reversal cannot itself be reversed: post a new journal instead.
--   * Idempotent: (book, idempotency_key) is unique.
--   * Hash chain per book: each journal names its predecessor in the same book,
--     its sequence is the predecessor's plus one, and its previous_hash is the
--     predecessor's hash (finance_journal_chain). The first journal of a book
--     has sequence 1, no predecessor and a previous_hash of 64 zeros. The hash
--     itself is SHA-256 over a canonical serialisation computed by CORE
--     (src/modules/books/chain.ts) and re-verified by `verifyChain`; the
--     database guarantees the links, the application the digests.
--
-- What this migration deliberately does not do: invoices, refunds and
-- disputes as business objects, reconciliation against a provider, the payment
-- layer (Tap/Moyasar), and any HTTP surface. No rate, price or fee is stored.

BEGIN;

CREATE TABLE finance_account (
  account_id uuid PRIMARY KEY,
  book text NOT NULL
    CONSTRAINT finance_account_book_check CHECK (book IN ('market', 'move_pro', 'trust')),
  kind text NOT NULL
    CONSTRAINT finance_account_kind_check CHECK (kind IN (
      'collected', 'payable', 'pending', 'fees', 'tax', 'commission',
      'subscription_revenue', 'refunds', 'discounts', 'disputes', 'clearing',
      'provider_payable')),
  code text NOT NULL
    CONSTRAINT finance_account_code_check CHECK (code ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
  currency char(3) NOT NULL
    CONSTRAINT finance_account_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  opened_at timestamptz NOT NULL,
  CONSTRAINT finance_account_book_code_currency_key UNIQUE (book, code, currency)
);

CREATE TABLE finance_journal (
  journal_id uuid PRIMARY KEY,
  book text NOT NULL
    CONSTRAINT finance_journal_book_check CHECK (book IN ('market', 'move_pro', 'trust')),
  currency char(3) NOT NULL
    CONSTRAINT finance_journal_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  kind text NOT NULL
    CONSTRAINT finance_journal_kind_check CHECK (kind IN ('posting', 'reversal')),
  idempotency_key text NOT NULL
    CONSTRAINT finance_journal_idempotency_key_check
    CHECK (btrim(idempotency_key) <> '' AND length(idempotency_key) <= 200),
  request_sha256 text NOT NULL
    CONSTRAINT finance_journal_request_sha256_check CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  source_reference text NOT NULL
    CONSTRAINT finance_journal_source_reference_check CHECK (btrim(source_reference) <> ''),
  settlement_reference text
    CONSTRAINT finance_journal_settlement_reference_check
    CHECK (settlement_reference IS NULL OR btrim(settlement_reference) <> ''),
  reverses_journal_id uuid REFERENCES finance_journal (journal_id),
  reason text
    CONSTRAINT finance_journal_reason_check CHECK (reason IS NULL OR btrim(reason) <> ''),
  line_count integer NOT NULL
    CONSTRAINT finance_journal_line_count_check CHECK (line_count >= 2),
  sequence bigint NOT NULL
    CONSTRAINT finance_journal_sequence_check CHECK (sequence >= 1),
  previous_journal_id uuid REFERENCES finance_journal (journal_id),
  previous_hash text NOT NULL
    CONSTRAINT finance_journal_previous_hash_check CHECK (previous_hash ~ '^[0-9a-f]{64}$'),
  hash text NOT NULL
    CONSTRAINT finance_journal_hash_check CHECK (hash ~ '^[0-9a-f]{64}$'),
  posted_at timestamptz NOT NULL,
  CONSTRAINT finance_journal_reversal_shape_check CHECK (
    (kind = 'reversal') = (reverses_journal_id IS NOT NULL)
    AND (kind = 'reversal') = (reason IS NOT NULL)),
  CONSTRAINT finance_journal_genesis_check CHECK ((sequence = 1) = (previous_journal_id IS NULL)),
  CONSTRAINT finance_journal_book_idempotency_key_key UNIQUE (book, idempotency_key),
  CONSTRAINT finance_journal_book_sequence_key UNIQUE (book, sequence),
  CONSTRAINT finance_journal_reverses_journal_id_key UNIQUE (reverses_journal_id)
);

CREATE TABLE finance_journal_line (
  line_id uuid PRIMARY KEY,
  journal_id uuid NOT NULL REFERENCES finance_journal (journal_id),
  line_no integer NOT NULL
    CONSTRAINT finance_journal_line_line_no_check CHECK (line_no >= 1),
  account_id uuid NOT NULL REFERENCES finance_account (account_id),
  amount_minor bigint NOT NULL
    CONSTRAINT finance_journal_line_amount_minor_check CHECK (amount_minor <> 0),
  CONSTRAINT finance_journal_line_journal_id_line_no_key UNIQUE (journal_id, line_no)
);

CREATE INDEX finance_journal_line_account_idx ON finance_journal_line (account_id);

-- ---- immutability ---------------------------------------------------------

CREATE FUNCTION finance_is_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; post a reversal instead of changing a posted record', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER finance_account_no_mutation
BEFORE UPDATE OR DELETE ON finance_account
FOR EACH ROW EXECUTE FUNCTION finance_is_append_only();

CREATE TRIGGER finance_journal_no_mutation
BEFORE UPDATE OR DELETE ON finance_journal
FOR EACH ROW EXECUTE FUNCTION finance_is_append_only();

CREATE TRIGGER finance_journal_line_no_mutation
BEFORE UPDATE OR DELETE ON finance_journal_line
FOR EACH ROW EXECUTE FUNCTION finance_is_append_only();

-- ---- the chain: predecessor in the same book, next sequence, its hash -------

CREATE FUNCTION finance_journal_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev finance_journal%ROWTYPE;
BEGIN
  IF NEW.previous_journal_id IS NULL THEN
    IF NEW.previous_hash <> repeat('0', 64) THEN
      RAISE EXCEPTION 'finance journal %: the first journal of a book chains to the zero hash', NEW.journal_id;
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO prev FROM finance_journal WHERE journal_id = NEW.previous_journal_id;
  IF NOT FOUND THEN
    -- finance_journal_previous_journal_id_fkey refuses it; say nothing else.
    RETURN NEW;
  END IF;
  IF prev.book <> NEW.book THEN
    RAISE EXCEPTION 'finance journal %: chains to a journal in book %, not %', NEW.journal_id, prev.book, NEW.book;
  END IF;
  IF NEW.sequence <> prev.sequence + 1 THEN
    RAISE EXCEPTION 'finance journal %: sequence % does not follow its predecessor''s %', NEW.journal_id, NEW.sequence, prev.sequence;
  END IF;
  IF NEW.previous_hash <> prev.hash THEN
    RAISE EXCEPTION 'finance journal %: previous_hash does not match its predecessor''s hash', NEW.journal_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER finance_journal_chain
BEFORE INSERT ON finance_journal
FOR EACH ROW EXECUTE FUNCTION finance_journal_chain();

-- ---- a reversal targets a posting in the same book and currency ------------

CREATE FUNCTION finance_journal_reversal_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  original finance_journal%ROWTYPE;
BEGIN
  IF NEW.reverses_journal_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO original FROM finance_journal WHERE journal_id = NEW.reverses_journal_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF original.book <> NEW.book OR original.currency <> NEW.currency THEN
    RAISE EXCEPTION 'finance journal %: a reversal must stay in the book and currency of the journal it reverses', NEW.journal_id;
  END IF;
  IF original.kind <> 'posting' THEN
    RAISE EXCEPTION 'finance journal %: a reversal cannot be reversed; post a new journal instead', NEW.journal_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER finance_journal_reversal_target
BEFORE INSERT ON finance_journal
FOR EACH ROW EXECUTE FUNCTION finance_journal_reversal_target();

-- ---- every line is in its journal's book and currency ----------------------

CREATE FUNCTION finance_journal_line_agrees() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  journal finance_journal%ROWTYPE;
  account finance_account%ROWTYPE;
BEGIN
  SELECT * INTO journal FROM finance_journal WHERE journal_id = NEW.journal_id;
  SELECT * INTO account FROM finance_account WHERE account_id = NEW.account_id;
  IF journal.journal_id IS NULL OR account.account_id IS NULL THEN
    RETURN NEW; -- a foreign key refuses it
  END IF;
  IF account.book <> journal.book THEN
    RAISE EXCEPTION 'finance journal %: line % posts to an account in book %, not %', journal.journal_id, NEW.line_no, account.book, journal.book;
  END IF;
  IF account.currency <> journal.currency THEN
    RAISE EXCEPTION 'finance journal %: line % posts to a % account in a % journal', journal.journal_id, NEW.line_no, account.currency, journal.currency;
  END IF;
  IF NEW.line_no > journal.line_count THEN
    RAISE EXCEPTION 'finance journal %: line % is beyond its line_count of %', journal.journal_id, NEW.line_no, journal.line_count;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER finance_journal_line_agrees
BEFORE INSERT ON finance_journal_line
FOR EACH ROW EXECUTE FUNCTION finance_journal_line_agrees();

-- ---- at COMMIT: balanced, complete, and reversals mirror -------------------

CREATE FUNCTION finance_journal_is_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_id uuid;
  expected integer;
  lines integer;
  total numeric;
BEGIN
  target_id := NEW.journal_id;
  SELECT line_count INTO expected FROM finance_journal WHERE journal_id = target_id;
  SELECT count(*), COALESCE(sum(amount_minor), 0) INTO lines, total
    FROM finance_journal_line WHERE journal_id = target_id;
  IF lines <> expected THEN
    RAISE EXCEPTION 'finance journal % has % lines but declares %', target_id, lines, expected;
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'finance journal % is not balanced: its lines sum to %', target_id, total;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER finance_journal_balanced
AFTER INSERT ON finance_journal DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION finance_journal_is_balanced();

CREATE CONSTRAINT TRIGGER finance_journal_line_balanced
AFTER INSERT ON finance_journal_line DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION finance_journal_is_balanced();

CREATE FUNCTION finance_journal_reversal_mirrors() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  stray integer;
BEGIN
  IF NEW.reverses_journal_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT count(*) INTO stray FROM (
    (SELECT account_id, -amount_minor AS amount_minor FROM finance_journal_line
      WHERE journal_id = NEW.reverses_journal_id
     EXCEPT ALL
     SELECT account_id, amount_minor FROM finance_journal_line WHERE journal_id = NEW.journal_id)
    UNION ALL
    (SELECT account_id, amount_minor FROM finance_journal_line WHERE journal_id = NEW.journal_id
     EXCEPT ALL
     SELECT account_id, -amount_minor FROM finance_journal_line
      WHERE journal_id = NEW.reverses_journal_id)
  ) AS difference;
  IF stray > 0 THEN
    RAISE EXCEPTION 'finance journal %: a reversal must negate every line of journal % exactly', NEW.journal_id, NEW.reverses_journal_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER finance_journal_reversal_mirrors
AFTER INSERT ON finance_journal DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION finance_journal_reversal_mirrors();

-- Pin every function above to this schema, as 0006 does for the wallet ledger:
-- a money invariant must not be decided by the caller's search_path.
DO $pin$
DECLARE
  target_schema text := current_schema();
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'finance_is_append_only()',
    'finance_journal_chain()',
    'finance_journal_reversal_target()',
    'finance_journal_line_agrees()',
    'finance_journal_is_balanced()',
    'finance_journal_reversal_mirrors()'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = %I, pg_catalog', fn, target_schema);
  END LOOP;
END;
$pin$;

-- Deny by default, like every CORE table: CORE's own role is the only reader.
ALTER TABLE finance_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_journal_line ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0030_finance_books_ledger')
ON CONFLICT (version) DO NOTHING;

COMMIT;
