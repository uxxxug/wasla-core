-- WASLA CORE — migration 0034 down: restore the 0026 and 0028 function bodies.
--
-- An erased row cannot be un-erased: the raw value is gone by design. The
-- rollback therefore restores only the stricter functions, and refuses while
-- an erased row exists, because the 0026 function would call such a row a
-- link whose basis was rewritten, which the history must not be made to say.

BEGIN;

DO $guard$
DECLARE
  held bigint;
BEGIN
  SELECT count(*) INTO held FROM account_link
   WHERE basis_external_id = 'erased:' || account_link_id::text;
  IF held > 0 THEN
    RAISE EXCEPTION 'refusing to roll back 0034: % erased account_link row(s) exist', held;
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION account_link_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'unlinked' THEN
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

ALTER TABLE identity_link DROP COLUMN IF EXISTS erasure_requested_at;

DELETE FROM schema_migrations WHERE version = '0034_account_link_basis_erasure';

COMMIT;
