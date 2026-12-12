-- WASLA CORE — migration 0027: account-link review cases (ADR 0031)
-- Forward only, additive. Two new objects, nothing existing changes.
-- Rollback: db/migrations/0027_account_link_review.down.sql
--
-- What this is.
--
-- ADR 0027 says CORE never merges accounts: a link that would join two people
-- is refused with a 409. A refusal on its own, however, tells the product that
-- something is wrong and gives it nowhere to go. This table is that place: a
-- durable review case opened at the moment of the conflict, carrying the
-- evidence a reviewer needs, a state machine with named transitions, and an
-- assignment to an authorized reviewer.
--
-- What a case is NOT: it never links, unlinks or merges anything. A reviewer's
-- decision records a finding; changing a link remains an explicit, separately
-- audited act by the product through the account-link API. Automatic merge and
-- automatic unlink are refused by construction, because no code path here
-- writes `account_link`.
--
-- One active case per (system, account_id). A repeated conflicting link does not
-- open a second case; it answers with the case already open, so the queue does
-- not fill with duplicates and the caller still learns the id.

BEGIN;

CREATE TABLE account_link_review_case (
  review_case_id              uuid PRIMARY KEY,
  system                      text NOT NULL,
  account_id                  text NOT NULL,
  conflict_kind               text NOT NULL,
  existing_account_link_id    uuid REFERENCES account_link (account_link_id),
  existing_identity_id        uuid NOT NULL REFERENCES identity (identity_id),
  claimed_identity_id         uuid REFERENCES identity (identity_id),
  channel_type                text NOT NULL,
  channel_external_id         text NOT NULL,
  status                      text NOT NULL,
  assigned_reviewer_principal_id uuid REFERENCES principal (principal_id),
  evidence                    jsonb NOT NULL,
  opened_at                   timestamptz NOT NULL,
  updated_at                  timestamptz NOT NULL,
  resolved_at                 timestamptz,
  resolved_by_principal_id    uuid REFERENCES principal (principal_id),
  decision                    text,
  decision_reason             text,
  CONSTRAINT account_link_review_system_check
    CHECK (system IN ('wasla-market', 'wasla-move', 'wasla-trust')),
  CONSTRAINT account_link_review_account_check CHECK (btrim(account_id) <> ''),
  CONSTRAINT account_link_review_conflict_check
    CHECK (conflict_kind IN ('account_linked_elsewhere', 'identity_linked_elsewhere', 'verified_channel_inactive')),
  CONSTRAINT account_link_review_channel_check
    CHECK (channel_type IN ('telegram', 'phone', 'email')),
  CONSTRAINT account_link_review_external_check CHECK (btrim(channel_external_id) <> ''),
  CONSTRAINT account_link_review_status_check
    CHECK (status IN ('open', 'in_review', 'awaiting_information', 'resolved_upheld', 'resolved_dismissed', 'reopened')),
  CONSTRAINT account_link_review_decision_check
    CHECK (decision IS NULL OR decision IN ('upheld', 'dismissed')),
  -- A resolved case states when, by whom and how it was decided. The
  -- implication runs one way on purpose: a reopened case keeps the decision it
  -- is appealing, so `reopened` may carry a decision the status no longer claims.
  CONSTRAINT account_link_review_resolved_presence CHECK (
    status NOT IN ('resolved_upheld', 'resolved_dismissed')
    OR (resolved_at IS NOT NULL AND decision IS NOT NULL AND resolved_by_principal_id IS NOT NULL)
  ),
  CONSTRAINT account_link_review_decision_matches_status CHECK (
    (status = 'resolved_upheld' AND decision = 'upheld')
    OR (status = 'resolved_dismissed' AND decision = 'dismissed')
    OR (status NOT IN ('resolved_upheld', 'resolved_dismissed'))
  ),
  -- A case being reviewed has a reviewer. `open` and `reopened` are the queue;
  -- from `in_review` onwards someone is answerable for it.
  CONSTRAINT account_link_review_assignment_check CHECK (
    status NOT IN ('in_review', 'awaiting_information')
    OR assigned_reviewer_principal_id IS NOT NULL
  )
);

