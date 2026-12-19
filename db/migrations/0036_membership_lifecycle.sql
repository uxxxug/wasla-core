-- WASLA CORE — migration 0036: a membership can change, end and expire (B-42)
-- Forward only, additive. No table here is owned by MOVE or MARKET.
-- Rollback: db/migrations/0036_membership_lifecycle.down.sql
--
-- What was true before this migration (measured on main b86b53e):
--
--   * `membership` had no lifecycle: no column said a membership had ended, so
--     a role, once granted, could not be taken away without deleting the row,
--     and deleting it would erase who held what and when;
--   * authorization decided from the roles `authenticate` had captured, so a
--     change to this table would not have reached a decision already holding
--     those claims anyway.
--
-- What this migration adds (owner decision 2026-12-19, B-42):
--
--   * `version`    — starts at 1; every change raises it by one, written
--                    conditionally on the version the writer read
--                    (`... WHERE membership_id = $1 AND version = $expected`),
--                    so two changes read from one version cannot both apply
--                    and claims minted under an older version are detectably
--                    stale;
--   * `revoked_at` — the membership ended at this instant. The row stays: it is
--                    history, and audit entries refer to it;
--   * `expires_at` — optional end without a write. NULL never expires; when
--                    set it must be after `created_at`.
--
-- Existing rows become version 1, never revoked, never expiring — exactly what
-- they meant before. No row is rewritten beyond the column defaults.

BEGIN;

ALTER TABLE membership
  ADD COLUMN IF NOT EXISTS version    integer     NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz NULL;

ALTER TABLE membership DROP CONSTRAINT IF EXISTS membership_version_check;
ALTER TABLE membership
  ADD CONSTRAINT membership_version_check CHECK (version >= 1);

ALTER TABLE membership DROP CONSTRAINT IF EXISTS membership_expires_after_created_check;
ALTER TABLE membership
  ADD CONSTRAINT membership_expires_after_created_check
  CHECK (expires_at IS NULL OR expires_at > created_at);

COMMENT ON COLUMN membership.version IS
  'B-42 (0036): raised by one on every change, written conditionally on the version read. Claims minted under an older version are stale and refused.';
COMMENT ON COLUMN membership.revoked_at IS
  'B-42 (0036): the membership ended at this instant and grants nothing after it. The row is kept as history.';
COMMENT ON COLUMN membership.expires_at IS
  'B-42 (0036): the membership grants nothing at or after this instant. NULL never expires.';

INSERT INTO schema_migrations (version) VALUES ('0036_membership_lifecycle')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
