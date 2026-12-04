/**
 * Storage port for the trust graph, plus the in-memory reference adapter.
 *
 * The port is deliberately arithmetic-free: no "count members and insert if
 * under the limit" method, because a read-then-write limit is a limit that two
 * concurrent calls both pass. What the port does offer is the other half of the
 * answer: `lock` serialises the operations that share a subject, and the reads
 * that make a decision accept the transaction scope, so the count a write is
 * judged against is taken on the same connection, inside the same lock, as the
 * write itself. Counting is still a separate read; it is simply no longer a
 * read of a world another writer can change in between.
 *
 * Every write takes a `TransactionScope`, so the graph row and the audit entry
 * that describes it land together or not at all.
 */

import type { TransactionScope } from "../../platform/persistence/transaction.js";
import type { ReferenceKeys } from "../../platform/persistence/reference-keys.js";
import { journalMapWrite, journalOf } from "../../platform/persistence/transaction.js";
import { putRow } from "../../platform/persistence/row-rules.js";
import { descending, orderedBy } from "../../platform/persistence/list-order.js";
import type {
  Circle,
  CircleMember,
  ConsentEntry,
  Endorsement,
  Relationship,
  TrustIdentity,
} from "./domain.js";

export interface TrustRepository {
  /** Resolves a public handle to the person behind it. Unknown code → `undefined`. */
  findIdentityByCode(wasla_code: string): Promise<TrustIdentity | undefined>;
  getIdentityBrief(identity_id: string): Promise<TrustIdentity | undefined>;

  /**
   * Serialises every operation that names these subjects, for the rest of the
   * surrounding transaction.
   *
   * Keys are strings and are always acquired in sorted order, which is what
   * makes two operations that name two people in opposite order take their
   * locks in the same order and therefore cannot deadlock. Postgres implements
   * this with `pg_advisory_xact_lock`, released by the commit or rollback; the
   * reference store with a queue that is released by the journal settling.
   */
  lock(scope: TransactionScope, keys: readonly string[]): Promise<void>;

  getRelationship(
    owner: string,
    counterpart: string,
    scope?: TransactionScope,
  ): Promise<Relationship | undefined>;
  putRelationship(relationship: Relationship, scope: TransactionScope): Promise<void>;
  deleteRelationship(owner: string, counterpart: string, scope: TransactionScope): Promise<void>;
  listRelationships(owner: string): Promise<readonly Relationship[]>;

  insertCircle(circle: Circle, scope: TransactionScope): Promise<void>;
  getCircle(circle_id: string, scope?: TransactionScope): Promise<Circle | undefined>;
  deleteCircle(circle_id: string, scope: TransactionScope): Promise<void>;
  listCirclesFor(identity_id: string, scope?: TransactionScope): Promise<readonly Circle[]>;
  countCirclesOwned(identity_id: string, scope?: TransactionScope): Promise<number>;

  getMember(
    circle_id: string,
    member_id: string,
    scope?: TransactionScope,
  ): Promise<CircleMember | undefined>;
  putMember(member: CircleMember, scope: TransactionScope): Promise<void>;
  deleteMember(circle_id: string, member_id: string, scope: TransactionScope): Promise<void>;
  listMembers(circle_id: string): Promise<readonly CircleMember[]>;
  /**
   * Every membership row this person holds, in any status and in any circle.
   * `listCirclesFor` answers a different question — the circles a person is
   * visibly part of — and a block has to reach a pending invitation in someone
   * else's circle, which that answer deliberately leaves out.
   */
  listMembershipsFor(
    identity_id: string,
    scope?: TransactionScope,
  ): Promise<readonly CircleMember[]>;
  /** Active members plus live invitations: both occupy a seat. */
  countSeats(circle_id: string, now: Date, scope?: TransactionScope): Promise<number>;

  appendConsent(entry: ConsentEntry, scope: TransactionScope): Promise<void>;
  listConsent(actor_id: string): Promise<readonly ConsentEntry[]>;
  countInvitationsSince(
    actor_id: string,
    since: Date,
    scope?: TransactionScope,
  ): Promise<number>;

  getEndorsement(
    endorser: string,
    subject: string,
    scope?: TransactionScope,
  ): Promise<Endorsement | undefined>;
  putEndorsement(endorsement: Endorsement, scope: TransactionScope): Promise<void>;
  deleteEndorsement(
    endorser: string,
    subject: string,
    scope: TransactionScope,
  ): Promise<void>;
  listEndorsementsAbout(subject: string): Promise<readonly Endorsement[]>;
  listEndorsementsBy(endorser: string): Promise<readonly Endorsement[]>;
}

