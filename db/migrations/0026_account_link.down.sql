-- Rollback for migration 0026.
--
-- An account link is the only record of which product accounts belong to one
-- person; it cannot be re-derived. The rollback refuses while any link exists
-- (active or unlinked) rather than discarding that history.

BEGIN;

DO $guard$
DECLARE
  held bigint;
BEGIN
  SELECT count(*) INTO held FROM account_link;
  IF held > 0 THEN
    RAISE EXCEPTION 'refusing to roll back 0026: % account_link row(s) exist', held;
  END IF;
END
$guard$;

DROP TRIGGER account_link_no_delete ON account_link;
DROP TRIGGER account_link_transition ON account_link;
DROP FUNCTION account_link_no_delete();
DROP FUNCTION account_link_transition();
DROP TABLE account_link;

DELETE FROM schema_migrations WHERE version = '0026_account_link';

COMMIT;
