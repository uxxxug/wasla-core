-- WASLA CORE — migration 0036 down: remove the membership lifecycle columns.
--
-- Fails closed. Dropping `revoked_at` or `expires_at` while any row uses them
-- would turn an ended membership back into a live one — a privilege restored
-- by a rollback. So the rollback refuses while any membership is revoked or
-- carries an expiry, or has ever changed (version > 1); an operator decides
-- what those rows should mean before rolling back. On a database where no
-- membership ever changed, nothing is lost.

BEGIN;

DO $guard$
DECLARE
  held bigint;
BEGIN
  SELECT count(*) INTO held FROM membership
   WHERE revoked_at IS NOT NULL OR expires_at IS NOT NULL OR version > 1;
  IF held > 0 THEN
    RAISE EXCEPTION 'refusing to roll back 0036: % membership row(s) were revoked, expire or changed', held;
  END IF;
END
$guard$;

ALTER TABLE membership DROP CONSTRAINT IF EXISTS membership_expires_after_created_check;
ALTER TABLE membership DROP CONSTRAINT IF EXISTS membership_version_check;
ALTER TABLE membership
  DROP COLUMN IF EXISTS revoked_at,
  DROP COLUMN IF EXISTS expires_at,
  DROP COLUMN IF EXISTS version;

DELETE FROM schema_migrations WHERE version = '0036_membership_lifecycle';

COMMIT;
