-- 0025: an Idempotency-Key record belongs to the caller that made it.
--
-- Until now a record was keyed by (method, scope, key) only. Replay happens
-- before the handler — and so before the handler's permission check — which
-- meant a second principal that sent the same key and the same body on the
-- same route was answered with the *first* principal's recorded response.
-- Measured on `main`: a principal with no membership, refused 403 on
-- POST /v1/organizations under a fresh key, was answered 201 with another
-- caller's organization under that caller's key. The record now carries the
-- caller and the primary key includes it, so two callers' keys never meet.
--
-- Rows recorded before this migration have no caller CORE can name. They are
-- given 'unattributed', which no caller is (`retryCaller` answers a principal
-- id or 'anonymous'), so they are never replayed to anyone and expire within
-- the 24-hour retention like every other record. The cost is that a retry
-- straddling the deploy runs again instead of being collapsed.

BEGIN;

ALTER TABLE idempotency_key ADD COLUMN IF NOT EXISTS caller text;
UPDATE idempotency_key SET caller = 'unattributed' WHERE caller IS NULL;
ALTER TABLE idempotency_key ALTER COLUMN caller SET NOT NULL;

COMMENT ON COLUMN idempotency_key.caller IS
  'Who made the recorded request: the authenticated principal id, or ''anonymous'' on a route that needs no credential. Part of the primary key, so one caller''s key is never answered from another caller''s record. ''unattributed'' marks rows recorded before 0025, which match no caller.';

ALTER TABLE idempotency_key DROP CONSTRAINT IF EXISTS idempotency_key_pkey;
ALTER TABLE idempotency_key
    ADD CONSTRAINT idempotency_key_pkey PRIMARY KEY (caller, method, scope, key);

INSERT INTO schema_migrations (version, applied_at)
VALUES ('0025_idempotency_key_caller', now())
ON CONFLICT (version) DO NOTHING;

COMMIT;
