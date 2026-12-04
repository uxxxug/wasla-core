/**
 * Postgres adapter for the trust ports.
 *
 * The only statement here that reaches outside this module's tables is the
 * handle lookup, and it joins exactly two CORE tables: `identity_public_handle`
 * for the code and `identity` for the name and status. Nothing joins a MOVE or
 * MARKET table — ADR 0339 forbids the cross-database read, and the graph is
 * keyed by identity precisely so that no such read is ever needed.
 *
 * Statements that change a row run on the transaction's client (`runner`), so
 * the row, its consent entry and its audit entry commit together. Statements
 * that only read run on the pool.
 */

import {
  iso,
  isoRequired,
  runner,
  type Queryable,
} from "../../platform/persistence/postgres.js";
import type { TransactionScope } from "../../platform/persistence/transaction.js";
import type {
  Circle,
  CircleMember,
  ConsentEntry,
  Endorsement,
  Relationship,
  TrustIdentity,
} from "./domain.js";
import type { TrustRepository } from "./repository.js";

interface IdentityRow {
  identity_id: string;
  display_name: string | null;
  status: "active" | "suspended" | "merged";
}
interface HandleRow {
  wasla_code: string;
}
interface RelationshipRow {
  owner_identity_id: string;
  counterpart_identity_id: string;
  state: "saved" | "restricted" | "blocked";
  created_at: Date | string;
  updated_at: Date | string;
}
interface CircleRow {
  circle_id: string;
  owner_identity_id: string;
  name: string;
  circle_type: "personal_group";
  created_at: Date | string;
}
interface MemberRow {
  circle_id: string;
  member_identity_id: string;
  status: "invited" | "active";
  invited_by_identity_id: string | null;
  note: string | null;
  hidden_from_member: boolean;
  invited_at: Date | string;
  expires_at: Date | string | null;
  joined_at: Date | string | null;
  notification_policy: "all" | "important" | "none";
}
interface ConsentRow {
  consent_id: string;
  circle_id: string | null;
  actor_identity_id: string | null;
  subject_identity_id: string | null;
  action: string;
  created_at: Date | string;
}
interface EndorsementRow {
  endorser_identity_id: string;
  subject_identity_id: string;
  endorser_consented_at: Date | string;
  subject_consented_at: Date | string | null;
  endorser_revoked_at: Date | string | null;
  subject_revoked_at: Date | string | null;
  updated_at: Date | string;
}

const toRelationship = (row: RelationshipRow): Relationship => ({
  owner_identity_id: row.owner_identity_id,
  counterpart_identity_id: row.counterpart_identity_id,
  state: row.state,
  created_at: isoRequired(row.created_at),
  updated_at: isoRequired(row.updated_at),
});
const toCircle = (row: CircleRow): Circle => ({
  circle_id: row.circle_id,
  owner_identity_id: row.owner_identity_id,
  name: row.name,
  circle_type: row.circle_type,
  created_at: isoRequired(row.created_at),
});
const toMember = (row: MemberRow): CircleMember => ({
  circle_id: row.circle_id,
  member_identity_id: row.member_identity_id,
  status: row.status,
  invited_by_identity_id: row.invited_by_identity_id,
  note: row.note,
  hidden_from_member: row.hidden_from_member,
  invited_at: isoRequired(row.invited_at),
  expires_at: iso(row.expires_at),
  joined_at: iso(row.joined_at),
  notification_policy: row.notification_policy,
});
const toConsent = (row: ConsentRow): ConsentEntry => ({
  consent_id: row.consent_id,
  circle_id: row.circle_id,
  actor_identity_id: row.actor_identity_id,
  subject_identity_id: row.subject_identity_id,
  action: row.action,
  created_at: isoRequired(row.created_at),
});
const toEndorsement = (row: EndorsementRow): Endorsement => ({
  endorser_identity_id: row.endorser_identity_id,
  subject_identity_id: row.subject_identity_id,
  endorser_consented_at: isoRequired(row.endorser_consented_at),
  subject_consented_at: iso(row.subject_consented_at),
  endorser_revoked_at: iso(row.endorser_revoked_at),
  subject_revoked_at: iso(row.subject_revoked_at),
  updated_at: isoRequired(row.updated_at),
});

