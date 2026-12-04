/**
 * The trust network's use cases: one person acting towards another.
 *
 * Three properties shape every method here.
 *
 *  - **Every refusal is checked before anything is written.** A retried request
 *    and a replayed command are the same command; a method that wrote a row and
 *    then refused would accumulate one row per attempt.
 *
 *  - **A check and the write it authorises are one step.** Limits and block
 *    rules are read-then-write by nature, so each command takes the locks of the
 *    people and circles it names, re-reads the facts on the transaction's own
 *    connection, and only then stages its write. The lock is released when the
 *    transaction ends, not when the callback returns: from the first read to
 *    the commit point nobody else may act on the same subject.
 *
 *  - **Nothing is inferred.** A circle membership exists only after the invitee
 *    accepts; an endorsement is two consents that are withdrawn separately.
 *
 *  - **No block oracle.** A person the viewer may not see answers `not_found`
 *    with the same body as a code nobody holds — including when the reason is
 *    that the person blocked the viewer.
 *
 * What this service does not do: it publishes no event yet. Nothing consumes
 * the graph at this stage, and an event contract written before a consumer
 * exists is a contract with no evidence behind it.
 */

import type { AuditLog } from "../../platform/audit/audit.js";
import type { Clock } from "../../platform/clock.js";
import { conflict, invalid, notFound } from "../../platform/errors.js";
import { withTransaction, type UnitOfWork } from "../../platform/eventing/unit-of-work.js";
import { newId } from "../../platform/ids.js";
import type {
  TransactionBoundary,
  TransactionScope,
} from "../../platform/persistence/transaction.js";
import {
  COMMAND_REASONS,
  ENDORSABLE_LEVELS,
  TRUST_LIMITS,
  relationshipPolicy,
  type Circle,
  type CircleMember,
  type Relationship,
  type RelationshipLevel,
  type TrustCommand,
  type TrustIdentity,
  type WritableRelationshipState,
} from "./domain.js";
import type { TrustRepository } from "./repository.js";

/** Who is acting: the graph is keyed by identity, the audit trail by principal. */
export interface TrustActor {
  readonly principal_id: string;
  readonly identity_id: string;
}

export interface TrustPersonView {
  readonly found: boolean;
  readonly self?: true;
  readonly wasla_code?: string;
  readonly display_name?: string | null;
  readonly relationship?: {
    readonly level: RelationshipLevel;
    readonly writable: boolean;
    readonly visibility: "card" | "none";
    readonly can_endorse: boolean;
  };
  readonly endorsements?: {
    readonly given_by_viewer: boolean;
    readonly displayed_by_circle_members: readonly string[];
  };
}

export interface TrustCommandResponse {
  readonly found?: false;
  readonly ok?: true;
  readonly level?: RelationshipLevel;
  readonly circle_id?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** An earned rejection: the caller learns the reason, the log records nothing. */
class TrustRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "TrustRefusal";
  }
}

function refuse(reason: string): TrustRefusal {
  if (!(COMMAND_REASONS as readonly string[]).includes(reason)) {
    // A reason outside the closed list is a store defect, not an answer.
    throw invalid("trust command produced an unknown reason");
  }
  return new TrustRefusal(reason);
}

export class TrustService {
  constructor(
    private readonly repo: TrustRepository,
    private readonly audit: AuditLog,
    private readonly boundary: TransactionBoundary,
    private readonly clock: Clock,
  ) {}

  /** No outbox: the trust graph publishes nothing, but its audit entry still commits with the row. */
  private get tx() {
    return { boundary: this.boundary, audit: this.audit };
  }

  /**
   * The level a viewer holds towards a person, highest rule first. The order is
   * the contract: a blocked person cannot also be a circle member.
   *
   * `ACTIVE_ENGAGEMENT` and `VERIFIED_COUNTERPART` are not produced yet — they
   * need the engagement projection from MOVE — so the ladder below never
   * reaches them. When that projection lands it inserts a rule here, not a
   * second ladder somewhere else.
   */
  async level(
    viewer: string,
    target: string,
    scope?: TransactionScope,
  ): Promise<RelationshipLevel> {
    if (viewer === target) return "NONE";
    const relationship = await this.repo.getRelationship(viewer, target, scope);
    if (relationship?.state === "blocked") return "BLOCKED";
    if (relationship?.state === "restricted") return "RESTRICTED";
    if (await this.sharesCircle(viewer, target, scope)) return "CIRCLE_MEMBER";
    if (await this.hasLiveInvitation(viewer, target, scope)) return "REQUEST_PENDING";
    if (relationship?.state === "saved") return "SAVED_CONTACT";
    return "NONE";
  }