export interface TrustDirectory {
  findIdentityByCode(wasla_code: string): Promise<TrustIdentity | undefined>;
  getIdentityBrief(identity_id: string): Promise<TrustIdentity | undefined>;
}

function pairKey(a: string, b: string): string {
  return `${a}\u0000${b}`;
}

export class InMemoryTrustRepository implements TrustRepository {
  private readonly identities: TrustDirectory | undefined;
  private readonly relationships = new Map<string, Relationship>();
  private readonly circles = new Map<string, Circle>();
  private readonly members = new Map<string, CircleMember>();
  private readonly consent = new Map<string, ConsentEntry>();
  private readonly endorsements = new Map<string, Endorsement>();
  /** The tail of each lock's queue: acquiring waits on it, settling extends it. */
  private readonly lockQueues = new Map<string, Promise<void>>();

  constructor(identities?: TrustDirectory, keys?: ReferenceKeys) {
    this.identities = identities;
    // Attached even when the store was built without a directory: the registry
    // link is what makes `putRow` apply the column, check and foreign-key rules
    // to every write, including the ones a unit test makes with no bundle.
    keys?.attach("trust_relationship", this.relationships);
    keys?.attach("trust_circle", this.circles);
    keys?.attach("trust_circle_member", this.members);
    keys?.attach("trust_consent_log", this.consent);
    keys?.attach("trust_endorsement", this.endorsements);
  }

  /**
   * A queue per key, released when the transaction settles.
   *
   * The reference store has no row locks because it has no rows: two concurrent
   * commands interleave at every `await`, so a count taken before a write is
   * taken in a world the other command has already changed. The queue closes
   * that window exactly where Postgres closes it — from the first read to the
   * commit point — and the journal's settle hook is what makes the release
   * happen at the same moment in both backends.
   */
  async lock(scope: TransactionScope, keys: readonly string[]): Promise<void> {
    const journal = journalOf(scope);
    if (!journal) {
      throw new Error(
        "a trust lock must be taken inside a transaction: outside one there is no settle point to release it at",
      );
    }
    for (const key of [...keys].sort()) {
      const tail = this.lockQueues.get(key) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = tail.then(() => held);
      this.lockQueues.set(key, next);
      await tail;
      journal.onSettle(() => {
        release();
        if (this.lockQueues.get(key) === next) this.lockQueues.delete(key);
      });
    }
  }

  findIdentityByCode(wasla_code: string): Promise<TrustIdentity | undefined> {
    return this.identities?.findIdentityByCode(wasla_code) ?? Promise.resolve(undefined);
  }
  getIdentityBrief(identity_id: string): Promise<TrustIdentity | undefined> {
    return this.identities?.getIdentityBrief(identity_id) ?? Promise.resolve(undefined);
  }

  async getRelationship(
    owner: string,
    counterpart: string,
    _scope?: TransactionScope,
  ): Promise<Relationship | undefined> {
    return this.relationships.get(pairKey(owner, counterpart));
  }
  async putRelationship(relationship: Relationship, scope: TransactionScope): Promise<void> {
    const key = pairKey(relationship.owner_identity_id, relationship.counterpart_identity_id);
    journalMapWrite(scope, this.relationships, key);
    putRow("trust_relationship", this.relationships, key, relationship);
  }
  async deleteRelationship(owner: string, counterpart: string, scope: TransactionScope): Promise<void> {
    journalMapWrite(scope, this.relationships, pairKey(owner, counterpart));
    this.relationships.delete(pairKey(owner, counterpart));
  }
  /** Ordered by most recently changed, which is the order the overview lists them in. */
  async listRelationships(owner: string): Promise<readonly Relationship[]> {
    return orderedBy(
      [...this.relationships.values()].filter((row) => row.owner_identity_id === owner),
      descending((row) => row.updated_at),
      (row) => row.counterpart_identity_id,
    );
  }

