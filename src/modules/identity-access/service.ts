import { randomBytes } from "node:crypto";
import type { TransactionBoundary } from "../../platform/persistence/transaction.js";
import type { Clock } from "../../platform/clock.js";
import { CoreError, conflict, forbidden, invalid, notFound, unauthenticated } from "../../platform/errors.js";
import { assertId, hashToken, isId, newId, newToken } from "../../platform/ids.js";
import type { AuditLog } from "../../platform/audit/audit.js";
import { makeEvent } from "../../platform/eventing/envelope.js";
import type { EventEnvelope } from "../../platform/eventing/envelope.js";
import {
  canonicalPayload,
  type MoveIdentityLinkedPayload,
} from "../../platform/eventing/normalize.js";
import type { OutboxStore } from "../../platform/eventing/outbox.js";
import { withTransaction } from "../../platform/eventing/unit-of-work.js";
import {
  type ChannelType,
  type Identity,
  type IdentityLink,
  type Membership,
  type Permission,
  type Principal,
  type Role,
  type Session,
  type ToolPermission,
  isMembershipActive,
  isSessionActive,
  permissionsForRoles,
  toolPermissionsForRoles,
} from "./domain.js";
import type { IdentityRepository } from "./ports.js";
import {
  type IdentityPublicHandle,
  PUBLIC_HANDLE_MAX_ATTEMPTS,
  PUBLIC_HANDLE_RANDOM_BYTES,
  isCanonicalPublicHandle,
  publicHandleFromBytes,
} from "./public-handle.js";

const PRODUCER = "wasla-core";

/**
 * Roles only a `platform_admin` may grant (see `authorizeMembershipGrant`).
 *
 * `platform_admin` and `service` reach every tenant. `support_agent` is here
 * too because it is one of `REVIEWER_ROLES` (account-link-review.ts): holding it
 * in **any** organization makes the holder a reviewer of every account-link
 * case on the platform, which is not a tenant-scoped power, so an `org_admin`
 * of one tenant must not be able to mint it (audit F-AUTHZ-3).
 */
const GRANT_CEILING_ROLES: readonly Role[] = ["platform_admin", "service", "support_agent"];

/**
 * Roles whose permissions are not tied to the membership that carries them.
 * `platform_admin` acts in any organization; `service` holds platform-level
 * powers such as `session.issue` (B-42). Every other role's permissions apply
 * only inside the organization whose membership grants it (F-AUTHZ-2).
 */
const UNSCOPED_ROLES: readonly Role[] = ["platform_admin", "service"];

/**
 * What `authenticate` read from the authoritative store, keyed by the claims
 * object it minted (B-42, owner decision 2026-12-19).
 *
 * The claims object is the body of `GET /v1/sessions/current`, a published v1
 * shape, so nothing is added to it. This record is the other half: the session
 * the claims came from and the version of every membership they were computed
 * from. It is how a decision tells claims CORE minted from claims somebody
 * built (no entry: refused, 401), and current claims from stale ones (a
 * membership whose version, revocation or expiry moved: refused, 401).
 *
 * A WeakMap, so it is never a cache of anybody's authority: it holds only what
 * a live claims object was minted from, and every decision re-reads the store
 * and compares against it.
 */
interface MintedClaims {
  readonly session_id: string;
  readonly principal_id: string;
  /** membership_id → version, for every membership active when minted. */
  readonly versions: ReadonlyMap<string, number>;
}
const MINTED = new WeakMap<AuthenticatedPrincipal, MintedClaims>();

/**
 * The authority a decision is taken against: read from the store at the
 * moment of the decision, never from the claims a caller holds.
 */
export interface CurrentAuthority {
  readonly principal_id: string;
  /** Union of the roles of every ACTIVE membership. */
  readonly roles: readonly Role[];
  /** organization_id → roles of the active membership there. */
  readonly organizationRoles: ReadonlyMap<string, readonly Role[]>;
}

/**
 * The one question every role- or permission-gated service asks (B-42). Kept
 * as an interface so `AccountLinkService`, `AccountLinkReviewService` and
 * `FinanceAccess` depend on the decision, not on the identity module's
 * internals, and so no service can take a decision from `actor.roles` again.
 */
export interface AuthorityReader {
  currentAuthority(actor: AuthenticatedPrincipal): Promise<CurrentAuthority>;
}

/**
 * Roles a session may be issued for only by a `platform_admin` issuer (B-42a).
 *
 * `platform_admin` and `service` reach every tenant (a `service` credential
 * also holds `session.issue` itself, and some routes accept only one named
 * product's credential); `support_agent` reviews every account-link case on
 * the platform. A credential below `platform_admin` that could mint a session
 * for one of them would become it. Same set as the membership grant ceiling
 * (audit F-AUTHZ-1/3, PR #154).
 */
const SESSION_CEILING_ROLES: readonly Role[] = ["platform_admin", "service", "support_agent"];

/** Whether `error` is a refusal by the named unique constraint, on either backend. */
export function violates(error: unknown, constraint: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const named = (error as { constraint?: unknown }).constraint;
  if (named === constraint) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message.includes(`"${constraint}"`);
}
/**
 * A refusal one delivery observed that a competing delivery made true.
 *
 * Not every race is settled by the database. This one is decided by two reads
 * on two connections: a delivery that saw no channel link looked up the code and
 * found it owned by the person a twin had just committed. The refusal is real
 * against the stale read and false against the world, so it is retried like a
 * lost unique key rather than reported as a merge conflict (policy B-2).
 */
class LinkRacedError extends Error {
  constructor() {
    super("the link was applied by a concurrent delivery while this one read");
    this.name = "LinkRacedError";
  }
}

/** Unique keys a concurrent delivery of the same link can win first. */
const RACE_KEYS = [
  "identity_link_channel_type_external_id_key",
  "identity_legacy_idx",
  "principal_identity_id_key",
  "identity_public_handle_pkey",
  "identity_public_handle_wasla_code_key",
] as const;
/**
 * Attempts of one link before the losing delivery stops competing and reads.
 *
 * A bounded count alone is not enough: three deliveries of one new link can
 * each lose a unique key to one another, retry instantly, and collide again
 * while the winner is still uncommitted. The waits below give the winner the
 * window it needs to commit, and `settleIdentityLink` makes the outcome a read
 * rather than a lucky attempt.
 */