-- The queue does not accumulate duplicates: one live case per account.
CREATE UNIQUE INDEX account_link_review_active_key
  ON account_link_review_case (system, account_id)
  WHERE status IN ('open', 'in_review', 'awaiting_information', 'reopened');

CREATE INDEX account_link_review_status_idx
  ON account_link_review_case (status, opened_at);

CREATE INDEX account_link_review_reviewer_idx
  ON account_link_review_case (assigned_reviewer_principal_id)
  WHERE assigned_reviewer_principal_id IS NOT NULL;

-- Named transitions, enforced where the data lives. The service states the same
-- table; this one is the backstop that a second code path cannot bypass.
CREATE FUNCTION account_link_review_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  IF OLD.status = NEW.status THEN
    -- Not a transition: allow only the fields a live case may refresh.
    IF NEW.review_case_id IS DISTINCT FROM OLD.review_case_id
       OR NEW.system IS DISTINCT FROM OLD.system
       OR NEW.account_id IS DISTINCT FROM OLD.account_id
       OR NEW.conflict_kind IS DISTINCT FROM OLD.conflict_kind
       OR NEW.existing_account_link_id IS DISTINCT FROM OLD.existing_account_link_id
       OR NEW.existing_identity_id IS DISTINCT FROM OLD.existing_identity_id
       OR NEW.claimed_identity_id IS DISTINCT FROM OLD.claimed_identity_id
       OR NEW.channel_type IS DISTINCT FROM OLD.channel_type
       OR NEW.channel_external_id IS DISTINCT FROM OLD.channel_external_id
       OR NEW.opened_at IS DISTINCT FROM OLD.opened_at THEN
      RAISE EXCEPTION 'account_link_review_case %: identity of the case is immutable', OLD.review_case_id;
    END IF;
    RETURN NEW;
  END IF;

  allowed := CASE OLD.status
    WHEN 'open' THEN NEW.status IN ('in_review')
    WHEN 'in_review' THEN NEW.status IN ('awaiting_information', 'resolved_upheld', 'resolved_dismissed')
    WHEN 'awaiting_information' THEN NEW.status = 'in_review'
    WHEN 'reopened' THEN NEW.status IN ('in_review')
    WHEN 'resolved_upheld' THEN NEW.status IN ('reopened')
    WHEN 'resolved_dismissed' THEN NEW.status IN ('reopened')
    ELSE FALSE
  END;

  IF NOT allowed THEN
    RAISE EXCEPTION 'account_link_review_case %: % -> % is not a permitted transition',
      OLD.review_case_id, OLD.status, NEW.status;
  END IF;

  -- The evidence a case was opened on never changes; only its handling does.
  IF NEW.system IS DISTINCT FROM OLD.system
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.conflict_kind IS DISTINCT FROM OLD.conflict_kind
     OR NEW.existing_account_link_id IS DISTINCT FROM OLD.existing_account_link_id
     OR NEW.existing_identity_id IS DISTINCT FROM OLD.existing_identity_id
     OR NEW.claimed_identity_id IS DISTINCT FROM OLD.claimed_identity_id
     OR NEW.channel_type IS DISTINCT FROM OLD.channel_type
     OR NEW.channel_external_id IS DISTINCT FROM OLD.channel_external_id
     OR NEW.evidence IS DISTINCT FROM OLD.evidence
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at THEN
    RAISE EXCEPTION 'account_link_review_case %: evidence is immutable', OLD.review_case_id;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER account_link_review_transition
BEFORE UPDATE ON account_link_review_case
FOR EACH ROW EXECUTE FUNCTION account_link_review_transition();

CREATE FUNCTION account_link_review_no_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'account_link_review_case %: review cases are never deleted', OLD.review_case_id;
END;
$$;

CREATE TRIGGER account_link_review_no_delete
BEFORE DELETE ON account_link_review_case
FOR EACH ROW EXECUTE FUNCTION account_link_review_no_delete();

-- Deny by default, like every CORE table: CORE's own role is the only reader.
ALTER TABLE account_link_review_case ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0027_account_link_review')
ON CONFLICT (version) DO NOTHING;

COMMIT;
