-- Rollback for migration 0023.
--
-- Removes the five trust tables. They hold a person's own graph — who they
-- saved, blocked, invited into a circle, endorsed — and none of it can be
-- re-derived from anything else in CORE: there is no upstream copy once MOVE's
-- WR-64 tables are no longer the system of record. The rollback therefore
-- refuses while rows exist rather than silently discarding decisions people
-- made about each other, and the operator doing it has to say out loud that
-- the graph is being thrown away.
--
-- Tables are dropped in dependency order (consent log and memberships before
-- circles, endorsements and relationships are independent).

BEGIN;

DO $guard$
DECLARE
  held bigint;
BEGIN
  SELECT
    (SELECT count(*) FROM trust_relationship)
    + (SELECT count(*) FROM trust_circle)
    + (SELECT count(*) FROM trust_circle_member)
    + (SELECT count(*) FROM trust_consent_log)
    + (SELECT count(*) FROM trust_endorsement)
  INTO held;
  IF held > 0 THEN
    RAISE EXCEPTION
      'refusing to roll back 0023: % trust row(s) exist; the social graph is not derivable from any other table',
      held;
  END IF;
END
$guard$;

DROP TABLE IF EXISTS trust_consent_log;
DROP TABLE IF EXISTS trust_circle_member;
DROP TABLE IF EXISTS trust_circle;
DROP TABLE IF EXISTS trust_endorsement;
DROP TABLE IF EXISTS trust_relationship;

DELETE FROM schema_migrations WHERE version = '0023_trust_network';

COMMIT;