const IDENTITY_LINK_MAX_ATTEMPTS = 6;
/** Waits between attempts, in order; the last value repeats. */
const IDENTITY_LINK_BACKOFF_MS = [2, 5, 10, 20, 40] as const;
/** Reads of the committed link before a delivery that lost every race gives up. */
const IDENTITY_LINK_SETTLE_READS = 4;

/** Whether `error` is a lost race, by unique key or by a stale read. */
function isRace(error: unknown): boolean {
  return error instanceof LinkRacedError || RACE_KEYS.some((key) => violates(error, key));
}

/** Waits `ms` without holding a connection, so the winner's transaction can commit. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The wait before attempt `n` (1-based), capped at the last configured step. */
function backoffFor(attempt: number): number {
  return IDENTITY_LINK_BACKOFF_MS[
    Math.min(Math.max(attempt, 1), IDENTITY_LINK_BACKOFF_MS.length) - 1
  ]!;
}
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * The claims `authenticate` mints for one bearer token. Deeply frozen: it is a
 * description of what the store said at authentication, and nothing may edit
 * it. It is NOT what decisions are taken from — `authorize` and every other
 * gate re-read the session and the memberships (B-42) — so holding an old one
 * grants nothing the store no longer says.
 */
export interface AuthenticatedPrincipal {
  readonly principal_id: string;
  readonly identity_id: string;
  readonly session_id: string;
  readonly organization_ids: readonly string[];
  readonly roles: readonly Role[];
  readonly permissions: readonly Permission[];
  /** The external system this credential belongs to, or `null` for a person. */
  readonly service_name: string | null;
}

export interface RegisterIdentityInput {
  channel_type: ChannelType;
  /**
   * Registers this identity as an external system rather than a person. Only
   * set by an operator provisioning MARKET's or MOVE's credential.
   */
  service_name?: string | null;
  external_id: string;
  display_name?: string | null;
  correlation_id: string;
  source_system?: string;
  legacy_id?: string | null;
}

export interface RegisterIdentityResult {
  identity: Identity;
  principal: Principal;
  created: boolean;
}

