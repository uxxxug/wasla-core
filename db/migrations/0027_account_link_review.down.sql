-- Rollback for migration 0027.
--
-- A review case is the only record of a conflict that was raised and how it was
-- handled; it cannot be re-derived from anything else. The rollback refuses
-- while any case exists rather than discarding that history.

BEGIN;

DO $guard$
DECLARE
  held bigint;
BEGIN
  SELECT count(*) INTO held FROM account_link_review_case;
  IF held > 0 THEN
    RAISE EXCEPTION 'refusing to roll back 0027: % account_link_review_case row(s) exist', held;
  END IF;
END
$guard$;

DROP TRIGGER account_link_review_no_delete ON account_link_review_case;
DROP TRIGGER account_link_review_transition ON account_link_review_case;
DROP FUNCTION account_link_review_no_delete();
DROP FUNCTION account_link_review_transition();
DROP TABLE account_link_review_case;

DELETE FROM schema_migrations WHERE version = '0027_account_link_review';

COMMIT;
