-- WASLA CORE — migration 0028: review case immutability in every update path
-- Forward only, replaces one function body; no table, column or trigger changes.
-- Rollback: db/migrations/0028_account_link_review_immutability.down.sql
--
-- What was wrong.
--
-- `account_link_review_transition()` from 0027 let a same-status UPDATE through
-- after checking only the identity columns: an UPDATE that left `status` alone
-- could rewrite `evidence`, the decision, the decision reason, `resolved_at` or
-- `resolved_by_principal_id` and the trigger returned NEW without looking. The
-- service never issues such a write, but the trigger exists precisely because
-- the service is not the only writer the database has to survive: a direct SQL
-- statement, a repair script or a second code path could rewrite the evidence a
-- decision was based on and leave no transition in the audit trail.
--
-- What this migration does.
--
-- 1. The identity of a case and the evidence it opened on are immutable in
--    every UPDATE, whether the status changes or not. (0027 checked the
--    identity in both paths but the evidence only when the status changed.)
-- 2. A decision — `decision`, `decision_reason`, `resolved_at`,
--    `resolved_by_principal_id` — may be written only by a transition that
--    lands on a resolved status. Every other transition must carry the previous
--    values unchanged, which is what lets a reopened case keep the decision it
--    appeals instead of silently losing it or rewriting it.
-- 3. Without a status change, neither the evidence nor any decision field may
--    move. A same-status UPDATE is only the operational refresh the service
--    already performs: reassignment, handling timestamps, and the columns the
--    table's CHECK constraints define for the current status.
--
-- The six states and the transition table are unchanged; this closes a write
-- path inside them, it does not widen them.

BEGIN;

CREATE OR REPLACE FUNCTION account_link_review_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
  decided boolean;
BEGIN
  -- The identity of the case is fixed when it opens. Checked before the status
  -- comparison so that no update path can reach a RETURN NEW with it changed.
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

  -- The evidence a case was opened on never changes; only its handling does.
  IF NEW.evidence IS DISTINCT FROM OLD.evidence THEN
    RAISE EXCEPTION 'account_link_review_case %: evidence is immutable', OLD.review_case_id;
  END IF;

  IF OLD.status = NEW.status THEN
    -- Not a transition: only the operational fields a live case may refresh.
    -- Anything that records a finding is refused here rather than trusted to
    -- the caller, because a same-status write produces no transition to audit.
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

  -- Only the transition that resolves the case writes the decision. A reopened
  -- case keeps the decision it appeals, and no other move may rewrite it.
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

INSERT INTO schema_migrations (version) VALUES ('0028_account_link_review_immutability')
ON CONFLICT (version) DO NOTHING;

COMMIT;