  /** A circle the viewer owns where the other is active, or one both are active in. */
  private async sharesCircle(a: string, b: string, scope?: TransactionScope): Promise<boolean> {
    for (const circle of await this.repo.listCirclesFor(a, scope)) {
      const member = await this.repo.getMember(circle.circle_id, b, scope);
      if (member?.status === "active") return true;
    }
    return false;
  }

  /**
   * An invitation counts only while it is live, and an invitation the invitee
   * was not meant to see (`hidden_from_member`) never counts at all: the
   * person who restricted the inviter must not observe the invitation arriving.
   */
  private async hasLiveInvitation(
    viewer: string,
    target: string,
    scope?: TransactionScope,
  ): Promise<boolean> {
    const now = this.clock.now();
    const live = (member: CircleMember | undefined, hideIfHidden: boolean): boolean =>
      member !== undefined &&
      member.status === "invited" &&
      member.expires_at !== null &&
      new Date(member.expires_at) > now &&
      !(hideIfHidden && member.hidden_from_member);

    for (const circle of await this.repo.listCirclesFor(viewer, scope)) {
      if (live(await this.repo.getMember(circle.circle_id, target, scope), false)) return true;
    }
    for (const circle of await this.repo.listCirclesFor(target, scope)) {
      if (live(await this.repo.getMember(circle.circle_id, viewer, scope), true)) return true;
    }
    return false;
  }

  /**
   * Resolves a code to a person the viewer has not been blocked by. Every miss
   * is the same absence: unknown code, erased person, service account (a
   * principal that is a system, not a person) and the person who blocked the
   * viewer are indistinguishable from here, and the test
   * that asserts it asserts the body rather than the reason.
   */
  private async resolveVisible(viewer: string, code: string): Promise<TrustIdentity | undefined> {
    const target = await this.repo.findIdentityByCode(code);
    if (!target) return undefined;
    const blocksViewer = await this.repo.getRelationship(target.identity_id, viewer);
    if (blocksViewer?.state === "blocked") return undefined;
    return target;
  }

  private async requireOwnedCircle(
    circle_id: string,
    owner: string,
    scope?: TransactionScope,
  ): Promise<Circle> {
    const circle = await this.repo.getCircle(circle_id, scope);
    if (!circle || circle.owner_identity_id !== owner) throw notFound("circle not found");
    return circle;
  }

  private async requireCircle(circle_id: string, scope?: TransactionScope): Promise<Circle> {
    const circle = await this.repo.getCircle(circle_id, scope);
    if (!circle) throw notFound("circle not found");
    return circle;
  }

  /**
   * The consent log is append-only and lands in the same commit as the change
   * it describes. A trail that can be ahead of or behind the row it names is
   * not evidence.
   */
  private stageConsent(
    uow: UnitOfWork,
    actor: string,
    action: string,
    circle_id: string | null,
    subject: string | null,
  ): void {
    uow.stage((scope) =>
      this.repo.appendConsent(
        {
          consent_id: newId(),
          circle_id,
          actor_identity_id: actor,
          subject_identity_id: subject,
          action,
          created_at: this.clock.now().toISOString(),
        },
        scope,
      ),
    );
  }

  /**
   * Runs a command that decides something, holding the subjects it names.
   *
   * The keys are identity and circle keys, never a pair: a command that names
   * two people takes both identity locks in sorted order, so blocking and being
   * blocked serialise against each other instead of racing in opposite orders.
   */
  private async write<T>(
    keys: readonly string[],
    work: (uow: UnitOfWork, scope: TransactionScope) => Promise<T> | T,
  ): Promise<T> {
    return withTransaction(this.tx, async (uow, scope) => {
      await this.repo.lock(scope, keys);
      return work(uow, scope);
    });
  }

