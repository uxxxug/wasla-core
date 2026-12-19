-- WASLA CORE — migration 0037 down: restore the legacy-identity index.
--
-- Lossless: 0037 changed no row, so the index is rebuilt from the same data it
-- was built from in 0001. Restoring it does not restore the bridge — the code
-- that wrote and read the columns is gone; that is a code revert, not a schema
-- one.

BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS identity_legacy_idx
    ON identity (source_system, legacy_id)
    WHERE legacy_id IS NOT NULL;

COMMENT ON COLUMN identity.legacy_id IS NULL;
COMMENT ON COLUMN identity.source_system IS NULL;

DELETE FROM schema_migrations WHERE version = '0037_retire_legacy_identity';

COMMIT;
