-- WASLA CORE — migration 0023: the trust network (relationships, circles, endorsements)
-- Forward only, additive. Five tables, all owned by CORE. None belongs to MOVE or MARKET.
-- Rollback: db/migrations/0023_trust_network.down.sql
-- Decision: ADR 0326 (the network rules, settled in MOVE's WR-64 and adopted here)
--
-- What this is.
--
-- The social graph a person keeps: who they saved, restricted or blocked; the
-- circles they made and who accepted an invitation to one; and the endorsements
-- they gave and received. It arrived from MOVE's `WR-64`, which had settled the
-- rules — six relationship levels in a fixed precedence, invitation-only
-- circles, endorsements needing two separate consents — against a monorepo that
-- was about to be split. CORE owns the graph because the graph is about a
-- person, and a person is the one thing CORE already owns across all three
-- systems.
--
-- What changes on the way in is the vocabulary. MOVE's two role words do not
-- appear in any column here: the graph joins on `identity_id`, the same key
-- every other CORE table joins on, and a role badge stays with the system that
-- issues it. A second copy of that vocabulary inside CORE would make CORE the
-- owner of a distinction it does not define and cannot keep true.
--
-- `circle_type` exists and admits exactly one value. It is not speculation about
-- future circle kinds: MOVE's table had the column, its overview reads it, and
-- dropping it here would have meant rewriting a reader that works to prove a
-- point about vocabulary. Constrained to `personal_group` so that a second value
-- is a migration decision rather than a string somebody typed.
--
-- What this migration deliberately does not do.
--
--  * It publishes no event. Nothing outside CORE consumes the graph yet, and an
--    event contract written before a consumer exists is a contract with no
--    evidence behind it. The audit trail is the record of change.
--  * It creates no cross-database read and no reference to a MOVE table. The
--    levels `ACTIVE_ENGAGEMENT` and `VERIFIED_COUNTERPART` will arrive as events
--    from MOVE into a projection in this database, never as a query against it.
--
-- The two rules that are visible in the constraints and not only in the code:
--
--  * **A relationship row points both ways at the same time.** `created_at` and
--    `updated_at` are both NOT NULL, because a row without a history cannot be
--    ordered against another, and the overview is a list.
--  * **A membership is either an invitation or a membership, never both.**
--    `trust_circle_member_invitation_ck` couples the status to the timestamps:
--    an invitation has an expiry and no join time; a membership has a join time
--    and no expiry. Without that, "expired invitation" and "member who never
--    joined" become two states a reader has to guess between.
--
-- The consent log is append-only and has no update or delete statement anywhere
-- in the repository. It exists because the invite limits are counted from it:
-- "twenty invitations in the last 24 hours" is a query over what an actor did,
-- and a counter column would be a second truth that could disagree with it.
--
-- Every identity reference cascades on delete. An identity that is erased must
-- not leave a relationship row pointing at nobody: the visible-target rule says
-- an erased person is `not_found`, and a dangling row would instead make them a
-- name with no person behind it.

BEGIN;

CREATE TABLE trust_relationship (
  owner_identity_id uuid NOT NULL REFERENCES identity(identity_id) ON DELETE CASCADE,
  counterpart_identity_id uuid NOT NULL REFERENCES identity(identity_id) ON DELETE CASCADE,
  state text NOT NULL
    CONSTRAINT trust_relationship_state_ck CHECK (state IN ('saved', 'restricted', 'blocked')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (owner_identity_id, counterpart_identity_id),
  CONSTRAINT trust_relationship_distinct_ck CHECK (owner_identity_id <> counterpart_identity_id)
);

COMMENT ON TABLE trust_relationship IS
  'What one identity has decided about another: saved, restricted or blocked. One row per (owner, counterpart); the reverse direction is a separate row, because a block is one-sided in the data and mutual only in its effect.';
COMMENT ON COLUMN trust_relationship.state IS
  'saved | restricted | blocked. Derived levels (circle member, request pending) are computed from circle_members and are never stored here.';
COMMENT ON CONSTRAINT trust_relationship_distinct_ck ON trust_relationship IS
  'A person relating to themselves is not a fact worth storing, and it would make the block cascade recurse into its own row.';

CREATE INDEX trust_relationship_counterpart_idx
  ON trust_relationship (counterpart_identity_id);

CREATE TABLE trust_circle (
  circle_id uuid PRIMARY KEY,
  owner_identity_id uuid NOT NULL REFERENCES identity(identity_id) ON DELETE CASCADE,
  name text NOT NULL,
  circle_type text NOT NULL DEFAULT 'personal_group'
    CONSTRAINT trust_circle_type_ck CHECK (circle_type = 'personal_group'),
  created_at timestamptz NOT NULL,
  CONSTRAINT trust_circle_name_ck CHECK (length(btrim(name)) BETWEEN 1 AND 40)
);

COMMENT ON TABLE trust_circle IS
  'A personal group owned by one identity. Membership is invitation-only: the owner invites, the invitee accepts, and nothing is inferred from silence.';
COMMENT ON COLUMN trust_circle.circle_type IS
  'Exactly one value today (`personal_group`). Constrained so that a new kind of circle is a migration decision, not a string that a caller typed.';

CREATE INDEX trust_circle_owner_idx ON trust_circle (owner_identity_id);

CREATE TABLE trust_circle_member (
  circle_id uuid NOT NULL REFERENCES trust_circle(circle_id) ON DELETE CASCADE,
  member_identity_id uuid NOT NULL REFERENCES identity(identity_id) ON DELETE CASCADE,
  status text NOT NULL
    CONSTRAINT trust_circle_member_status_ck CHECK (status IN ('invited', 'active')),
  invited_by_identity_id uuid REFERENCES identity(identity_id) ON DELETE SET NULL,
  note text,
  hidden_from_member boolean NOT NULL DEFAULT false,
  invited_at timestamptz NOT NULL,
  expires_at timestamptz,
  joined_at timestamptz,
  notification_policy text NOT NULL DEFAULT 'all'
    CONSTRAINT trust_circle_member_policy_ck CHECK (notification_policy IN ('all', 'important', 'none')),
  PRIMARY KEY (circle_id, member_identity_id),
  CONSTRAINT trust_circle_member_invitation_ck CHECK (
    (status = 'invited' AND expires_at IS NOT NULL AND joined_at IS NULL)
    OR (status = 'active' AND expires_at IS NULL AND joined_at IS NOT NULL)
  ),
  CONSTRAINT trust_circle_member_note_ck CHECK (note IS NULL OR length(note) <= 140)
);

COMMENT ON TABLE trust_circle_member IS
  'One row per (circle, person), either a live invitation or a membership. A seat is occupied by an active member or a live invitation, which is why the status and the timestamps are constrained together.';
COMMENT ON COLUMN trust_circle_member.hidden_from_member IS
  'Set when the invited person had restricted the inviter: the invitation exists and occupies a seat, but is not shown to them and cannot be answered. Telling either side would reveal the restriction.';
COMMENT ON COLUMN trust_circle_member.expires_at IS
  'Invitation expiry (seven days from invited_at). NULL for an active member, by trust_circle_member_invitation_ck.';
COMMENT ON CONSTRAINT trust_circle_member_invitation_ck ON trust_circle_member IS
  'An invitation has an expiry and no join time; a membership has a join time and no expiry. Stating it once stops "expired invitation" and "member who never joined" from being two states a reader must guess between.';

CREATE INDEX trust_circle_member_person_idx
  ON trust_circle_member (member_identity_id);
CREATE INDEX trust_circle_member_invited_idx
  ON trust_circle_member (invited_by_identity_id, invited_at);

CREATE TABLE trust_consent_log (
  consent_id uuid PRIMARY KEY,
  circle_id uuid,
  actor_identity_id uuid REFERENCES identity(identity_id) ON DELETE SET NULL,
  subject_identity_id uuid REFERENCES identity(identity_id) ON DELETE SET NULL,
  action text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT trust_consent_log_action_ck CHECK (length(btrim(action)) > 0)
);

COMMENT ON TABLE trust_consent_log IS
  'Append-only record of what an actor did to a circle: invitations sent, answered, withdrawn, removed. It is the source of the 24-hour invite limit and is never updated or deleted.';
COMMENT ON COLUMN trust_consent_log.circle_id IS
  'The circle the action was about, held as a plain uuid and not as a foreign key: the log is a record of what happened, and a circle deleted later does not un-happen the invitation. Referencing the circle would make the log`s rows cascade with it — a history that disappears is not a history — and would let an erased circle rewrite the count the limit is computed from.';
COMMENT ON COLUMN trust_consent_log.actor_identity_id IS
  'Nullable only so that an erased identity leaves the count intact. The action still happened.';

CREATE INDEX trust_consent_log_actor_idx ON trust_consent_log (actor_identity_id, created_at);
CREATE INDEX trust_consent_log_circle_idx ON trust_consent_log (circle_id);

CREATE TABLE trust_endorsement (
  endorser_identity_id uuid NOT NULL REFERENCES identity(identity_id) ON DELETE CASCADE,
  subject_identity_id uuid NOT NULL REFERENCES identity(identity_id) ON DELETE CASCADE,
  endorser_consented_at timestamptz NOT NULL,
  subject_consented_at timestamptz,
  endorser_revoked_at timestamptz,
  subject_revoked_at timestamptz,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (endorser_identity_id, subject_identity_id),
  CONSTRAINT trust_endorsement_distinct_ck CHECK (endorser_identity_id <> subject_identity_id),
  CONSTRAINT trust_endorsement_answer_ck CHECK (
    subject_consented_at IS NULL OR subject_revoked_at IS NULL
  )
);

COMMENT ON TABLE trust_endorsement IS
  'One person speaking well of another, shown only while both consents stand: the endorser gave it and has not withdrawn, and the person spoken about accepted it and has not hidden it.';
COMMENT ON COLUMN trust_endorsement.endorser_revoked_at IS
  'The endorser withdrew. Giving again after this is a new endorsement: endorser_consented_at is moved forward rather than claimed as continuous.';
COMMENT ON COLUMN trust_endorsement.subject_revoked_at IS
  'The person spoken about hid it. Hiding never deletes the row: the endorser is not told, and the consent log keeps the answer.';
COMMENT ON CONSTRAINT trust_endorsement_answer_ck ON trust_endorsement IS
  'Accepting and hiding are exclusive states. Without this constraint a row could claim the person accepted an endorsement they had hidden, and "which one is current" would be a timestamp comparison at every read.';

CREATE INDEX trust_endorsement_subject_idx ON trust_endorsement (subject_identity_id);

-- Migration 0006 enabled deny-by-default RLS from a hardcoded list, so a new
-- table does not inherit it (the same reason 0008, 0010, 0012, 0013, 0018 and
-- 0022 enable it explicitly).
ALTER TABLE trust_relationship ENABLE ROW LEVEL SECURITY;
ALTER TABLE trust_circle ENABLE ROW LEVEL SECURITY;
ALTER TABLE trust_circle_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE trust_consent_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE trust_endorsement ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0023_trust_network')
ON CONFLICT (version) DO NOTHING;

COMMIT;