  private refusalFor(reason: string): Error {
    switch (reason) {
      case "NOT_FOUND":
      case "CIRCLE_NOT_FOUND":
        return notFound("not found");
      case "SELF":
      case "INVALID":
        return invalid("invalid trust command");
      case "ENDORSEMENT_NOT_FOUND":
        return notFound("endorsement not found");
      case "NOT_A_MEMBER":
        return conflict("not a member");
      case "ALREADY_MEMBER":
        return conflict("already a member");
      case "ALREADY_INVITED":
        return conflict("already invited");
      case "NOT_ELIGIBLE":
        return conflict("not eligible");
      case "CIRCLE_LIMIT":
        return conflict("circle limit reached");
      case "MEMBER_LIMIT":
        return conflict("member limit reached");
      case "DAILY_INVITE_LIMIT":
        return conflict("daily invite limit reached");
      default:
        return conflict("command refused");
    }
  }

  /**
   * Runs one command. Returns `{found:false}` where the contract says a person
   * could not be named, throws an `ErrorCode` rejection everywhere else.
   */
  async run(actor: TrustActor, command: TrustCommand): Promise<TrustCommandResponse> {
    // A principal without an identity row is a broken session, not a refusal a
    // caller can act on.
    if (!(await this.repo.getIdentityBrief(actor.identity_id))) {
      throw notFound("actor identity not found");
    }
    try {
      return await this.apply(actor, command);
    } catch (error) {
      if (error instanceof TrustRefusal) {
        if (error.reason === "NOT_FOUND") return { found: false };
        throw this.refusalFor(error.reason);
      }
      throw error;
    }
  }

  private async apply(actor: TrustActor, command: TrustCommand): Promise<TrustCommandResponse> {
    switch (command.command) {
      case "relationship.set": {
        const target = await this.target(actor, command.wasla_code);
        return this.setRelationship(actor, target, command.state);
      }
      case "circle.create":
        return this.createCircle(actor, command.name);
      case "circle.delete": {
        const circle = await this.requireOwnedCircle(command.circle_id, actor.identity_id);
        await this.write([`circle:${circle.circle_id}`, `identity:${actor.identity_id}`], (uow) => {
          uow.stage((scope) => this.repo.deleteCircle(circle.circle_id, scope));
          this.stageConsent(uow, actor.identity_id, "circle.delete", circle.circle_id, null);
          this.auditChange(uow, actor, "trust.circle.deleted", "circle", circle.circle_id);
        });
        return { ok: true };
      }
      case "circle.invite": {
        const target = await this.target(actor, command.wasla_code);
        return this.invite(actor, command.circle_id, target, command.note ?? null);
      }
      case "circle.respond":
        return this.respond(actor, command.circle_id, command.action);
      case "circle.leave":
        return this.leave(actor, command.circle_id);
      case "circle.remove_member": {
        const target = await this.target(actor, command.wasla_code);
        return this.removeMember(actor, command.circle_id, target);
      }
      case "circle.notification_policy":
        return this.setNotificationPolicy(actor, command.circle_id, command.policy);
      case "endorsement.give":
      case "endorsement.revoke": {
        const target = await this.target(actor, command.wasla_code);
        return this.endorse(actor, target, command.command === "endorsement.give");
      }
      case "endorsement.display":
      case "endorsement.hide": {
        const target = await this.target(actor, command.wasla_code);
        return this.answerEndorsement(actor, target, command.command === "endorsement.display");
      }
    }
  }

  private auditChange(
    uow: UnitOfWork,
    actor: TrustActor,
    action: string,
    entity_type: string,
    entity_id: string,
    metadata: Record<string, unknown> = {},
  ): void {
    uow.audit({
      actor_type: "principal",
      actor_id: actor.principal_id,
      action,
      entity_type,
      entity_id,
      correlation_id: newId(),
      metadata,
    });
  }

  /** The person a command names, or the refusal that says nobody may be named. */
  private async target(actor: TrustActor, code: string): Promise<TrustIdentity> {
    const target = await this.resolveVisible(actor.identity_id, code);
    if (!target) throw refuse("NOT_FOUND");
    if (target.identity_id === actor.identity_id) throw refuse("SELF");
    return target;
  }

  private async setRelationship(
    actor: TrustActor,
    target: TrustIdentity,
    state: WritableRelationshipState,
  ): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    const counterpart = target.identity_id;
    const keys = [`identity:${userId}`, `identity:${counterpart}`];

