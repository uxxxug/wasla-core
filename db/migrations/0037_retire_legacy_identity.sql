-- WASLA CORE — migration 0037: retire the legacy-identity bridge (owner decision §6.2)
-- Forward only. Nothing is dropped that holds data; no row is changed.
-- Rollback: db/migrations/0037_retire_legacy_identity.down.sql
--
-- Owner decision (2026-12-19): WASLA starts with a new independent identity.
-- `identity.legacy_id` with `identity.source_system` was the bridge to a
-- legacy identity — MOVE's key, written by `move.identity.linked` and looked up
-- through `identity_legacy_idx` by the MOVE erase path. Both are gone from the
-- code: CORE no longer consumes `move.identity.linked`, publishes
-- `core.identity.linked`, accepts `source_system`/`legacy_id` on
-- `POST /v1/identities`, or serves `POST /v1/legacy-identities/erase`.
--
-- Why the columns are kept rather than dropped: rows written before the
-- decision hold MOVE keys and the product that created them. That is
-- historical record, and dropping a column is not reversible. So:
--
--   * the columns stay, untouched; no code reads them, and every identity CORE
--     writes from now on carries `source_system = 'wasla-core'` and
--     `legacy_id = NULL` (`RETIRED_IDENTITY_COLUMNS`); an update never names
--     them, so a historical value is neither changed nor erased by CORE;
--   * `identity_legacy_idx` is dropped: it existed only so a legacy key could
--     be imported once and found again. An index holds no data of its own, and
--     the rollback recreates it from the same rows.
--
-- `organization.source_system`/`legacy_id` and `organization_legacy_idx` are
-- NOT touched: they are the idempotency key of `bootstrap:organization`
-- (`source_system = 'bootstrap'`), not a bridge to a legacy identity.
-- `reputation_signal.source_system` names the producing product and is not
-- touched either.

BEGIN;

DROP INDEX IF EXISTS identity_legacy_idx;

COMMENT ON COLUMN identity.legacy_id IS
  'Retired (0037, owner decision 6.2): a legacy identity key from before WASLA''s new independent identity. Kept as history; never read or written by CORE; NULL on every identity written since.';
COMMENT ON COLUMN identity.source_system IS
  'Retired (0037, owner decision 6.2): which system created the identity under the legacy bridge. Kept as history; never read by CORE; ''wasla-core'' on every identity written since.';

INSERT INTO schema_migrations (version) VALUES ('0037_retire_legacy_identity')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