const IDENTITY = `identity_id, display_name, status`;
const HANDLE = `wasla_code`;

const RELATIONSHIP = `owner_identity_id, counterpart_identity_id, state, created_at, updated_at`;
const CIRCLE = `circle_id, owner_identity_id, name, circle_type, created_at`;
const MEMBER = `circle_id, member_identity_id, status, invited_by_identity_id, note,
  hidden_from_member, invited_at, expires_at, joined_at, notification_policy`;
const CONSENT = `consent_id, circle_id, actor_identity_id, subject_identity_id, action, created_at`;
const ENDORSEMENT = `endorser_identity_id, subject_identity_id, endorser_consented_at,
  subject_consented_at, endorser_revoked_at, subject_revoked_at, updated_at`;

export class PgTrustRepository implements TrustRepository {
  constructor(private readonly pool: Queryable) {}

  /**
   * A code resolves only to a person CORE still considers present. `erased` and
   * `merged` rows are excluded here rather than filtered by the caller: a
   * merged identity has a survivor to follow, and an erased one must not be
   * reachable by the code printed on their card. A code that no longer resolves
   * (because the alias changed) looks exactly like a code nobody holds.
   */
  async findIdentityByCode(wasla_code: string): Promise<TrustIdentity | undefined> {
    // Two reads rather than a join. The handle table answers which identity
    // owns the code; the identity read answers whether it is still a person
    // this graph may name. Keeping them apart is what makes "a code that
    // resolves to an erased identity" and "a code nobody holds" the same
    // absence in one obvious place.
    const result = await this.pool.query<{ identity_id: string }>(
      `select identity_id from identity_public_handle where wasla_code = $1`,
      [wasla_code],
    );
    const owner = result.rows[0];
    return owner ? this.getIdentityBrief(owner.identity_id) : undefined;
  }

  async getIdentityBrief(identity_id: string): Promise<TrustIdentity | undefined> {
    if (!identity_id) return undefined;
    const result = await this.pool.query<IdentityRow>(
      `select ${IDENTITY} from identity where identity_id = $1`,
      [identity_id],
    );
    const row = result.rows[0];
    if (!row || row.status !== "active") return undefined;
    const handle = await this.pool.query<HandleRow>(
      `select ${HANDLE} from identity_public_handle where identity_id = $1`,
      [identity_id],
    );
    const wasla_code = handle.rows[0]?.wasla_code;
    // An identity with no handle yet cannot be named on a card, and a blank
    // code would be worse than an absent one.
    if (!wasla_code) return undefined;
    return { identity_id: row.identity_id, wasla_code, display_name: row.display_name };
  }

  async getRelationship(owner: string, counterpart: string): Promise<Relationship | undefined> {
    const result = await this.pool.query<RelationshipRow>(
      `select ${RELATIONSHIP} from trust_relationship
        where owner_identity_id = $1 and counterpart_identity_id = $2`,
      [owner, counterpart],
    );
    const row = result.rows[0];
    return row ? toRelationship(row) : undefined;
  }