export class IdentityService implements AuthorityReader {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly outbox: OutboxStore,
    private readonly boundary: TransactionBoundary,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
  ) {}

  /** Read one identity for a service that holds only its id. Throws when absent. */
  async requireIdentity(identityId: string): Promise<Identity> {
    if (!isId(identityId)) throw invalid("identity_id must be a UUID");
    const identity = await this.repo.getIdentity(identityId);
    if (!identity) throw notFound("identity not found");
    return identity;
  }

  /**
   * Resolve-or-create by channel link. Idempotent: calling twice with the same
   * (channel_type, external_id) returns the same identity and emits no second event.
   * It never merges two existing identities — that is an explicit, gated operation.
   */
  async registerIdentity(input: RegisterIdentityInput): Promise<RegisterIdentityResult> {
    if (!input.external_id.trim()) throw invalid("external_id is required");
    if (!input.correlation_id.trim()) throw invalid("correlation_id is required");

    const existingLink = await this.repo.findLink(input.channel_type, input.external_id);
    if (existingLink) return this.resolvedFromLink(existingLink.identity_id);

    const now = this.clock.now();
    const identity: Identity = {
      identity_id: newId(),
      status: "active",
      canonical_identity_id: null,
      display_name: input.display_name ?? null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      source_system: input.source_system ?? PRODUCER,
      legacy_id: input.legacy_id ?? null,
    };
    const principal: Principal = {
      principal_id: newId(),
      identity_id: identity.identity_id,
      created_at: now.toISOString(),
      service_name: input.service_name ?? null,
    };
    const link = {
      identity_link_id: newId(),
      identity_id: identity.identity_id,
      channel_type: input.channel_type,
      external_id: input.external_id,
      verified_at: now.toISOString(),
      created_at: now.toISOString(),
      erasure_requested_at: null,
    };

    // Concurrent first contact (Market S18, Core main run 49735968672): the read
    // above is outside any transaction, so N callers for the same new channel
    // account all miss it and race to insert; every loser then hit
    // UNIQUE (channel_type, external_id) and answered 500. The insert is now
    // serialized on the same advisory key AccountLinkService takes for a channel
    // (`channel:<type>:<external_id>`), and the link is re-read after the lock:
    // a caller that lost the race resolves the winner's identity — 200,
    // created:false — and stages nothing, emits nothing and audits nothing.
    //
    // ISOLATION ASSUMPTION: this re-read sees the winner's committed link only
    // because CORE's transactions run at READ COMMITTED (PostgreSQL's default;
    // `PgTransactionBoundary` issues a plain `begin`, so a database or role
    // whose default_transaction_isolation is raised breaks this too), where each statement
    // takes a fresh snapshot after the lock is granted. At REPEATABLE READ or
    // SERIALIZABLE the snapshot is taken at the transaction's first statement
    // (the lock call), so the loser would read "no link", insert, and fail on
    // the unique key again, with nothing else signalling the regression. If
    // the isolation level ever changes, this path must change with it; the
    // herd tests in tests/account-link-race.test.ts are the alarm.
    const raced = await withTransaction(this.tx, async (uow, scope) => {
      await this.repo.lockAccountLinkKeys(scope, [`channel:${input.channel_type}:${input.external_id}`]);
      const winner = await this.repo.findLink(input.channel_type, input.external_id, scope);
      if (winner) return winner.identity_id;
      uow.stage(async (scope) => {
        await this.repo.insertIdentity(identity, scope);
        await this.repo.insertPrincipal(principal, scope);
        await this.repo.insertLink(link, scope);
      });
      uow.emit(
        makeEvent({
          event_type: "core.identity.verified",
          version: 1,
          producer: PRODUCER,
          occurred_at: now,
          correlation_id: input.correlation_id,
          entity_type: "identity",
          entity_id: identity.identity_id,
          payload: {
            identity_id: identity.identity_id,
            principal_id: principal.principal_id,
            channel_type: input.channel_type,
            verified_at: now.toISOString(),
          },
        }),
      );
      uow.audit({
        actor_type: "system",
        actor_id: null,
        action: "identity.registered",
        entity_type: "identity",
        entity_id: identity.identity_id,
        correlation_id: input.correlation_id,
        metadata: { channel_type: input.channel_type },
      });
      return null;
    });
    if (raced !== null) return this.resolvedFromLink(raced);

    return { identity, principal, created: true };
  }

  /** The `created: false` answer for a channel account that already has a link. */
  private async resolvedFromLink(identityId: string): Promise<RegisterIdentityResult> {
    const identity = await this.repo.getIdentity(identityId);
    if (!identity) throw notFound("identity referenced by link does not exist");
    const principal = await this.repo.findPrincipalByIdentity(identity.identity_id);
    if (!principal) throw notFound("principal for identity does not exist");
    return { identity, principal, created: false };
  }

  /**
   * Gives an identity its public handle (Wasla ID), or returns the one it has.
   *
   * Phase 0 (ADR 0021): no route calls this and no event announces it; it is
   * the domain half of a schema a later phase links to the product's own code.
   * The code comes from a cryptographic source, and a collision with a code
   * already issued is retried a bounded number of times rather than forever:
   * a run of collisions that long means the source is broken, and the answer
   * to a broken source is a refusal, not a loop.
   */
  async assignPublicHandle(
    identityId: string,
    correlationId: string,
    random: (size: number) => Uint8Array = randomBytes,
  ): Promise<IdentityPublicHandle> {
    assertId("identity_id", identityId);
    const existing = await this.repo.getPublicHandle(identityId);
    if (existing) return existing;
    if (!(await this.repo.getIdentity(identityId))) throw notFound("identity not found");

    for (let attempt = 1; attempt <= PUBLIC_HANDLE_MAX_ATTEMPTS; attempt += 1) {
      const handle: IdentityPublicHandle = {
        identity_id: identityId,
        wasla_code: publicHandleFromBytes(random(PUBLIC_HANDLE_RANDOM_BYTES)),
        qr_token_version: 1,
        qr_rotated_at: null,
        created_at: this.clock.now().toISOString(),
      };
      try {
        await withTransaction(this.tx, (uow) => {
          uow.stage((scope) => this.repo.insertPublicHandle(handle, scope));
          uow.audit({
            actor_type: "system",
            actor_id: null,
            action: "identity.public_handle_assigned",
            entity_type: "identity",
            entity_id: identityId,
            correlation_id: correlationId,
            // The attempt count, not the code: the audit trail records that a
            // handle was issued, and the handle itself is read from its table.
            metadata: { attempt },
          });
        });
        return handle;
      } catch (error) {
        if (violates(error, "identity_public_handle_pkey")) {
          // A concurrent call won the race for this identity: its handle is the answer.
          const winner = await this.repo.getPublicHandle(identityId);
          if (winner) return winner;
          throw error;
        }
        if (!violates(error, "identity_public_handle_wasla_code_key")) throw error;
      }
    }
    throw conflict("public handle exhausted: every attempt collided with an issued code");
  }

  /**
   * The CORE side of `move.identity.linked` (ADR 0339, stage I1).
   *
   * Two facts arrive together and must not be separated: a person MOVE already
   * knows, and the Wasla ID MOVE issued to them. The identity is resolved or
   * created by the channel link — the same rule `registerIdentity` already
   * obeys — so a re-delivery cannot produce a second person. `legacy_id` is
   * recorded on the identity only when CORE has none, which is what lets a
   * person CORE met first through another channel adopt MOVE's key without
   * overwriting an earlier link.
   *
   * The code is validated, never generated and never replaced: a live `WSL-`
   * code is printed on cards and scanned from screens, so reissuing it during a
   * link would break the one thing the trust network promises. A code already
   * attached to a different identity is refused (`409`), not merged: merging
   * two people is an explicit, audited operation (policy B-2), and doing it
   * silently on an event would be the defect the whole link exists to prevent.
   * For the same reason a channel that already answers to a different MOVE
   * `legacy_id` is refused: the answer below would otherwise tell MOVE that two
   * of its users are one CORE person.
   *
   * ADR 0024 (owner decision D-2 = A): every successful application publishes
   * `core.identity.linked` through the outbox, in the same transaction as the
   * person, MOVE's key and the code — all of it commits or none of it does.
   * A refusal publishes nothing. The same inbound event_id is absorbed by the
   * inbox and never reaches this method twice; a new event_id for an existing
   * link (MOVE's reconciliation) changes nothing and publishes the answer again.
   */
  async consumeIdentityLinked(event: EventEnvelope): Promise<{
    identity_id: string;
    principal_id: string;
    created: boolean;
    wasla_code: string | null;
  }> {
    const payload = canonicalPayload<MoveIdentityLinkedPayload>(event, "move.identity.linked");
    if (payload.wasla_code !== null && !isCanonicalPublicHandle(payload.wasla_code)) {
      // Shape and check character are the domain's rules (ADR 0021). A code
      // that fails them is not a code CORE may store, and it is not corrected
      // here either: a corrected code would name nobody.
      throw invalid("wasla_code is not a canonical Wasla ID", { field: "wasla_code" });
    }

    // One transaction per attempt (ADR 0024). A concurrent delivery of the same
    // link can win a unique key between our reads and our commit; the loser's
    // transaction rolls back whole — no person, no handle, no event — and the
    // next attempt reads the winner's rows and resolves to the same identity.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.applyIdentityLink(event, payload);
      } catch (error) {
        // Every unique key the link writes can be lost to a concurrent delivery
        // (on PostgreSQL the identity row is inserted first, so two deliveries
        // of one new person collide on identity_legacy_idx before the channel
        // key). A retry re-reads the winner's committed rows, and the checks in
        // applyIdentityLink then either resolve to it or refuse with a 409.
        const raced = isRace(error);
        if (!raced) throw error;
        if (attempt < IDENTITY_LINK_MAX_ATTEMPTS) {
          await pause(backoffFor(attempt));
          continue;
        }
        // Out of attempts. The key that was lost names a row, but not *whose*
        // row it is: three deliveries of one new link can each lose a key to one
        // another and never see the winner commit. Reporting that as "the code
        // belongs to another identity" invents a merge conflict out of a
        // scheduling accident — the answer is to read the committed link, not to
        // name a culprit. Only a row that actually disagrees with this payload
        // may still be refused, and that refusal comes from applyIdentityLink.
        return await this.settleIdentityLink(event, payload, error);
      }
    }
  }

  /**
   * Decides a link whose delivery ran out of retries, by reading instead of
   * guessing.
   *
   * A committed link for this channel is the winner's work, so applying the same
   * payload over it resolves to that person, answers once more (MOVE's
   * reconciliation path is the same read), and writes nothing new. No row means
   * the races were never decided, and the last database error is the honest
   * outcome — never a fabricated conflict.
   */
  private async settleIdentityLink(
    event: EventEnvelope,
    payload: MoveIdentityLinkedPayload,
    lastError: unknown,
  ): Promise<{ identity_id: string; principal_id: string; created: boolean; wasla_code: string | null }> {
    for (let attempt = 1; attempt <= IDENTITY_LINK_SETTLE_READS; attempt += 1) {
      const link = await this.repo.findLink(payload.channel_type, payload.external_id);
      if (link) {
        try {
          return await this.applyIdentityLink(event, payload);
        } catch (error) {
          // The winner can commit between this read and the next write, or a
          // third delivery can still be settling; read again rather than fail.
          if (!isRace(error)) throw error;
        }
      }
      await pause(backoffFor(attempt));
    }
    throw lastError;
  }

  /**
   * One attempt of the link: every check first, then a single transaction that
   * writes the person (if new), MOVE's key (if not yet recorded), the Wasla ID
   * (if not yet recorded) and the `core.identity.linked` answer — or nothing.
   */
  private async applyIdentityLink(
    event: EventEnvelope,
    payload: MoveIdentityLinkedPayload,
  ): Promise<{ identity_id: string; principal_id: string; created: boolean; wasla_code: string | null }> {
    const code = payload.wasla_code;
    const now = this.clock.now();
    const nowIso = now.toISOString();

    const existingLink = await this.repo.findLink(payload.channel_type, payload.external_id);
    let identity: Identity;
    let principal: Principal;
    let link: IdentityLink | null = null;
    if (existingLink) {
      const found = await this.repo.getIdentity(existingLink.identity_id);
      if (!found) throw notFound("identity referenced by link does not exist");
      const foundPrincipal = await this.repo.findPrincipalByIdentity(found.identity_id);
      if (!foundPrincipal) throw notFound("principal for identity does not exist");
      identity = found;
      principal = foundPrincipal;
    } else {
      identity = {
        identity_id: newId(),
        status: "active",
        canonical_identity_id: null,
        display_name: payload.display_name ?? null,
        created_at: nowIso,
        updated_at: nowIso,
        source_system: "wasla-move",
        legacy_id: payload.legacy_id,
      };
      principal = {
        principal_id: newId(),
        identity_id: identity.identity_id,
        created_at: nowIso,
        service_name: null,
      };
      link = {
        identity_link_id: newId(),
        identity_id: identity.identity_id,
        channel_type: payload.channel_type,
        external_id: payload.external_id,
        verified_at: nowIso,
        created_at: nowIso,
        erasure_requested_at: null,
      };
    }
    const created = link !== null;

    // Every refusal is decided before the transaction opens, so a refused link
    // commits nothing and publishes nothing: no person, no key, no answer.
    if (
      !created &&
      identity.source_system === "wasla-move" &&
      identity.legacy_id !== null &&
      !identity.legacy_id.startsWith("erased:") &&
      identity.legacy_id !== payload.legacy_id
    ) {
      // This channel already answers to a different MOVE user. Answering the
      // second one with the same identity_id would merge two MOVE people into
      // one CORE person on MOVE's side — the silent merge B-2 forbids.
      throw conflict("identity is already linked to a different MOVE legacy_id", {
        identity_id: identity.identity_id,
      });
    }
    let needsHandle = false;
    let recordedCode: string | null = null;
    if (code !== null) {
      const owner = await this.repo.findPublicHandleByCode(code);
      if (owner && owner.identity_id !== identity.identity_id) {
        // A delivery that saw no channel link looked the code up on a different
        // connection and found it owned by the person a twin just committed.
        // That is its own link arriving late, not another identity: re-read the
        // channel and retry instead of refusing the delivery that would agree.
        if (created) {
          const twin = await this.repo.findLink(payload.channel_type, payload.external_id);
          if (twin && twin.identity_id === owner.identity_id) throw new LinkRacedError();
        }
        // The code names someone else. Merging two people is an explicit,
        // audited operation (policy B-2) and is never done from an event.
        throw conflict("wasla_code already belongs to another identity", { wasla_code: code });
      }
      const current = created ? undefined : await this.repo.getPublicHandle(identity.identity_id);
      if (current && current.wasla_code !== code) {
        throw conflict("identity already carries a different wasla_code", {
          wasla_code: current.wasla_code,
        });
      }
      needsHandle = current === undefined;
      recordedCode = code;
    } else if (!created) {
      recordedCode = (await this.repo.getPublicHandle(identity.identity_id))?.wasla_code ?? null;
    }

    // Adopt MOVE's key when CORE met this person first without one.
    // A key MOVE released (`erased:<identity_id>`, ADR 0035) counts as none: the
    // person MOVE erased is gone from MOVE, and a new MOVE user verified on a
    // channel another product still holds may carry its own key.
    const adopt = !created && (identity.legacy_id === null || identity.legacy_id.startsWith("erased:"));
    const linkedIdentity: Identity = adopt
      ? { ...identity, source_system: "wasla-move", legacy_id: payload.legacy_id, updated_at: nowIso }
      : identity;

    await withTransaction(this.tx, (uow) => {
      if (link !== null) {
        const newLink = link;
        uow.stage(async (scope) => {
          await this.repo.insertIdentity(identity, scope);
          await this.repo.insertPrincipal(principal, scope);
          await this.repo.insertLink(newLink, scope);
        });
        uow.emit(
          makeEvent({
            event_type: "core.identity.verified",
            version: 1,
            producer: PRODUCER,
            occurred_at: now,
            correlation_id: event.correlation_id,
            causation_id: event.event_id,
            entity_type: "identity",
            entity_id: identity.identity_id,
            payload: {
              identity_id: identity.identity_id,
              principal_id: principal.principal_id,
              channel_type: payload.channel_type,
              verified_at: nowIso,
            },
          }),
        );
        uow.audit({
          actor_type: "system",
          actor_id: null,
          action: "identity.registered",
          entity_type: "identity",
          entity_id: identity.identity_id,
          correlation_id: event.correlation_id,
          metadata: { channel_type: payload.channel_type },
        });
      }
      if (adopt) {
        uow.stage((scope) => this.repo.updateIdentity(linkedIdentity, scope));
        uow.audit({
          actor_type: "system",
          actor_id: null,
          action: "identity.legacy_link_recorded",
          entity_type: "identity",
          entity_id: identity.identity_id,
          correlation_id: event.correlation_id,
          metadata: { source_system: "wasla-move" },
        });
      }
      if (needsHandle && code !== null) {
        const handle: IdentityPublicHandle = {
          identity_id: identity.identity_id,
          wasla_code: code,
          qr_token_version: 1,
          qr_rotated_at: null,
          created_at: nowIso,
        };
        uow.stage((scope) => this.repo.insertPublicHandle(handle, scope));
        uow.audit({
          actor_type: "system",
          actor_id: null,
          action: "identity.public_handle_linked",
          entity_type: "identity",
          entity_id: identity.identity_id,
          correlation_id: event.correlation_id,
          // The origin, not the code: the handle table is where the code lives.
          metadata: { source_system: "wasla-move" },
        });
      }
      // The answer MOVE waits for (D-2 = A). Last in the unit of work, so the
      // outbox row exists only if every write above committed with it.
      uow.emit(
        makeEvent({
          event_type: "core.identity.linked",
          version: 1,
          producer: PRODUCER,
          occurred_at: now,
          correlation_id: event.correlation_id,
          causation_id: event.event_id,
          entity_type: "identity",
          entity_id: identity.identity_id,
          payload: {
            identity_id: identity.identity_id,
            legacy_id: payload.legacy_id,
            channel_type: payload.channel_type,
            external_id: payload.external_id,
            wasla_code: recordedCode,
            identity_created: created,
            linked_at: nowIso,
          },
        }),
      );
    });

    return {
      identity_id: identity.identity_id,
      principal_id: principal.principal_id,
      created,
      wasla_code: recordedCode,
    };
  }

  /** Boundary, outbox and audit log — the three things a commit needs. */
  private get tx() {
    return { boundary: this.boundary, outbox: this.outbox, audit: this.audit };
  }

  /**
   * Issues an opaque session token. Only its hash is persisted.
   *
   * `issued_by` is who asked for the credential, and the audit entry names it
   * as the actor. It used to name the *subject* instead, so a `service`
   * credential minting a session for someone else left an entry that said the
   * subject issued its own session — the issuer, the one fact an access review
   * of B-42 needs, was recorded nowhere. The HTTP route passes the
   * authenticated caller; an in-process call with no caller (the bootstrap
   * CLI) is the system and says so.
   */
  async issueSession(input: {
    principal_id: string;
    channel_type: ChannelType;
    correlation_id: string;
    /**
     * The caller, with its roles. Required by type whenever a caller exists, so
     * a new HTTP path cannot skip the ceiling below by forgetting a field.
     */
    issued_by?: { actor_type: "principal"; actor_id: string; roles: readonly Role[] };
  }): Promise<{ session: Session; token: string }> {
    assertId("principal_id", input.principal_id);
    const now = this.clock.now();
    const principal = await this.repo.getPrincipal(input.principal_id);
    if (!principal) throw notFound("principal not found");
    const identity = await this.repo.getIdentity(principal.identity_id);
    if (!identity) throw notFound("identity not found");
    if (identity.status !== "active") throw forbidden("identity is not active");
    // B-42a: below `platform_admin`, an issuer may not mint a session for a
    // principal holding a platform-wide role in ANY of its memberships, because
    // `authenticate` unions roles across memberships. Who an adapter may issue
    // for otherwise (B-42) is still an owner decision; this is the part every
    // option of it keeps. The bootstrap CLI has no caller and is the system.
    //
    // B-42: the target's roles are its ACTIVE memberships at this instant — a
    // revoked or expired membership grants nothing, so it neither blocks nor
    // permits. The SQL `issue_session` (ADR 0036) must apply the same filter.
    if (input.issued_by !== undefined && !input.issued_by.roles.includes("platform_admin")) {
      const held = new Set(
        (await this.repo.listMemberships(principal.principal_id))
          .filter((m) => isMembershipActive(m, now))
          .flatMap((m) => m.roles),
      );
      const platformWide = SESSION_CEILING_ROLES.filter((role) => held.has(role));
      if (platformWide.length > 0) {
        throw forbidden("only a platform_admin may issue a session for a platform-wide role", {
          roles: platformWide,
        });
      }
    }

    const token = newToken();
    const session: Session = {
      session_id: newId(),
      principal_id: principal.principal_id,
      token_hash: hashToken(token),
      channel_type: input.channel_type,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      revoked_at: null,
    };
    // No event is emitted, but the row and its audit entry still have to
    // commit together: a session that exists with no record of being issued
    // is exactly the gap an access review would be looking for.
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.insertSession(session, scope));
      uow.audit({
        actor_type: input.issued_by?.actor_type ?? "system",
        actor_id: input.issued_by?.actor_id ?? null,
        action: "session.issued",
        entity_type: "session",
        entity_id: session.session_id,
        correlation_id: input.correlation_id,
        metadata: { channel_type: input.channel_type, principal_id: principal.principal_id },
      });
    });
    return { session, token };
  }

  /**
   * Ends a session on behalf of a caller, which is the entitlement question
   * `revokeSession` below deliberately does not ask.
   *
   * Two rules, and the order between them matters:
   *
   *  - **Your own session is yours to end.** No permission is required, because
   *    logging out is not an administrative act and requiring one would mean an
   *    ordinary member could never log out.
   *  - **Anyone else's session needs `identity.write`.** Ending a session is
   *    changing who can act as an identity, which is what that permission
   *    already means.
   *
   * The authorization is checked **before** the "does this session exist"
   * refusal, so an unprivileged caller is told the same thing whether the id is
   * real or invented. That ordering is the whole point: until milestone 31 this
   * route answered `204` to anybody for any id, and simply requiring a
   * credential without this ordering would have replaced an open door with the
   * existence oracle milestone 30 spent a cycle removing from the fulfillment
   * reads.
   */
  async revokeSessionAs(
    actor: AuthenticatedPrincipal,
    sessionId: string,
    correlationId: string,
  ): Promise<void> {
    assertId("session_id", sessionId);
    // Whose session this is is decided by the principal CORE minted the claims
    // for, never by a `principal_id` written on an object (B-42).
    const minted = MINTED.get(actor);
    if (minted === undefined) throw unauthenticated("claims were not issued by CORE; re-authenticate");
    const session = await this.repo.getSession(sessionId);
    if (session === undefined || session.principal_id !== minted.principal_id) {
      await this.authorize(actor, "identity.write");
    }
    if (session === undefined) throw notFound("session not found");
    await this.revokeSession(session.session_id, correlationId);
  }

  async revokeSession(sessionId: string, correlationId: string): Promise<void> {
    assertId("session_id", sessionId);
    const session = await this.repo.getSession(sessionId);
    if (!session) throw notFound("session not found");
    if (session.revoked_at !== null) return;
    // A copy, not an in-place edit. Mutating the stored object would make the
    // change visible before the commit and leave the journal nothing to
    // restore, because the pre-image and the new value would be one object.
    const revoked: Session = { ...session, revoked_at: this.clock.now().toISOString() };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.updateSession(revoked, scope));
      uow.audit({
        actor_type: "principal",
        actor_id: revoked.principal_id,
        action: "session.revoked",
        entity_type: "session",
        entity_id: revoked.session_id,
        correlation_id: correlationId,
        metadata: {},
      });
    });
  }

  /** The owner of a principal's Idempotency-Key records: the principal, not the session. */
  retryCaller(principal: AuthenticatedPrincipal): string {
    return principal.principal_id;
  }

  /**
   * Authenticates a bearer token and mints the claims for this request.
   *
   * Everything is read from the store: the session by the token's hash (the
   * token is opaque random bytes and carries no claims, so there is nothing in
   * it to tamper with), the principal, the identity, and the memberships that
   * are ACTIVE now — not revoked, not expired (B-42). The claims are frozen and
   * registered; they describe this moment and are not what later decisions are
   * taken from (see `currentAuthority`).
   */
  async authenticate(token: string): Promise<AuthenticatedPrincipal> {
    if (!token) throw unauthenticated();
    const now = this.clock.now();
    const session = await this.repo.getSessionByTokenHash(hashToken(token));
    if (!session) throw unauthenticated("unknown session token");
    if (!isSessionActive(session, now)) throw unauthenticated("session expired or revoked");

    const principal = await this.repo.getPrincipal(session.principal_id);
    if (!principal) throw unauthenticated("principal no longer exists");
    const identity = await this.repo.getIdentity(principal.identity_id);
    if (!identity || identity.status !== "active") throw forbidden("identity is not active");

    const memberships = (await this.repo.listMemberships(principal.principal_id)).filter((m) =>
      isMembershipActive(m, now),
    );
    const roles = [...new Set(memberships.flatMap((m) => m.roles))];
    const actor: AuthenticatedPrincipal = Object.freeze({
      principal_id: principal.principal_id,
      identity_id: identity.identity_id,
      session_id: session.session_id,
      organization_ids: Object.freeze(memberships.map((m) => m.organization_id)),
      roles: Object.freeze(roles),
      permissions: Object.freeze([...permissionsForRoles(roles)]),
      service_name: principal.service_name,
    });
    MINTED.set(
      actor,
      Object.freeze({
        session_id: session.session_id,
        principal_id: principal.principal_id,
        versions: new Map(memberships.map((m) => [m.membership_id, m.version] as const)),
      }),
    );
    return actor;
  }

  /**
   * The authority `actor` holds NOW, read from the authoritative store (B-42).
   *
   * Every decision goes through here, and refuses, in this order:
   *
   *  - claims CORE did not mint, including a faithful copy or an edited copy
   *    of claims it did (401) — the claims object is the only handle, and a
   *    handle anybody can build is not one;
   *  - a session that is no longer active: revoked, expired, or no longer the
   *    principal's (401);
   *  - an identity that is no longer active (403, as `authenticate` answers);
   *  - claims minted under memberships that have since changed — a role
   *    change, a revocation, an expiry, a new grant (401, "stale"). A caller
   *    re-authenticates and gets claims for what the store says now.
   *
   * There is no cache in front of this: two reads per decision is the price
   * of a revocation being honoured by the very next decision.
   */
  async currentAuthority(actor: AuthenticatedPrincipal): Promise<CurrentAuthority> {
    const minted = MINTED.get(actor);
    if (minted === undefined) throw unauthenticated("claims were not issued by CORE; re-authenticate");
    const now = this.clock.now();
    const session = await this.repo.getSession(minted.session_id);
    if (session === undefined || session.principal_id !== minted.principal_id || !isSessionActive(session, now)) {
      throw unauthenticated("session expired or revoked");
    }
    const principal = await this.repo.getPrincipal(minted.principal_id);
    if (!principal) throw unauthenticated("principal no longer exists");
    const identity = await this.repo.getIdentity(principal.identity_id);
    if (!identity || identity.status !== "active") throw forbidden("identity is not active");

    const memberships = (await this.repo.listMemberships(minted.principal_id)).filter((m) =>
      isMembershipActive(m, now),
    );
    const stale =
      memberships.length !== minted.versions.size ||
      memberships.some((m) => minted.versions.get(m.membership_id) !== m.version);
    if (stale) throw unauthenticated("session claims are stale: a membership changed; re-authenticate");
    return {
      principal_id: minted.principal_id,
      roles: [...new Set(memberships.flatMap((m) => m.roles))],
      organizationRoles: new Map(memberships.map((m) => [m.organization_id, [...m.roles]] as const)),
    };
  }

  /**
   * The roles that apply inside `organizationId`: the roles of the active
   * membership there, plus any role whose reach is not tied to a membership.
   * The union over every membership is right for an unscoped question and
   * wrong for a scoped one — an `org_admin` of tenant A who is an `org_member`
   * of tenant B is not an administrator of B (F-AUTHZ-2).
   */
  private rolesIn(authority: CurrentAuthority, organizationId: string): Role[] {
    const scoped = authority.organizationRoles.get(organizationId) ?? [];
    const unscoped = authority.roles.filter((role) => UNSCOPED_ROLES.includes(role));
    return [...new Set([...scoped, ...unscoped])];
  }

  /**
   * The channel links held for an identity.
   *
   * Published so that another module can ask "where can this identity be
   * reached" without reading identity's tables (ADR 0017). Added for the
   * notification module's `ChannelDirectory`, which needs a verified address and
   * must not be given a way to look one up behind this service's back.
   *
   * Returns the links as they are, including unverified ones: whether an
   * unverified link may be used is the caller's decision to justify, and this
   * service filtering silently would hide it.
   */
  async channelLinks(identityId: string): Promise<IdentityLink[]> {
    assertId("identity_id", identityId);
    return await this.repo.listLinksForIdentity(identityId);
  }

  async grantMembership(input: {
    principal_id: string;
    organization_id: string;
    roles: Role[];
    correlation_id: string;
    /** The principal who granted it, recorded in the audit entry; absent for an operator/bootstrap grant. */
    granted_by?: string;
    /** When the membership stops granting anything; `null`/absent: never. Must be in the future. */
    expires_at?: string | null;
  }): Promise<Membership> {
    assertId("principal_id", input.principal_id);
    assertId("organization_id", input.organization_id);
    const now = this.clock.now();
    const expiresAt = this.expiryAfter(input.expires_at ?? null, now);
    if (!await this.repo.getPrincipal(input.principal_id)) throw notFound("principal not found");
    const existing = await this.repo.findMembership(input.principal_id, input.organization_id);
    if (existing && isMembershipActive(existing, now)) {
      throw conflict("membership already exists");
    }
    if (existing) {
      // A revoked or expired membership is re-granted in place, under a new
      // version: one row per (principal, organization) stays true, the old
      // grant's history stays in the audit trail, and every claim minted under
      // the old version stays stale (B-42).
      const regranted: Membership = {
        ...existing,
        roles: input.roles,
        version: existing.version + 1,
        revoked_at: null,
        expires_at: expiresAt,
      };
      await this.writeMembership(regranted, existing.version, "membership.granted", input.correlation_id, input.granted_by, {
        organization_id: input.organization_id,
        roles: input.roles,
        expires_at: expiresAt,
        regranted: true,
      });
      return regranted;
    }
    const membership: Membership = {
      membership_id: newId(),
      principal_id: input.principal_id,
      organization_id: input.organization_id,
      roles: input.roles,
      created_at: now.toISOString(),
      version: 1,
      expires_at: expiresAt,
      revoked_at: null,
    };
    // Membership is an authorization fact. The grant and the record of who
    // granted it commit together or not at all.
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.insertMembership(membership, scope));
      uow.audit({
        ...this.membershipActor(input.granted_by),
        action: "membership.granted",
        entity_type: "membership",
        entity_id: membership.membership_id,
        correlation_id: input.correlation_id,
        metadata: {
          organization_id: input.organization_id,
          roles: input.roles,
          version: membership.version,
          expires_at: expiresAt,
        },
      });
    });
    return membership;
  }

  /**
   * Ends a membership now (B-42). Takes effect for every existing session at
   * its next decision: claims minted while it was active are stale from the
   * commit on. Idempotent: an already revoked membership is returned as it is,
   * with its first revocation instant and version. The row is kept.
   */
  async revokeMembership(input: {
    membership_id: string;
    correlation_id: string;
    revoked_by?: string;
  }): Promise<Membership> {
    assertId("membership_id", input.membership_id);
    for (;;) {
      const current = await this.repo.getMembership(input.membership_id);
      if (!current) throw notFound("membership not found");
      if (current.revoked_at !== null) return current;
      const revoked: Membership = {
        ...current,
        version: current.version + 1,
        revoked_at: this.clock.now().toISOString(),
      };
      try {
        await this.writeMembership(revoked, current.version, "membership.revoked", input.correlation_id, input.revoked_by, {
          organization_id: current.organization_id,
          roles: current.roles,
        });
        return revoked;
      } catch (error) {
        // A concurrent change moved the version first. A revocation does not
        // lose to a role change: it re-reads and revokes what is there now.
        if (error instanceof CoreError && error.code === "conflict") continue;
        throw error;
      }
    }
  }

  /**
   * Replaces a membership's roles, conditionally on the version the caller
   * read (B-42). A version that moved is a `409` and changes nothing; a
   * revoked or expired membership is not edited (re-grant it instead).
   */
  async changeMembershipRoles(input: {
    membership_id: string;
    roles: Role[];
    expected_version: number;
    correlation_id: string;
    changed_by?: string;
  }): Promise<Membership> {
    assertId("membership_id", input.membership_id);
    if (input.roles.length === 0) throw invalid("roles must not be empty", { field: "roles" });
    const current = await this.repo.getMembership(input.membership_id);
    if (!current) throw notFound("membership not found");
    if (current.version !== input.expected_version) {
      throw conflict("membership changed since it was read; reload and retry", {
        membership_id: current.membership_id,
        version: current.version,
      });
    }
    if (!isMembershipActive(current, this.clock.now())) {
      throw conflict("membership is revoked or expired; grant it again instead", {
        membership_id: current.membership_id,
      });
    }
    const changed: Membership = { ...current, roles: input.roles, version: current.version + 1 };
    await this.writeMembership(changed, current.version, "membership.roles_changed", input.correlation_id, input.changed_by, {
      organization_id: current.organization_id,
      roles: input.roles,
      previous_roles: current.roles,
    });
    return changed;
  }

  /** Every membership of a principal as stored, active or not (operators, tests). */
  async membershipsOf(principalId: string): Promise<Membership[]> {
    assertId("principal_id", principalId);
    return await this.repo.listMemberships(principalId);
  }

  /** A conditional membership write and its audit entry, in one transaction. */
  private async writeMembership(
    next: Membership,
    expectedVersion: number,
    action: "membership.granted" | "membership.revoked" | "membership.roles_changed",
    correlationId: string,
    actorId: string | undefined,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await withTransaction(this.tx, (uow) => {
      uow.stage(async (scope) => {
        const applied = await this.repo.updateMembership(next, expectedVersion, scope);
        // Lost the race: the version moved between the read and this write.
        // Throwing rolls the unit back, so no audit entry claims a change
        // that did not happen.
        if (!applied) {
          throw conflict("membership changed since it was read; reload and retry", {
            membership_id: next.membership_id,
          });
        }
      });
      uow.audit({
        ...this.membershipActor(actorId),
        action,
        entity_type: "membership",
        entity_id: next.membership_id,
        correlation_id: correlationId,
        metadata: { ...metadata, version: next.version },
      });
    });
  }

  private membershipActor(actorId: string | undefined) {
    return actorId !== undefined
      ? { actor_type: "principal" as const, actor_id: actorId }
      : { actor_type: "system" as const, actor_id: null };
  }

  /** A membership expiry: `null`, or an ISO instant strictly after `now`. */
  private expiryAfter(expiresAt: string | null, now: Date): string | null {
    if (expiresAt === null) return null;
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at)) throw invalid("expires_at must be an ISO-8601 instant", { field: "expires_at" });
    if (at <= now.getTime()) throw invalid("expires_at must be in the future", { field: "expires_at" });
    return new Date(at).toISOString();
  }

  /**
   * The Tool Plane's question (`POST /v1/tools/access/check`). Same shape as
   * `authorize`: the permission comes from the caller's roles, and an
   * organization the caller is not a member of is refused unless the caller is
   * a `platform_admin`. Answers a boolean; never throws for a refusal.
   */
  async hasToolPermission(
    actor: AuthenticatedPrincipal,
    permission: ToolPermission,
    organizationId?: string,
  ): Promise<boolean> {
    const authority = await this.currentAuthority(actor);
    if (!toolPermissionsForRoles(authority.roles).has(permission)) return false;
    if (organizationId === undefined || authority.roles.includes("platform_admin")) return true;
    if (!authority.organizationRoles.has(organizationId)) return false;
    return toolPermissionsForRoles(this.rolesIn(authority, organizationId)).has(permission);
  }

  /**
   * The role ceiling on a membership grant (audit finding F-AUTHZ-1).
   *
   * `organization.write` on the target organization is necessary but not
   * sufficient. Roles are not scoped per membership: `authenticate` unions the
   * roles of every membership, and `authorize` lets `platform_admin` act in any
   * organization. So a role whose reach is the whole platform —
   * `platform_admin`, and `service` (which holds `session.issue` for any
   * principal, B-42) — may be granted only by a `platform_admin`. Without this,
   * an `org_admin` granted `platform_admin` to a colleague inside its own
   * tenant and that colleague read every other tenant.
   */
  async authorizeMembershipGrant(
    actor: AuthenticatedPrincipal,
    organizationId: string,
    roles: readonly Role[],
  ): Promise<void> {
    const authority = await this.authorize(actor, "organization.write", organizationId);
    const platformWide = roles.filter((role) => GRANT_CEILING_ROLES.includes(role));
    if (platformWide.length > 0 && !authority.roles.includes("platform_admin")) {
      throw forbidden("only a platform_admin may grant a platform-wide role", {
        roles: platformWide,
      });
    }
  }

  /**
   * Authorization check. Tenant isolation is enforced here: a permission is only
   * granted inside an organization the principal belongs to.
   *
   * B-42: decided from `currentAuthority` — the session and the memberships
   * as the store holds them at this call — and never from the permissions
   * written on the claims. Answers the authority it decided from, so a caller
   * that needs a role (the platform-operator surfaces) asks the same read.
   */
  async authorize(
    actor: AuthenticatedPrincipal,
    permission: Permission,
    organizationId?: string,
  ): Promise<CurrentAuthority> {
    const authority = await this.currentAuthority(actor);
    if (!permissionsForRoles(authority.roles).has(permission)) {
      throw forbidden("missing permission", { permission });
    }
    if (organizationId === undefined || authority.roles.includes("platform_admin")) return authority;
    if (!authority.organizationRoles.has(organizationId)) {
      throw forbidden("principal is not a member of this organization", {
        organization_id: organizationId,
      });
    }
    // The permission has to come from a role held **in this organization**
    // (or from an unscoped role), not from a membership somewhere else.
    if (!permissionsForRoles(this.rolesIn(authority, organizationId)).has(permission)) {
      throw forbidden("missing permission in this organization", {
        permission,
        organization_id: organizationId,
      });
    }
    return authority;
  }
}
