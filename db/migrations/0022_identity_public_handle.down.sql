-- Rollback for migration 0022.
--
-- Removes `identity_public_handle`. In Phase 0 nothing writes to it, so the
-- rollback loses nothing. Once a producer exists this file must refuse when
-- rows are present, as 0018's does, because a handle somebody has printed on a
-- card cannot be re-derived: the code is random by construction.

BEGIN;

DO $guard$
DECLARE
  issued bigint;
BEGIN
  SELECT count(*) INTO issued FROM identity_public_handle;
  IF issued > 0 THEN
    RAISE EXCEPTION
      'refusing to roll back 0022: % public handle(s) exist; a Wasla ID is random and cannot be re-issued identically',
      issued;
  END IF;
END
$guard$;

DROP TABLE IF EXISTS identity_public_handle;

DELETE FROM schema_migrations WHERE version = '0022_identity_public_handle';

COMMIT;
