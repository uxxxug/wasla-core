-- WASLA CORE — migration 0028 down: restore the 0027 transition function
-- Restores the function body exactly as 0027 created it. The defect it closes
-- comes back with it, which is the point of a truthful rollback.

BEGIN;

CREATE OR REPLACE FUNCTION account_link_review_transition() RETURNS trigger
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

DELETE FROM schema_migrations WHERE version = '0028_account_link_review_immutability';

COMMIT;