  async putRelationship(relationship: Relationship, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into trust_relationship (${RELATIONSHIP}) values ($1,$2,$3,$4,$5)
       on conflict (owner_identity_id, counterpart_identity_id) do update
         set state = excluded.state,
             updated_at = excluded.updated_at`,
      [
        relationship.owner_identity_id,
        relationship.counterpart_identity_id,
        relationship.state,
        relationship.created_at,
        relationship.updated_at,
      ],
    );
  }

  async deleteRelationship(
    owner: string,
    counterpart: string,
    scope: TransactionScope,
  ): Promise<void> {
    await runner(this.pool, scope).query(
      `delete from trust_relationship
        where owner_identity_id = $1 and counterpart_identity_id = $2`,
      [owner, counterpart],
    );
  }

  async listRelationships(owner: string): Promise<readonly Relationship[]> {
    const result = await this.pool.query<RelationshipRow>(
      `select ${RELATIONSHIP} from trust_relationship
        where owner_identity_id = $1
        order by updated_at desc, counterpart_identity_id collate "C"`,
      [owner],
    );
    return result.rows.map(toRelationship);
  }

  async insertCircle(circle: Circle, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into trust_circle (${CIRCLE}) values ($1,$2,$3,$4,$5)`,
      [
        circle.circle_id,
        circle.owner_identity_id,
        circle.name,
        circle.circle_type,
        circle.created_at,
      ],
    );
  }

  async getCircle(circle_id: string): Promise<Circle | undefined> {
    const result = await this.pool.query<CircleRow>(
      `select ${CIRCLE} from trust_circle where circle_id = $1`,
      [circle_id],
    );
    const row = result.rows[0];
    return row ? toCircle(row) : undefined;
  }

  /**
   * Members are removed by the schema's cascade; the statement says so anyway,
   * because a reader of this method should not have to go and check whether the
   * foreign key cascades to believe the circle is gone with its members.
   */
  async deleteCircle(circle_id: string, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(`delete from trust_circle_member where circle_id = $1`, [
      circle_id,
    ]);
    await runner(this.pool, scope).query(`delete from trust_circle where circle_id = $1`, [
      circle_id,
    ]);
  }

  /** Circles the person owns, plus circles where they are an active member. */
  async listCirclesFor(identity_id: string): Promise<readonly Circle[]> {
    const result = await this.pool.query<CircleRow>(
      `select ${CIRCLE.split(", ")
        .map((column) => `c.${column}`)
        .join(", ")}
         from trust_circle c
        where c.owner_identity_id = $1
           or exists (
                select 1 from trust_circle_member m
                 where m.circle_id = c.circle_id
                   and m.member_identity_id = $1
                   and m.status = 'active'
              )
        order by c.created_at, c.circle_id collate "C"`,
      [identity_id],
    );
    return result.rows.map(toCircle);
  }

  async countCirclesOwned(identity_id: string): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `select count(*)::text as count from trust_circle where owner_identity_id = $1`,
      [identity_id],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async getMember(circle_id: string, member_id: string): Promise<CircleMember | undefined> {
    const result = await this.pool.query<MemberRow>(
      `select ${MEMBER} from trust_circle_member
        where circle_id = $1 and member_identity_id = $2`,
      [circle_id, member_id],
    );
    const row = result.rows[0];
    return row ? toMember(row) : undefined;
  }

  async putMember(member: CircleMember, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into trust_circle_member (${MEMBER}) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (circle_id, member_identity_id) do update
         set status = excluded.status,
             note = excluded.note,
             hidden_from_member = excluded.hidden_from_member,
             expires_at = excluded.expires_at,
             joined_at = excluded.joined_at,
             notification_policy = excluded.notification_policy`,
      [
        member.circle_id,
        member.member_identity_id,
        member.status,
        member.invited_by_identity_id,
        member.note,
        member.hidden_from_member,
        member.invited_at,
        member.expires_at,
        member.joined_at,
        member.notification_policy,
      ],
    );
  }

  async deleteMember(circle_id: string, member_id: string, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(
      `delete from trust_circle_member where circle_id = $1 and member_identity_id = $2`,
      [circle_id, member_id],
    );
  }

  async listMembers(circle_id: string): Promise<readonly CircleMember[]> {
    const result = await this.pool.query<MemberRow>(
      `select ${MEMBER} from trust_circle_member
        where circle_id = $1
        order by invited_at, member_identity_id collate "C"`,
      [circle_id],
    );
    return result.rows.map(toMember);
  }

  async listMembershipsFor(identity_id: string): Promise<readonly CircleMember[]> {
    const result = await this.pool.query<MemberRow>(
      `select ${MEMBER} from trust_circle_member
        where member_identity_id = $1
        order by invited_at, circle_id collate "C"`,
      [identity_id],
    );
    return result.rows.map(toMember);
  }

  /** An active member or a live invitation occupies a seat. A lapsed one does not. */
  async countSeats(circle_id: string, now: Date): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `select count(*)::text as count from trust_circle_member
        where circle_id = $1
          and (status = 'active' or (status = 'invited' and expires_at > $2))`,
      [circle_id, now.toISOString()],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async appendConsent(entry: ConsentEntry, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into trust_consent_log (${CONSENT}) values ($1,$2,$3,$4,$5,$6)`,
      [
        entry.consent_id,
        entry.circle_id,
        entry.actor_identity_id,
        entry.subject_identity_id,
        entry.action,
        entry.created_at,
      ],
    );
  }

  async listConsent(actor_id: string): Promise<readonly ConsentEntry[]> {
    const result = await this.pool.query<ConsentRow>(
      `select ${CONSENT} from trust_consent_log
        where actor_identity_id = $1
        order by created_at desc, action collate "C"`,
      [actor_id],
    );
    return result.rows.map(toConsent);
  }

  async countInvitationsSince(actor_id: string, since: Date): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `select count(*)::text as count from trust_consent_log
        where actor_identity_id = $1
          and action = 'circle.invite'
          and created_at > $2`,
      [actor_id, since.toISOString()],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async getEndorsement(endorser: string, subject: string): Promise<Endorsement | undefined> {
    const result = await this.pool.query<EndorsementRow>(
      `select ${ENDORSEMENT} from trust_endorsement
        where endorser_identity_id = $1 and subject_identity_id = $2`,
      [endorser, subject],
    );
    const row = result.rows[0];
    return row ? toEndorsement(row) : undefined;
  }

  async putEndorsement(endorsement: Endorsement, scope: TransactionScope): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into trust_endorsement (${ENDORSEMENT}) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (endorser_identity_id, subject_identity_id) do update
         set endorser_consented_at = excluded.endorser_consented_at,
             subject_consented_at = excluded.subject_consented_at,
             endorser_revoked_at = excluded.endorser_revoked_at,
             subject_revoked_at = excluded.subject_revoked_at,
             updated_at = excluded.updated_at`,
      [
        endorsement.endorser_identity_id,
        endorsement.subject_identity_id,
        endorsement.endorser_consented_at,
        endorsement.subject_consented_at,
        endorsement.endorser_revoked_at,
        endorsement.subject_revoked_at,
        endorsement.updated_at,
      ],
    );
  }

  async deleteEndorsement(
    endorser: string,
    subject: string,
    scope: TransactionScope,
  ): Promise<void> {
    await runner(this.pool, scope).query(
      `delete from trust_endorsement
        where endorser_identity_id = $1 and subject_identity_id = $2`,
      [endorser, subject],
    );
  }

  async listEndorsementsAbout(subject: string): Promise<readonly Endorsement[]> {
    const result = await this.pool.query<EndorsementRow>(
      `select ${ENDORSEMENT} from trust_endorsement
        where subject_identity_id = $1
        order by updated_at desc, endorser_identity_id collate "C"`,
      [subject],
    );
    return result.rows.map(toEndorsement);
  }

  async listEndorsementsBy(endorser: string): Promise<readonly Endorsement[]> {
    const result = await this.pool.query<EndorsementRow>(
      `select ${ENDORSEMENT} from trust_endorsement
        where endorser_identity_id = $1
        order by updated_at desc, subject_identity_id collate "C"`,
      [endorser],
    );
    return result.rows.map(toEndorsement);
  }
}
