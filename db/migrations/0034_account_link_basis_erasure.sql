-- WASLA CORE — migration 0034: erasing the contact basis of a product account (ADR 0035)
-- Forward only. Replaces two trigger function bodies and adds one nullable
-- column, `identity_link.erasure_requested_at`; no table, index or trigger is
-- added or dropped.
-- Rollback: db/migrations/0034_account_link_basis_erasure.down.sql
--
-- Why.
--
-- When a person is erased in a product, CORE still held the raw contact the
-- product had verified and sent it (a phone number, an e-mail address, a
-- Telegram user id) in `account_link.basis_external_id` and
-- `account_link_review_case.channel_external_id`, and the triggers of 0026 and
-- 0028 refused every rewrite of either. Unlinking keeps the row as history,
-- with the raw value in it.
--
-- What.
--
-- One more permitted move per table, and only one: the raw value may be
-- replaced by the erasure marker `erased:<row id>`, once, with every other
-- column unchanged. The marker reveals nothing about the value it replaced and
-- is unique per row. Rows are still never deleted (the no-delete triggers are
-- untouched), so the history of which accounts were linked, when and to which
-- identity survives; only the contact it rested on does not.
--
--   account_link              only an UNLINKED row may be erased (the service
--                             unlinks first, in the same transaction), and an
--                             erased row is final.
--   account_link_review_case  erasure is allowed in any status and changes
--                             nothing about the case's handling or decision.
--
-- `identity_link` carries no trigger; the service rewrites its `external_id`
-- to the same marker shape when no active account link rests on it any more.
--
-- `identity_link.erasure_requested_at` (review on #153): when a product erases
-- an account whose channel link something else still holds (another product's
-- active link, or MOVE's legacy key), the link cannot be erased yet. The
-- column records that an erasure asked for it, so a later erasure re-checks it
-- and erases the raw value once nothing holds it. Without it, the account's own
-- rows no longer carry the raw value and a repeat erasure could not find the
-- link again. Nullable, no default, no backfill: every existing row is "never
-- asked".

BEGIN;

ALTER TABLE identity_link ADD COLUMN IF NOT EXISTS erasure_requested_at timestamptz;

CREATE OR REPLACE FUNCTION account_link_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  marker text := 'erased:' || OLD.account_link_id::text;
BEGIN
  IF OLD.basis_external_id = marker THEN
    RAISE EXCEPTION 'account_link %: an erased link is final', OLD.account_link_id;
  END IF;
  IF OLD.status = 'unlinked' THEN
    -- The one move an unlinked link still has: its raw basis becomes the marker.
    IF NEW.basis_external_id = marker
       AND NEW.status = 'unlinked'
       AND NEW.identity_id IS NOT DISTINCT FROM OLD.identity_id
       AND NEW.system IS NOT DISTINCT FROM OLD.system
       AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id
       AND NEW.basis_channel_type IS NOT DISTINCT FROM OLD.basis_channel_type
       AND NEW.basis_verified_at IS NOT DISTINCT FROM OLD.basis_verified_at
       AND NEW.linked_at IS NOT DISTINCT FROM OLD.linked_at
       AND NEW.unlinked_at IS NOT DISTINCT FROM OLD.unlinked_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'account_link %: an unlinked link is final', OLD.account_link_id;
  END IF;
  IF NEW.status <> 'unlinked'
     OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
     OR NEW.system IS DISTINCT FROM OLD.system
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.basis_channel_type IS DISTINCT FROM OLD.basis_channel_type
     OR NEW.basis_external_id IS DISTINCT FROM OLD.basis_external_id
     OR NEW.basis_verified_at IS DISTINCT FROM OLD.basis_verified_at
     OR NEW.linked_at IS DISTINCT FROM OLD.linked_at THEN
    RAISE EXCEPTION 'account_link %: only active -> unlinked is allowed', OLD.account_link_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION account_link_review_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
  decided boolean;
BEGIN
  -- Erasure (0034): the raw channel identifier becomes `erased:<id>`, once, and
  -- nothing else about the case moves in the same statement.
  IF NEW.channel_external_id IS DISTINCT FROM OLD.channel_external_id
     AND NEW.channel_external_id = 'erased:' || OLD.review_case_id::text THEN
    IF (to_jsonb(NEW) - 'channel_external_id') IS DISTINCT FROM (to_jsonb(OLD) - 'channel_external_id') THEN
      RAISE EXCEPTION 'account_link_review_case %: an erasure changes only the channel identifier',
        OLD.review_case_id;
    END IF;
    RETURN NEW;
  END IF;

  -- From here on, the body of 0028 unchanged.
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

  IF NEW.evidence IS DISTINCT FROM OLD.evidence THEN
    RAISE EXCEPTION 'account_link_review_case %: evidence is immutable', OLD.review_case_id;
  END IF;

  IF OLD.status = NEW.status THEN
    IF NEW.decision IS DISTINCT FROM OLD.decision
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason
       OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
       OR NEW.resolved_by_principal_id IS DISTINCT FROM OLD.resolved_by_principal_id THEN
      RAISE EXCEPTION 'account_link_review_case %: decision is immutable outside a deciding transition',
        OLD.review_case_id;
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

  decided := NEW.status IN ('resolved_upheld', 'resolved_dismissed');
  IF NOT decided AND (
       NEW.decision IS DISTINCT FROM OLD.decision
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason
       OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
       OR NEW.resolved_by_principal_id IS DISTINCT FROM OLD.resolved_by_principal_id) THEN
    RAISE EXCEPTION 'account_link_review_case %: decision is immutable outside a deciding transition',
      OLD.review_case_id;
  END IF;

  RETURN NEW;
END;
$$;

INSERT INTO schema_migrations (version) VALUES ('0034_account_link_basis_erasure')
ON CONFLICT (version) DO NOTHING;

COMMIT;