    if (state === "none") {
      await this.write(keys, async (uow, scope) => {
        if (!(await this.repo.getRelationship(userId, counterpart, scope))) return;
        uow.stage((s) => this.repo.deleteRelationship(userId, counterpart, s));
        this.auditChange(uow, actor, "trust.relationship.cleared", "identity", counterpart);
      });
      return { ok: true, level: await this.level(userId, counterpart) };
    }

    await this.write(keys, async (uow, scope) => {
      // The counterpart was resolved visible before this transaction, and a
      // block may have landed since. Re-read both directions under the pair's
      // locks before writing anything: a block that arrived first must make this
      // command answer like a code nobody holds and leave no row behind, the way
      // it already does for an invitation, an endorsement and an acceptance.
      const theirView = await this.repo.getRelationship(counterpart, userId, scope);
      if (theirView?.state === "blocked") throw refuse("NOT_FOUND");
      // Read under the pair's locks: a block and an invitation must not each
      // see the world from before the other one changed it.
      const existing = await this.repo.getRelationship(userId, counterpart, scope);
      const now = this.clock.now().toISOString();
      const relationship: Relationship = {
        owner_identity_id: userId,
        counterpart_identity_id: counterpart,
        state,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      uow.stage((s) => this.repo.putRelationship(relationship, s));
      this.auditChange(uow, actor, `trust.relationship.${state}`, "identity", counterpart);
      if (state === "blocked") {
        uow.stage((s) => this.sever(userId, counterpart, s));
      }
      if (state === "restricted") {
        uow.stage((s) => this.hideInvitationsFrom(userId, counterpart, s));
      }
    });
    return { ok: true, level: await this.level(userId, counterpart) };
  }

  /**
   * A block severs what already existed, in both directions, in the same
   * commit. Leaving it to a later sweep would mean a blocked person can read a
   * shared circle's member list until the sweep runs.
   */
  private async sever(
    userId: string,
    counterpart: string,
    scope: TransactionScope,
  ): Promise<void> {
    // Both sides' rows, in every circle either of them holds a row in — an
    // active membership, a pending invitation, an invitation hidden from its
    // recipient. `listCirclesFor` is not enough: a third party's circle that
    // holds an invitation to either person is not in either list.
    const rows = new Map<string, { mine: boolean; theirs: boolean; owner?: string }>();
    for (const member of await this.repo.listMembershipsFor(userId, scope)) {
      rows.set(member.circle_id, { mine: true, theirs: false });
    }
    for (const member of await this.repo.listMembershipsFor(counterpart, scope)) {
      const seen = rows.get(member.circle_id) ?? { mine: false, theirs: false };
      rows.set(member.circle_id, { ...seen, theirs: true });
    }
    for (const [circle_id, row] of rows) {
      const circle = await this.repo.getCircle(circle_id, scope);
      // An owner holds no membership row; a circle is not severed from itself.
      if (row.mine && circle?.owner_identity_id !== userId) {
        await this.repo.deleteMember(circle_id, userId, scope);
      }
      if (row.theirs && circle?.owner_identity_id !== counterpart) {
        await this.repo.deleteMember(circle_id, counterpart, scope);
      }
    }
    await this.repo.deleteEndorsement(userId, counterpart, scope);
    await this.repo.deleteEndorsement(counterpart, userId, scope);
  }

  /** The invitation a restricting person sent stays live but stops being visible to them. */
  private async hideInvitationsFrom(
    userId: string,
    counterpart: string,
    scope: TransactionScope,
  ): Promise<void> {
    for (const circle of await this.repo.listCirclesFor(counterpart, scope)) {
      const invite = await this.repo.getMember(circle.circle_id, userId, scope);
      if (invite?.status !== "invited" || invite.hidden_from_member) continue;
      await this.repo.putMember({ ...invite, hidden_from_member: true }, scope);
    }
  }