  async insertCircle(circle: Circle, scope: TransactionScope): Promise<void> {
    journalMapWrite(scope, this.circles, circle.circle_id);
    putRow("trust_circle", this.circles, circle.circle_id, circle);
  }
  async getCircle(circle_id: string, _scope?: TransactionScope): Promise<Circle | undefined> {
    return this.circles.get(circle_id);
  }
  async deleteCircle(circle_id: string, scope: TransactionScope): Promise<void> {
    journalMapWrite(scope, this.circles, circle_id);
    this.circles.delete(circle_id);
    for (const [key, member] of [...this.members.entries()]) {
      if (member.circle_id !== circle_id) continue;
      journalMapWrite(scope, this.members, key);
      this.members.delete(key);
    }
  }
  async listCirclesFor(
    identity_id: string,
    _scope?: TransactionScope,
  ): Promise<readonly Circle[]> {
    const active = new Set(
      [...this.members.values()]
        .filter((member) => member.member_identity_id === identity_id && member.status === "active")
        .map((member) => member.circle_id),
    );
    return orderedBy(
      [...this.circles.values()].filter(
        (circle) => circle.owner_identity_id === identity_id || active.has(circle.circle_id),
      ),
      (circle) => circle.created_at,
      (circle) => circle.circle_id,
    );
  }
  async countCirclesOwned(identity_id: string, _scope?: TransactionScope): Promise<number> {
    return [...this.circles.values()].filter((c) => c.owner_identity_id === identity_id).length;
  }

  async getMember(
    circle_id: string,
    member_id: string,
    _scope?: TransactionScope,
  ): Promise<CircleMember | undefined> {
    return this.members.get(pairKey(circle_id, member_id));
  }
  async putMember(member: CircleMember, scope: TransactionScope): Promise<void> {
    const key = pairKey(member.circle_id, member.member_identity_id);
    journalMapWrite(scope, this.members, key);
    putRow("trust_circle_member", this.members, key, member);
  }
  async deleteMember(circle_id: string, member_id: string, scope: TransactionScope): Promise<void> {
    journalMapWrite(scope, this.members, pairKey(circle_id, member_id));
    this.members.delete(pairKey(circle_id, member_id));
  }
  async listMembers(circle_id: string): Promise<readonly CircleMember[]> {
    return [...this.members.values()].filter((member) => member.circle_id === circle_id);
  }
  async listMembershipsFor(
    identity_id: string,
    _scope?: TransactionScope,
  ): Promise<readonly CircleMember[]> {
    return orderedBy(
      [...this.members.values()].filter(
        (member) => member.member_identity_id === identity_id,
      ),
      (member) => member.invited_at,
      (member) => member.circle_id,
    );
  }

  async countSeats(
    circle_id: string,
    now: Date,
    _scope?: TransactionScope,
  ): Promise<number> {
    return [...this.members.values()].filter(
      (member) =>
        member.circle_id === circle_id &&
        (member.status === "active" ||
          (member.expires_at !== null && new Date(member.expires_at) > now)),
    ).length;
  }

  async appendConsent(entry: ConsentEntry, scope: TransactionScope): Promise<void> {
    // Append-only: there is no update and no delete on this store, by design.
    // Written through `putRow` like every other row so the column, check and
    // foreign-key rules apply to it too.
    journalMapWrite(scope, this.consent, entry.consent_id);
    putRow("trust_consent_log", this.consent, entry.consent_id, entry);
  }
  async listConsent(actor_id: string): Promise<readonly ConsentEntry[]> {
    return orderedBy(
      [...this.consent.values()].filter((entry) => entry.actor_identity_id === actor_id),
      descending((entry) => entry.created_at),
      (entry) => entry.action,
    );
  }
  async countInvitationsSince(
    actor_id: string,
    since: Date,
    _scope?: TransactionScope,
  ): Promise<number> {
    return [...this.consent.values()].filter(
      (entry) =>
        entry.actor_identity_id === actor_id &&
        entry.action === "circle.invite" &&
        new Date(entry.created_at) > since,
    ).length;
  }

  async getEndorsement(
    endorser: string,
    subject: string,
    _scope?: TransactionScope,
  ): Promise<Endorsement | undefined> {
    return this.endorsements.get(pairKey(endorser, subject));
  }
  async putEndorsement(endorsement: Endorsement, scope: TransactionScope): Promise<void> {
    const key = pairKey(endorsement.endorser_identity_id, endorsement.subject_identity_id);
    journalMapWrite(scope, this.endorsements, key);
    putRow("trust_endorsement", this.endorsements, key, endorsement);
  }
  async deleteEndorsement(endorser: string, subject: string, scope: TransactionScope): Promise<void> {
    journalMapWrite(scope, this.endorsements, pairKey(endorser, subject));
    this.endorsements.delete(pairKey(endorser, subject));
  }
  async listEndorsementsAbout(subject: string): Promise<readonly Endorsement[]> {
    return [...this.endorsements.values()].filter(
      (endorsement) => endorsement.subject_identity_id === subject,
    );
  }
  async listEndorsementsBy(endorser: string): Promise<readonly Endorsement[]> {
    return [...this.endorsements.values()].filter(
      (endorsement) => endorsement.endorser_identity_id === endorser,
    );
  }
}
