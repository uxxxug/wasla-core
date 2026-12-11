-- Rolls back 0025. The old primary key (method, scope, key) cannot hold two
-- callers' records for the same key, so every record whose key another caller
-- also used is dropped first: those are retry records, at most 24 hours old,
-- and the cost is that a retry under such a key runs again. Rolling back also
-- reopens the cross-caller replay 0025 closed.

BEGIN;

DELETE FROM idempotency_key k
 WHERE EXISTS (
   SELECT 1 FROM idempotency_key o
    WHERE o.method = k.method AND o.scope = k.scope AND o.key = k.key
      AND o.caller <> k.caller
 );

ALTER TABLE idempotency_key DROP CONSTRAINT IF EXISTS idempotency_key_pkey;
ALTER TABLE idempotency_key
    ADD CONSTRAINT idempotency_key_pkey PRIMARY KEY (method, scope, key);
ALTER TABLE idempotency_key DROP COLUMN IF EXISTS caller;

DELETE FROM schema_migrations WHERE version = '0025_idempotency_key_caller';

COMMIT;