  private async createCircle(actor: TrustActor, name: string): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    const circle: Circle = {
      circle_id: newId(),
      owner_identity_id: userId,
      name,
      circle_type: "personal_group",
      created_at: this.clock.now().toISOString(),
    };
    await this.write([`identity:${userId}`], async (uow, scope) => {
      // Counted under the owner's own lock: two creations that arrive together
      // are two creations this person made, and the second must see the first.
      if ((await this.repo.countCirclesOwned(userId, scope)) >= TRUST_LIMITS.circlesPerOwner) {
        throw refuse("CIRCLE_LIMIT");
      }
      uow.stage((s) => this.repo.insertCircle(circle, s));
      this.stageConsent(uow, userId, "circle.create", circle.circle_id, null);
      this.auditChange(uow, actor, "trust.circle.created", "circle", circle.circle_id);
    });
    return { ok: true, circle_id: circle.circle_id };
  }

  private async invite(
    actor: TrustActor,
    circle_id: string,
    target: TrustIdentity,
    note: string | null,
  ): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    // The inviter, the invitee and the circle are all named by this command, so
    // all three are held: a block arriving now waits for this invitation, and
    // this invitation cannot be sent into a circle a block has just changed.
    await this.write(
      [`circle:${circle_id}`, `identity:${userId}`, `identity:${target.identity_id}`],
      async (uow, scope) => {
        const circle = await this.requireOwnedCircle(circle_id, userId, scope);
        const level = await this.level(userId, target.identity_id, scope);
        // The target was resolved before this transaction, and a block may have
        // arrived since. Re-read it here, under both identity locks: a block
        // that landed first must make the invitation answer exactly like a code
        // nobody holds, and one that lands afterwards finds the invitation to
        // sever.
        const theirView = await this.repo.getRelationship(target.identity_id, userId, scope);
        if (theirView?.state === "blocked") throw refuse("NOT_FOUND");
        if (level === "BLOCKED" || level === "RESTRICTED") throw refuse("NOT_ELIGIBLE");

        const now = this.clock.now();
        const existing = await this.repo.getMember(circle.circle_id, target.identity_id, scope);
        if (existing?.status === "active") throw refuse("ALREADY_MEMBER");
        if (
          existing?.status === "invited" &&
          existing.expires_at !== null &&
          new Date(existing.expires_at) > now
        ) {
          throw refuse("ALREADY_INVITED");
        }
        if (
          (await this.repo.countSeats(circle.circle_id, now, scope)) >=
          TRUST_LIMITS.membersPerCircle
        ) {
          throw refuse("MEMBER_LIMIT");
        }
        if (
          (await this.repo.countInvitationsSince(
            userId,
            new Date(now.getTime() - DAY_MS),
            scope,
          )) >= TRUST_LIMITS.invitesPerDay
        ) {
          throw refuse("DAILY_INVITE_LIMIT");
        }

        // Someone who restricted the inviter must not observe the invitation;
        // the inviter is told nothing either, so the restriction stays
        // invisible both ways. The row still exists, which is why the flag is
        // on the row.
        const member: CircleMember = {
          circle_id: circle.circle_id,
          member_identity_id: target.identity_id,
          status: "invited",
          invited_by_identity_id: userId,
          note,
          hidden_from_member: theirView?.state === "restricted",
          invited_at: now.toISOString(),
          expires_at: new Date(now.getTime() + TRUST_LIMITS.inviteTtlDays * DAY_MS).toISOString(),
          joined_at: null,
          notification_policy: "all",
        };
        // A fresh invitation replaces a lapsed one, and both are the same row:
        // the seat count reads `invited` as occupied while it is live, so a
        // lapsed row is not holding the seat it appears to hold.
        uow.stage((s) => this.repo.putMember(member, s));
        this.stageConsent(uow, userId, "circle.invite", circle.circle_id, target.identity_id);
        this.auditChange(uow, actor, "trust.circle.invited", "circle", circle.circle_id);
      },
    );
    return { ok: true };
  }

  private async respond(
    actor: TrustActor,
    circle_id: string,
    action: "accept" | "decline",
  ): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    await this.write([`circle:${circle_id}`, `identity:${userId}`], async (uow, scope) => {
      await this.requireCircle(circle_id, scope);
      const invite = await this.repo.getMember(circle_id, userId, scope);
      const now = this.clock.now();
      const live =
        invite !== undefined &&
        invite.status === "invited" &&
        !invite.hidden_from_member &&
        invite.expires_at !== null &&
        new Date(invite.expires_at) > now;
      // An invitation the invitee was not allowed to see is answered exactly
      // like one that does not exist: the response must not confirm it was ever
      // sent.
      if (!live) throw refuse("CIRCLE_NOT_FOUND");

      if (action === "accept") {
        const active: CircleMember = {
          ...invite,
          status: "active",
          joined_at: now.toISOString(),
          expires_at: null,
        };
        uow.stage((s) => this.repo.putMember(active, s));
      } else {
        uow.stage((s) => this.repo.deleteMember(circle_id, userId, s));
      }
      this.stageConsent(uow, userId, `circle.respond.${action}`, circle_id, null);
      this.auditChange(
        uow,
        actor,
        action === "accept" ? "trust.circle.invite_accepted" : "trust.circle.invite_declined",
        "circle",
        circle_id,
      );
    });
    return { ok: true };
  }

  private async leave(actor: TrustActor, circle_id: string): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    await this.write([`circle:${circle_id}`, `identity:${userId}`], async (uow, scope) => {
      await this.requireCircle(circle_id, scope);
      const mine = await this.repo.getMember(circle_id, userId, scope);
      if (mine?.status !== "active") throw refuse("CIRCLE_NOT_FOUND");
      uow.stage((s) => this.repo.deleteMember(circle_id, userId, s));
      this.stageConsent(uow, userId, "circle.leave", circle_id, null);
      this.auditChange(uow, actor, "trust.circle.left", "circle", circle_id);
    });
    return { ok: true };
  }

  private async removeMember(
    actor: TrustActor,
    circle_id: string,
    target: TrustIdentity,
  ): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    await this.write(
      [`circle:${circle_id}`, `identity:${userId}`, `identity:${target.identity_id}`],
      async (uow, scope) => {
        const circle = await this.requireOwnedCircle(circle_id, userId, scope);
        const member = await this.repo.getMember(circle.circle_id, target.identity_id, scope);
        if (!member) throw refuse("NOT_A_MEMBER");
        uow.stage((s) => this.repo.deleteMember(circle.circle_id, target.identity_id, s));
        this.stageConsent(uow, userId, "circle.remove_member", circle.circle_id, target.identity_id);
        this.auditChange(uow, actor, "trust.circle.member_removed", "circle", circle.circle_id);
      },
    );
    return { ok: true };
  }

  private async setNotificationPolicy(
    actor: TrustActor,
    circle_id: string,
    policy: "all" | "important" | "none",
  ): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    await this.write([`circle:${circle_id}`, `identity:${userId}`], async (uow, scope) => {
      await this.requireCircle(circle_id, scope);
      const mine = await this.repo.getMember(circle_id, userId, scope);
      if (mine?.status !== "active") throw refuse("CIRCLE_NOT_FOUND");
      uow.stage((s) => this.repo.putMember({ ...mine, notification_policy: policy }, s));
      this.auditChange(uow, actor, "trust.circle.notification_policy", "circle", circle_id, {
        policy,
      });
    });
    return { ok: true };
  }

  /**
   * An endorsement needs two consents: the endorser gives, the person spoken
   * about accepts before anything is shown. Either side can withdraw alone.
   */
  private async endorse(
    actor: TrustActor,
    target: TrustIdentity,
    give: boolean,
  ): Promise<TrustCommandResponse> {
    const userId = actor.identity_id;
    const counterpart = target.identity_id;
    const now = this.clock.now().toISOString();
    // Both sides are held, because this writes a row that belongs to both and
    // reads the other person's restriction in the same breath.
    await this.write(
      [`identity:${userId}`, `identity:${counterpart}`],
      async (uow, scope) => {
        const existing = await this.repo.getEndorsement(userId, counterpart, scope);

        if (!give) {
          if (existing && existing.endorser_revoked_at === null) {
            uow.stage((s) =>
              this.repo.putEndorsement(
                { ...existing, endorser_revoked_at: now, updated_at: now },
                s,
              ),
            );
            this.auditChange(uow, actor, "trust.endorsement.revoked", "identity", counterpart);
          }
          return;
        }

        const level = await this.level(userId, counterpart, scope);
        if (!ENDORSABLE_LEVELS.includes(level)) {
          // A block here is not a refusal the endorser can see: they already
          // cannot see the person, so "not eligible" is the whole answer.
          throw refuse("NOT_ELIGIBLE");
        }
        const theirView = await this.repo.getRelationship(counterpart, userId, scope);
        // A block that landed between the resolution outside this transaction
        // and the lock inside it has to win: it severs endorsements, so writing
        // one now would leave a row the block already swept past.
        if (theirView?.state === "blocked") throw refuse("NOT_ELIGIBLE");
        if (theirView?.state === "restricted") {
          // Accepted and dropped: telling the endorser would reveal the
          // restriction the other person chose to keep.
          return;
        }

        // Giving again after a withdrawal is a new endorsement: the old consent
        // time would claim the endorser had been saying this continuously, which
        // was not true while it was withdrawn.
        const fresh = existing === undefined || existing.endorser_revoked_at !== null;
        const endorsement = {
          endorser_identity_id: userId,
          subject_identity_id: counterpart,
          endorser_consented_at: fresh ? now : existing.endorser_consented_at,
          subject_consented_at: fresh ? null : existing.subject_consented_at,
          subject_revoked_at: fresh ? null : existing.subject_revoked_at,
          endorser_revoked_at: null,
          updated_at: now,
        };
        uow.stage((s) => this.repo.putEndorsement(endorsement, s));
        this.auditChange(uow, actor, "trust.endorsement.given", "identity", counterpart);
      },
    );
    return { ok: true };
  }

  /**
   * The person spoken about answers an endorsement. The row is keyed
   * `(endorser, subject)`, so from this side the endorser is the counterpart:
   * hiding an endorsement never deletes it, and the endorser is not told.
   */
  private async answerEndorsement(
    actor: TrustActor,
    endorser: TrustIdentity,
    display: boolean,
  ): Promise<TrustCommandResponse> {
    const now = this.clock.now().toISOString();
    await this.write(
      [`identity:${actor.identity_id}`, `identity:${endorser.identity_id}`],
      async (uow, scope) => {
        const existing = await this.repo.getEndorsement(
          endorser.identity_id,
          actor.identity_id,
          scope,
        );
        if (!existing || existing.endorser_revoked_at !== null) {
          throw refuse("ENDORSEMENT_NOT_FOUND");
        }
        uow.stage((s) =>
          this.repo.putEndorsement(
            {
              ...existing,
              subject_consented_at: display ? now : existing.subject_consented_at,
              subject_revoked_at: display ? null : now,
              updated_at: now,
            },
            s,
          ),
        );
        this.auditChange(
          uow,
          actor,
          display ? "trust.endorsement.displayed" : "trust.endorsement.hidden",
          "identity",
          endorser.identity_id,
        );
      },
    );
    return { ok: true };
  }

  /**
   * The card. What it leaves out is the point: no phone number, no role, no
   * history, and names of people the viewer does not already share a circle
   * with are not in it.
   */
  async person(viewerId: string, code: string): Promise<TrustPersonView> {
    const target = await this.resolveVisible(viewerId, code);
    if (!target) return { found: false };
    if (target.identity_id === viewerId) return { found: true, self: true };

    const level = await this.level(viewerId, target.identity_id);
    const policy = relationshipPolicy(level);
    const base = {
      found: true,
      wasla_code: target.wasla_code,
      display_name: target.display_name,
    };
    if (policy.visibility === "none") {
      return { ...base, relationship: { level, ...policy, can_endorse: false } };
    }

    const mine = await this.repo.getEndorsement(viewerId, target.identity_id);
    const shown: string[] = [];
    for (const endorsement of await this.repo.listEndorsementsAbout(target.identity_id)) {
      if (endorsement.endorser_identity_id === viewerId) continue;
      if (endorsement.endorser_revoked_at !== null) continue;
      if (endorsement.subject_consented_at === null || endorsement.subject_revoked_at !== null) {
        continue;
      }
      const endorser = await this.repo.getIdentityBrief(endorsement.endorser_identity_id);
      if (!endorser) continue;
      if (!(await this.sharesCircle(viewerId, endorser.identity_id))) continue;
      if (await this.blockedEitherWay(viewerId, endorser.identity_id)) continue;
      if (endorser.display_name) shown.push(firstWord(endorser.display_name));
    }

    return {
      ...base,
      relationship: {
        level,
        ...policy,
        can_endorse: policy.writable && ENDORSABLE_LEVELS.includes(level),
      },
      endorsements: {
        given_by_viewer: mine !== undefined && mine.endorser_revoked_at === null,
        displayed_by_circle_members: shown,
      },
    };
  }

  private async blockedEitherWay(a: string, b: string): Promise<boolean> {
    return (
      (await this.repo.getRelationship(a, b))?.state === "blocked" ||
      (await this.repo.getRelationship(b, a))?.state === "blocked"
    );
  }

  async overview(viewerId: string) {
    const now = this.clock.now();

    const contacts = [];
    for (const relationship of await this.repo.listRelationships(viewerId)) {
      const person = await this.repo.getIdentityBrief(relationship.counterpart_identity_id);
      if (!person) continue;
      if (await this.blockedEitherWay(viewerId, person.identity_id)) continue;
      contacts.push({
        wasla_code: person.wasla_code,
        display_name: person.display_name,
        state: relationship.state,
        updated_at: relationship.updated_at,
      });
    }

    const circles = [];
    const incoming = [];
    for (const circle of await this.repo.listCirclesFor(viewerId)) {
      const owner = circle.owner_identity_id === viewerId;
      const mine = await this.repo.getMember(circle.circle_id, viewerId);
      const members = await this.repo.listMembers(circle.circle_id);
      const liveInvites = members.filter(
        (member) =>
          member.status === "invited" &&
          member.expires_at !== null &&
          new Date(member.expires_at) > now,
      );
      circles.push({
        circle_id: circle.circle_id,
        name: circle.name,
        is_owner: owner,
        active_members: members.filter((member) => member.status === "active").length,
        // Only the owner is told how many invitations are outstanding; to a
        // member that count would describe people they cannot see.
        pending_invites: owner ? liveInvites.length : null,
        my_notification_policy: mine?.status === "active" ? mine.notification_policy : null,
        created_at: circle.created_at,
      });

      // An invitation the viewer was not meant to see is not in their list.
      if (
        !owner &&
        mine?.status === "invited" &&
        !mine.hidden_from_member &&
        mine.expires_at !== null &&
        new Date(mine.expires_at) > now
      ) {
        const inviter = await this.repo.getIdentityBrief(circle.owner_identity_id);
        incoming.push({
          circle_id: circle.circle_id,
          circle_name: circle.name,
          inviter_display_name: inviter?.display_name ?? null,
          note: mine.note,
          expires_at: mine.expires_at,
        });
      }
    }

    return {
      contacts,
      circles,
      incoming_invites: incoming,
      limits: {
        circles_max: TRUST_LIMITS.circlesPerOwner,
        members_per_circle_max: TRUST_LIMITS.membersPerCircle,
        invites_per_day_max: TRUST_LIMITS.invitesPerDay,
        circles_owned: await this.repo.countCirclesOwned(viewerId),
        invites_last_24h: await this.repo.countInvitationsSince(
          viewerId,
          new Date(now.getTime() - DAY_MS),
        ),
      },
    };
  }

  /** A circle is readable by its owner and its active members, and by nobody else. */
  async circle(viewerId: string, circle_id: string) {
    const circle = await this.repo.getCircle(circle_id);
    if (!circle) return { found: false };
    const owner = circle.owner_identity_id === viewerId;
    const mine = await this.repo.getMember(circle_id, viewerId);
    if (!owner && mine?.status !== "active") return { found: false };

    const members = [];
    for (const member of await this.repo.listMembers(circle_id)) {
      if (await this.blockedEitherWay(viewerId, member.member_identity_id)) continue;
      const person = await this.repo.getIdentityBrief(member.member_identity_id);
      if (!person) continue;
      members.push({
        wasla_code: person.wasla_code,
        display_name: person.display_name,
        status: member.status,
        expires_at: member.status === "invited" ? member.expires_at : null,
      });
    }
    return {
      found: true,
      circle: {
        circle_id: circle.circle_id,
        name: circle.name,
        is_owner: owner,
        my_notification_policy: mine?.status === "active" ? mine.notification_policy : null,
        members,
      },
    };
  }
}

/** The first word of a display name, bounded the way the card bounds every name. */
export function firstWord(name: string): string {
  const word = name.trim().split(/\s+/u)[0] ?? "";
  return Array.from(word).slice(0, 40).join("");
}
