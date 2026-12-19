import type { TransactionBoundary, TransactionScope } from "../../platform/persistence/transaction.js";
import type { Clock } from "../../platform/clock.js";
import { conflict, forbidden, invalid, notFound, unavailable } from "../../platform/errors.js";
import { newId } from "../../platform/ids.js";
import type { AuditLog } from "../../platform/audit/audit.js";
import { makeEvent } from "../../platform/eventing/envelope.js";
import type { OutboxStore } from "../../platform/eventing/outbox.js";
import { withTransaction } from "../../platform/eventing/unit-of-work.js";
import {
  ACCOUNT_LINK_BASES,
  ACCOUNT_SYSTEMS,
  type AccountLink,
  type AccountLinkBasis,
  type AccountSystem,
  type ChannelType,
  type Identity,
  type IdentityLink,
  type Principal,
} from "./domain.js";
import type { IdentityRepository } from "./ports.js";
import { AccountLinkReviewService, type AccountLinkReviewCase, type OpenReviewCaseResult } from "./account-link-review.js";
import { violates, type AuthenticatedPrincipal, type AuthorityReader } from "./service.js";

const PRODUCER = "wasla-core";

/** How far ahead of CORE's clock a product's verification time may be. */
export const VERIFIED_AT_MAX_SKEW_MS = 5 * 60 * 1000;
/** An identifier longer than this is not an account id or a channel id. */
export const ACCOUNT_ID_MAX_LENGTH = 200;
/** Lost unique-key races are re-read and decided again, a bounded number of times. */
const LINK_MAX_ATTEMPTS = 3;
/** Prefix of the erasure marker (migration 0034). No channel issues such an identifier. */
export const ERASED_PREFIX = "erased:";
const RACE_KEYS = [
  "account_link_account_active_key",
  "account_link_identity_active_key",
  "identity_link_channel_type_external_id_key",
  "principal_identity_id_key",
] as const;

export interface LinkAccountInput {
  account_id: string;
  channel_type: string;
  external_id: string;
  verified_at: string;
  correlation_id: string;
}

export interface LinkAccountResult {
  link: AccountLink;
  created: boolean;
  identity_created: boolean;
}

/**
 * The cross-product link layer (ADR 0027).
 *
 * MOVE PRO, MARKET and TRUST each own their accounts, sessions and permissions.
 * This service does not log anyone in and grants nothing inside a product; it
 * records that a product account is a CORE identity, so the products can share
 * the facts that need one subject (a rating, a trust relationship, a payment)
 * without sharing accounts.
 *
 * Three rules make a wrong merge impossible rather than unlikely:
 *
 * 1. The product is the credential. `system` is the caller's `service_name`,
 *    never a request field, so one product cannot write or read another's links.
 * 2. A link rests only on an exact, product-verified channel identifier
 *    (telegram, phone, email). Names, similar numbers and any other data are
 *    not accepted as a basis, because the API has nowhere to put them.
 * 3. Nothing is merged. An account already linked to someone else, or a person
 *    already linked to another account in the same product, is a `409` that
 *    names the existing link; resolving it is an explicit unlink followed by a
 *    new link, both audited.
 */
export class AccountLinkService {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly outbox: OutboxStore,
    private readonly boundary: TransactionBoundary,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
    private readonly reviews: AccountLinkReviewService,
    /** Where the caller's CURRENT roles come from (B-42); never `actor.roles`. */
    private readonly authority: AuthorityReader,
  ) {}

  private get tx() {
    return { boundary: this.boundary, outbox: this.outbox, audit: this.audit };
  }

  /** The product a credential speaks for, or a refusal. */
  async systemOf(actor: AuthenticatedPrincipal): Promise<AccountSystem> {
    // Gated on the `service` role and the credential's own name rather than on
    // a new permission: a new value in the published Permission enum would be a
    // breaking change for every consumer that validates `permissions` strictly,
    // and the role plus the name is the exact statement "this is that product".
    // The role is read from the store at this call (B-42), not from the claims.
    const { roles } = await this.authority.currentAuthority(actor);
    if (!roles.includes("service")) {
      throw forbidden("account links are managed by a product's service credential");
    }
    const name = actor.service_name;
    if (name === null || !(ACCOUNT_SYSTEMS as readonly string[]).includes(name)) {
      throw forbidden(
        `only a product's own service credential may manage its account links (${ACCOUNT_SYSTEMS.join(", ")})`,
      );
    }
    return name as AccountSystem;
  }

  private accountId(value: string): string {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed !== value || value.length > ACCOUNT_ID_MAX_LENGTH) {
      throw invalid("account_id must be a non-empty identifier without surrounding spaces", {
        max_length: ACCOUNT_ID_MAX_LENGTH,
      });
    }
    return value;
  }

  private validate(input: LinkAccountInput): {
    accountId: string;
    basis: AccountLinkBasis;
    externalId: string;
    verifiedAt: string;
  } {
    const accountId = this.accountId(input.account_id);
    if (!(ACCOUNT_LINK_BASES as readonly string[]).includes(input.channel_type)) {
      throw invalid("a link rests only on a channel the product verified", {
        allowed: [...ACCOUNT_LINK_BASES],
      });
    }
    const externalId = input.external_id;
    if (externalId.trim() === "" || externalId.trim() !== externalId || externalId.length > ACCOUNT_ID_MAX_LENGTH) {
      throw invalid("external_id must be the exact identifier the channel issued", {
        max_length: ACCOUNT_ID_MAX_LENGTH,
      });
    }
    if (externalId.startsWith(ERASED_PREFIX)) {
      // The erasure marker of migration 0034. Accepting it would let a link be
      // created that reads as already erased (ADR 0035).
      throw invalid("external_id must be the exact identifier the channel issued", {
        max_length: ACCOUNT_ID_MAX_LENGTH,
      });
    }
    const parsed = Date.parse(input.verified_at);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(input.verified_at) || Number.isNaN(parsed)) {
      throw invalid("verified_at must be an ISO-8601 timestamp");
    }
    if (parsed > this.clock.now().getTime() + VERIFIED_AT_MAX_SKEW_MS) {
      throw invalid("verified_at is in the future: a channel cannot have been verified yet");
    }
    return {
      accountId,
      basis: input.channel_type as AccountLinkBasis,
      externalId,
      verifiedAt: new Date(parsed).toISOString(),
    };
  }

  async linkAccount(actor: AuthenticatedPrincipal, input: LinkAccountInput): Promise<LinkAccountResult> {
    const system = await this.systemOf(actor);
    const valid = this.validate(input);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.attemptLink(actor, system, valid, input.correlation_id);
      } catch (error) {
        const raced = RACE_KEYS.some((key) => violates(error, key));
        if (!raced || attempt >= LINK_MAX_ATTEMPTS) throw error;
        // A concurrent call committed the row this one was about to write; the
        // next attempt reads it and decides again, which is either the same
        // link (an idempotent 200) or a conflict naming it.
      }
    }
  }

  /**
   * One decision, made on a world that cannot move under it.
   *
   * Measured defect this replaces (docs/governance/ACCOUNT-LINK-CONCURRENCY.md §3): the
   * reads the decision rests on — the channel's owner, then the account's
   * active link — used to be separate autocommit statements on the pool, each
   * with its own READ COMMITTED snapshot. A twin request that committed between
   * them left the loser holding "nobody owns this channel" and "this account
   * belongs to the person who owns this channel" at once, and it answered a
   * false `409 account linked elsewhere` and opened a review case for a
   * conflict that did not exist. No unique key fires on that path — the loser
   * never reaches a write — so the RACE_KEYS retry could not catch it.
   *
   * Now the decision runs in one transaction that first takes an advisory lock
   * on the account key and on the channel key, and every read is on that
   * transaction's connection. Any two calls that could disagree about one
   * account or one channel share a key, so they are decided one after the
   * other, and each read sees everything the previous decision committed.
   * What no shared key covers — two different channels of one person linking
   * two accounts of one product — is still settled by
   * `account_link_identity_active_key`, and the loser's retry re-reads under
   * the locks. A refusal stages nothing; the review case is opened after the
   * locks are released, in its own transaction, as before.
   */
  private async attemptLink(
    actor: AuthenticatedPrincipal,
    system: AccountSystem,
    valid: { accountId: string; basis: AccountLinkBasis; externalId: string; verifiedAt: string },
    correlationId: string,
  ): Promise<LinkAccountResult> {
    type Refusal = {
      review: Parameters<AccountLinkService["openReview"]>[4];
      message: string;
      details: (reviewCaseId: string) => Record<string, unknown>;
    };
    const decided = await withTransaction(
      this.tx,
      async (uow, scope): Promise<{ result: LinkAccountResult } | { refusal: Refusal }> => {
        await this.repo.lockAccountLinkKeys(scope, [
          `account:${system}:${valid.accountId}`,
          `channel:${valid.basis}:${valid.externalId}`,
        ]);
        const channel = await this.repo.findLink(valid.basis, valid.externalId, scope);
        let identity: Identity | undefined;
        if (channel) {
          identity = await this.repo.getIdentity(channel.identity_id, scope);
          if (!identity) throw notFound("identity referenced by link does not exist");
          if (identity.status !== "active") {
            // A refusal with nowhere to go is a dead end for the product; the case
            // gives it an id, an owner and a decision to point at. Nothing about the
            // links changes: this only records why the attempt was refused.
            const status = identity.status;
            return {
              refusal: {
                review: {
                  conflict_kind: "verified_channel_inactive",
                  existing_link: null,
                  existing_identity_id: identity.identity_id,
                  claimed_identity_id: null,
                  evidence: { identity_status: status },
                },
                message: "the verified channel belongs to an identity that is not active",
                details: (id) => ({ identity_status: status, review_case_id: id }),
              },
            };
          }
        }

        const existing = await this.repo.findActiveAccountLink(system, valid.accountId, scope);
        if (existing) {
          if (identity && existing.identity_id === identity.identity_id) {
            return { result: { link: existing, created: false, identity_created: false } };
          }
          return {
            refusal: {
              review: {
                conflict_kind: "account_linked_elsewhere",
                existing_link: existing,
                existing_identity_id: existing.identity_id,
                claimed_identity_id: identity?.identity_id ?? null,
                evidence: { existing_account_link_id: existing.account_link_id },
              },
              message:
                "this account is already linked to a different CORE identity; CORE does not merge accounts — unlink it first",
              details: (id) => ({ account_link_id: existing.account_link_id, review_case_id: id }),
            },
          };
        }
        if (identity) {
          const other = await this.repo.findActiveAccountLinkForIdentity(identity.identity_id, system, scope);
          if (other) {
            return {
              refusal: {
                review: {
                  conflict_kind: "identity_linked_elsewhere",
                  existing_link: other,
                  existing_identity_id: identity.identity_id,
                  claimed_identity_id: null,
                  evidence: { existing_account_link_id: other.account_link_id, existing_account_id: other.account_id },
                },
                message:
                  "this verified channel already links another account in the same product; CORE does not merge accounts",
                details: (id) => ({ account_link_id: other.account_link_id, review_case_id: id }),
              },
            };
          }
        }

        const nowIso = this.clock.now().toISOString();
        const identityCreated = identity === undefined;
        const subject: Identity = identity ?? {
          identity_id: newId(),
          status: "active",
          canonical_identity_id: null,
          display_name: null,
          created_at: nowIso,
          updated_at: nowIso,
          source_system: system,
          legacy_id: null,
        };
        const principal: Principal | undefined = identityCreated
          ? { principal_id: newId(), identity_id: subject.identity_id, created_at: nowIso, service_name: null }
          : undefined;
        const channelLink: IdentityLink | undefined = identityCreated
          ? {
              identity_link_id: newId(),
              identity_id: subject.identity_id,
              channel_type: valid.basis,
              external_id: valid.externalId,
              verified_at: valid.verifiedAt,
              created_at: nowIso,
              erasure_requested_at: null,
            }
          : undefined;
        const link: AccountLink = {
          account_link_id: newId(),
          identity_id: subject.identity_id,
          system,
          account_id: valid.accountId,
          basis_channel_type: valid.basis,
          basis_external_id: valid.externalId,
          basis_verified_at: valid.verifiedAt,
          status: "active",
          linked_at: nowIso,
          unlinked_at: null,
        };

        uow.stage(async (writeScope) => {
          if (principal && channelLink) {
            await this.repo.insertIdentity(subject, writeScope);
            await this.repo.insertPrincipal(principal, writeScope);
            await this.repo.insertLink(channelLink, writeScope);
          }
          await this.repo.insertAccountLink(link, writeScope);
        });
        if (principal) {
          uow.emit(
            makeEvent({
              event_type: "core.identity.verified",
              version: 1,
              producer: PRODUCER,
              occurred_at: new Date(nowIso),
              correlation_id: correlationId,
              entity_type: "identity",
              entity_id: subject.identity_id,
              payload: {
                identity_id: subject.identity_id,
                principal_id: principal.principal_id,
                channel_type: valid.basis,
                verified_at: valid.verifiedAt,
              },
            }),
          );
          uow.audit({
            actor_type: "service",
            actor_id: actor.principal_id,
            action: "identity.registered",
            entity_type: "identity",
            entity_id: subject.identity_id,
            correlation_id: correlationId,
            metadata: { channel_type: valid.basis, via: "account_link", system },
          });
        }
        uow.audit({
          actor_type: "service",
          actor_id: actor.principal_id,
          action: "account.linked",
          entity_type: "account_link",
          entity_id: link.account_link_id,
          correlation_id: correlationId,
          // The basis channel's type, not its identifier: the audit trail says how
          // the link was justified; the identifier itself is read from the row.
          metadata: {
            system,
            identity_id: subject.identity_id,
            basis_channel_type: valid.basis,
            identity_created: identityCreated,
          },
        });
        return { result: { link, created: true, identity_created: identityCreated } };
      },
    );
    if ("result" in decided) return decided.result;
    const { refusal } = decided;
    const review = await this.openReview(actor, system, valid, correlationId, refusal.review);
    throw conflict(refusal.message, refusal.details(review.review_case.review_case_id));
  }

  /**
   * Opens (or finds) the review case for a refused link. Idempotent by
   * (system, account_id): a retrying product gets the same case id, not a
   * second case. A failure to record the case never masks the conflict itself —
   * the caller still gets its 409 — so this deliberately lets the caller decide
   * the error path; here the case is best-effort evidence, and a database
   * failure surfaces as the original conflict without an id only if the write
   * itself failed, which the caller will see as a 500 rather than a silent 409.
   */
  private async openReview(
    actor: AuthenticatedPrincipal,
    system: AccountSystem,
    valid: { accountId: string; basis: AccountLinkBasis; externalId: string; verifiedAt: string },
    correlationId: string,
    detail: {
      conflict_kind: "account_linked_elsewhere" | "identity_linked_elsewhere" | "verified_channel_inactive";
      existing_link: AccountLink | null;
      existing_identity_id: string;
      claimed_identity_id: string | null;
      evidence: Record<string, unknown>;
    },
  ): Promise<OpenReviewCaseResult> {
    return this.reviews.openCaseForConflict({
      system,
      account_id: valid.accountId,
      conflict_kind: detail.conflict_kind,
      existing_link: detail.existing_link,
      existing_identity_id: detail.existing_identity_id,
      claimed_identity_id: detail.claimed_identity_id,
      channel_type: valid.basis,
      channel_external_id: valid.externalId,
      correlation_id: correlationId,
      opened_by_principal_id: actor.principal_id,
      evidence: detail.evidence,
    });
  }

  /** The caller's own product's active link for one of its accounts. */
  async getAccountLink(actor: AuthenticatedPrincipal, accountId: string): Promise<AccountLink> {
    const system = await this.systemOf(actor);
    const link = await this.repo.findActiveAccountLink(system, this.accountId(accountId));
    if (!link) throw notFound("no active link for this account");
    return link;
  }

  /**
   * Ends a link. The row stays, as history; only an active link can be ended,
   * so a repeat finds nothing active and answers 404 without writing.
   */
  async unlinkAccount(
    actor: AuthenticatedPrincipal,
    accountId: string,
    reason: string,
    correlationId: string,
  ): Promise<AccountLink> {
    const system = await this.systemOf(actor);
    const trimmedReason = reason.trim();
    if (trimmedReason === "" || trimmedReason.length > 500) {
      throw invalid("an unlink needs a stated reason of at most 500 characters");
    }
    const account = this.accountId(accountId);
    if (!(await this.repo.findActiveAccountLink(system, account))) throw notFound("no active link for this account");
    const nowIso = this.clock.now().toISOString();
    const unlinked = await withTransaction(this.tx, async (uow, scope) => {
      // Same lock order as a link and an erasure: the account, then channels.
      await this.repo.lockAccountLinkKeys(scope, [`account:${system}:${account}`]);
      const link = await this.repo.findActiveAccountLink(system, account, scope);
      if (!link) throw notFound("no active link for this account");
      const ended: AccountLink = { ...link, status: "unlinked", unlinked_at: nowIso };
      await this.repo.updateAccountLink(ended, scope);
      uow.audit({
        actor_type: "service",
        actor_id: actor.principal_id,
        action: "account.unlinked",
        entity_type: "account_link",
        entity_id: link.account_link_id,
        correlation_id: correlationId,
        metadata: { system, identity_id: link.identity_id, reason: trimmedReason },
      });
      // ADR 0035 §7 (directive §12.15): this link may have been what kept
      // another product's erased contact raw. Re-check the identity's marked
      // channel links now, so the value does not wait for a later erasure.
      const awaiting = await this.repo.listIdentityLinksAwaitingErasure([link.identity_id], scope);
      if (awaiting.length > 0) {
        const candidates = new Map<string, { channel: ChannelType; externalId: string }>();
        for (const l of awaiting) candidates.set(`${l.channel_type}:${l.external_id}`, { channel: l.channel_type, externalId: l.external_id });
        await this.repo.lockAccountLinkKeys(scope, [...candidates.keys()].sort().map((key) => `channel:${key}`));
        await this.settleChannelLinks(candidates, { uow, scope, actor, system, nowIso, correlationId, via: "release" });
      }
      return ended;
    });
    return unlinked;
  }

  /**
   * Why a channel link must keep its raw value for now, or `null` when nothing
   * holds it (ADR 0035 §4, review on #153). Checked in this order:
   *
   *   - `active_link:<system>`: an ACTIVE account link of that product rests
   *     on this exact basis, or the identity has an active link in that
   *     product: erasing the channel would split that product's person in two;
   *   - `legacy_id`: MOVE resolves this identity through its legacy key, and
   *     CORE does not record which of the identity's channels MOVE linked.
   *
   * The reason names a product or the key's existence, never a value.
   */
  private async retentionReason(link: IdentityLink, scope: TransactionScope): Promise<RetentionReason | null> {
    const onBasis = await this.repo.activeAccountLinkSystemsOnBasis(link.channel_type, link.external_id, scope);
    if (onBasis.length > 0) return `active_link:${onBasis[0]!}`;
    for (const other of ACCOUNT_SYSTEMS) {
      if (await this.repo.findActiveAccountLinkForIdentity(link.identity_id, other, scope)) return `active_link:${other}`;
    }
    const identity = await this.repo.getIdentity(link.identity_id, scope);
    if (!identity) throw new Error("identity_link without its identity");
    if (legacyHeld(identity)) return "legacy_id";
    return null;
  }

  /**
   * Erases or retains each channel link in `candidates`, under channel locks the
   * caller already holds. Shared by the account erasure, the MOVE legacy
   * erasure and the re-check an unlink triggers, so the three cannot disagree
   * on when a raw value may go. Re-reads every link under the lock.
   */
  private async settleChannelLinks(
    candidates: ReadonlyMap<string, { channel: ChannelType; externalId: string }>,
    ctx: {
      uow: { audit(entry: Parameters<AuditLog["record"]>[0]): void };
      scope: TransactionScope;
      actor: AuthenticatedPrincipal;
      system: AccountSystem;
      nowIso: string;
      correlationId: string;
      via: "erasure" | "legacy_erasure" | "release";
    },
  ): Promise<{ erased: ErasedIdentityLink[]; retained: RetainedIdentityLink[] }> {
    const erased: ErasedIdentityLink[] = [];
    const retained: RetainedIdentityLink[] = [];
    for (const key of [...candidates.keys()].sort()) {
      const { channel, externalId } = candidates.get(key)!;
      // Re-read under the channel lock: the link may have been erased by now.
      const identityLink = await this.repo.findLink(channel, externalId, ctx.scope);
      if (!identityLink) continue;
      const reason = await this.retentionReason(identityLink, ctx.scope);
      if (reason !== null) {
        if (await this.repo.requestIdentityLinkErasure(identityLink.identity_link_id, ctx.nowIso, ctx.scope)) {
          ctx.uow.audit({
            actor_type: "service",
            actor_id: ctx.actor.principal_id,
            action: "identity_link.erasure_requested",
            entity_type: "identity",
            entity_id: identityLink.identity_id,
            correlation_id: ctx.correlationId,
            metadata: {
              system: ctx.system,
              channel_type: channel,
              identity_link_id: identityLink.identity_link_id,
              retained_because: reason,
              via: ctx.via,
            },
          });
        }
        retained.push({ identity_link_id: identityLink.identity_link_id, channel_type: channel, reason });
        continue;
      }
      await this.repo.eraseIdentityLink(identityLink, ctx.scope);
      ctx.uow.audit({
        actor_type: "service",
        actor_id: ctx.actor.principal_id,
        action: "identity_link.erased",
        entity_type: "identity",
        entity_id: identityLink.identity_id,
        correlation_id: ctx.correlationId,
        metadata: { system: ctx.system, channel_type: channel, identity_link_id: identityLink.identity_link_id, via: ctx.via },
      });
      erased.push({ identity_link_id: identityLink.identity_link_id, channel_type: channel });
    }
    return { erased, retained };
  }

  /**
   * Erases the contact basis CORE keeps for one of the caller's accounts
   * (ADR 0035, migration 0034). Called by a product when it erases the person
   * behind that account.
   *
   * In one transaction, under the account's lock (the same key `attemptLink`
   * takes, so a link cannot be made for the account while it is erased) and
   * then the lock of every channel the account's rows rest on (sorted after
   * the account key, as in `attemptLink`, so the two cannot deadlock):
   *
   *   1. an active link is ended, audited as `account.unlinked` like an unlink;
   *   2. every link row of the account whose basis is still raw has it replaced
   *      by `erased:<account_link_id>`;
   *   3. every review case the account opened has its raw channel identifier
   *      replaced by `erased:<review_case_id>`;
   *   4. for each raw basis, the channel link (`identity_link`) is erased the
   *      same way — so the contact no longer resolves to the identity — only
   *      when nothing else still uses that identity: no ACTIVE link of any
   *      product rests on the basis, the identity has no active link in any
   *      product, and MOVE has not linked it (`legacy_id`). MOVE and MARKET
   *      both resolve people by Telegram id; erasing a channel another product
   *      still resolves through would split that product's person into two
   *      identities. Its raw value is then that product's to erase.
   *
   *   5. a channel link that cannot be erased yet is marked
   *      `erasure_requested_at` and reported in `retained_identity_links` with
   *      its reason. Every later erasure of the account re-checks the marked
   *      links of the identities its rows point at, and erases each one once
   *      nothing holds it (review on #153): retention is "not yet", never
   *      "forever".
   *
   * Each erased row is audited with its id and channel type, never the value.
   * Idempotent: a repeat that changes nothing writes nothing and audits
   * nothing; it reports the links still retained. Rows are never deleted.
   *
   * A review case that keeps moving under the re-read loop answers a
   * retryable `503 unavailable`; the transaction rolls back, so nothing is
   * half-erased.
   */
  async eraseAccountBasis(
    actor: AuthenticatedPrincipal,
    accountId: string,
    reason: string,
    correlationId: string,
  ): Promise<EraseAccountBasisResult> {
    const system = await this.systemOf(actor);
    const account = this.accountId(accountId);
    const trimmedReason = reason.trim();
    if (trimmedReason === "" || trimmedReason.length > 500) {
      throw invalid("an erasure needs a stated reason of at most 500 characters");
    }
    const nowIso = this.clock.now().toISOString();
    return withTransaction(this.tx, async (uow, scope) => {
      await this.repo.lockAccountLinkKeys(scope, [`account:${system}:${account}`]);
      const links = await this.repo.listAccountLinksForAccount(system, account, scope);
      const cases = await this.repo.listReviewCasesForAccount(system, account, scope);
      const rawLinks = links.filter((l) => l.basis_external_id !== erasedMarker(l.account_link_id));
      const rawCases = cases.filter((c) => c.channel_external_id !== erasedMarker(c.review_case_id));
      const bases = new Map<string, { channel: AccountLinkBasis; externalId: string }>();
      for (const l of rawLinks) bases.set(`${l.basis_channel_type}:${l.basis_external_id}`, { channel: l.basis_channel_type, externalId: l.basis_external_id });
      for (const c of rawCases) bases.set(`${c.channel_type}:${c.channel_external_id}`, { channel: c.channel_type, externalId: c.channel_external_id });
      // Channel keys sort after the account key ("account:" < "channel:"), the
      // order attemptLink takes them in.
      // Channel links an earlier erasure of this account could not erase yet.
      // The account's rows no longer carry their raw value, so they are found
      // through the identities the rows point at.
      const identityIds = new Set<string>();
      for (const l of links) identityIds.add(l.identity_id);
      for (const c of cases) {
        if (c.existing_identity_id) identityIds.add(c.existing_identity_id);
        if (c.claimed_identity_id) identityIds.add(c.claimed_identity_id);
      }
      const awaiting = await this.repo.listIdentityLinksAwaitingErasure([...identityIds].sort(), scope);
      const channelKeys = new Set([...bases.keys()]);
      for (const l of awaiting) channelKeys.add(`${l.channel_type}:${l.external_id}`);
      await this.repo.lockAccountLinkKeys(scope, [...channelKeys].sort().map((key) => `channel:${key}`));

      let linkEnded = false;
      for (const link of rawLinks) {
        let current = link;
        if (current.status === "active") {
          current = { ...current, status: "unlinked", unlinked_at: nowIso };
          await this.repo.updateAccountLink(current, scope);
          linkEnded = true;
          uow.audit({
            actor_type: "service",
            actor_id: actor.principal_id,
            action: "account.unlinked",
            entity_type: "account_link",
            entity_id: link.account_link_id,
            correlation_id: correlationId,
            metadata: { system, identity_id: link.identity_id, reason: trimmedReason, via: "erasure" },
          });
        }
        await this.repo.updateAccountLink({ ...current, basis_external_id: erasedMarker(link.account_link_id) }, scope);
        uow.audit({
          actor_type: "service",
          actor_id: actor.principal_id,
          action: "account_link.basis_erased",
          entity_type: "account_link",
          entity_id: link.account_link_id,
          correlation_id: correlationId,
          metadata: { system, basis_channel_type: link.basis_channel_type, reason: trimmedReason },
        });
      }
      for (const reviewCase of rawCases) {
        // A reviewer may move the case between the read and this write (review
        // actions do not take the account lock). Erasure does not depend on
        // the case's handling, so it re-reads and writes again on the case as
        // it now is; the erasure branch of the trigger keeps every other field.
        let current: AccountLinkReviewCase | undefined = reviewCase;
        for (let attempt = 1; current; attempt += 1) {
          const moved = await this.repo.updateReviewCase(
            { ...current, channel_external_id: erasedMarker(current.review_case_id) },
            current.status,
            scope,
          );
          if (moved) break;
          if (attempt >= LINK_MAX_ATTEMPTS) {
            throw unavailable("a review case of this account kept moving while it was being erased; retry", {});
          }
          current = await this.repo.getReviewCase(current.review_case_id, scope);
        }
        uow.audit({
          actor_type: "service",
          actor_id: actor.principal_id,
          action: "account_link_review_case.channel_erased",
          entity_type: "account_link_review_case",
          entity_id: reviewCase.review_case_id,
          correlation_id: correlationId,
          metadata: { system, channel_type: reviewCase.channel_type, reason: trimmedReason },
        });
      }
      const candidates = new Map<string, { channel: ChannelType; externalId: string }>();
      for (const { channel, externalId } of bases.values()) candidates.set(`${channel}:${externalId}`, { channel, externalId });
      for (const l of awaiting) candidates.set(`${l.channel_type}:${l.external_id}`, { channel: l.channel_type, externalId: l.external_id });
      const { erased: erasedIdentityLinks, retained: retainedIdentityLinks } = await this.settleChannelLinks(
        candidates,
        { uow, scope, actor, system, nowIso, correlationId, via: "erasure" },
      );
      return {
        account_id: account,
        system,
        link_ended: linkEnded,
        erased_account_links: rawLinks.length,
        erased_review_cases: rawCases.length,
        erasure_complete: retainedIdentityLinks.length === 0,
        erased_identity_links: erasedIdentityLinks,
        retained_identity_links: retainedIdentityLinks,
      };
    });
  }

  /**
   * MOVE's own erase path (directive §12, ADR 0035 §MOVE): MOVE erased the
   * person it knows by `legacy_id`, so CORE's dependency on that key ends.
   *
   * Called with MOVE's service credential only. In one transaction, under the
   * `legacy:` lock and the `channel:` locks of the identity's raw channel links,
   * all taken in one sorted call (`channel:` before `legacy:`, the order every
   * account-link path shares):
   *
   *   1. the identity's `legacy_id` is replaced by `erased:<identity_id>`, so
   *      nothing resolves the identity by MOVE's key any more and the key does
   *      not survive in CORE; the identity row, its id and its history stay;
   *   2. every raw channel link of the identity is settled like an account
   *      erasure: erased when no active account link of any product rests on it
   *      or on the identity, otherwise marked and reported as retained, and
   *      re-checked when that product unlinks or erases.
   *
   * Works whether or not a MOVE account link ever existed, and after one was
   * unlinked. Idempotent: an unknown or already released key answers `200`
   * with `legacy_released: false` and nothing written, and does not reveal
   * whether CORE ever knew the key.
   */
  async eraseLegacyIdentity(
    actor: AuthenticatedPrincipal,
    legacyId: string,
    reason: string,
    correlationId: string,
  ): Promise<EraseLegacyIdentityResult> {
    const system = await this.systemOf(actor);
    if (system !== "wasla-move") {
      throw forbidden("only MOVE's own service credential may release a MOVE legacy key");
    }
    const key = this.accountId(legacyId);
    if (key.startsWith(ERASED_PREFIX)) throw invalid("legacy_id must not start with erased:");
    const trimmedReason = reason.trim();
    if (trimmedReason === "" || trimmedReason.length > 500) {
      throw invalid("an erasure needs a stated reason of at most 500 characters");
    }
    const nowIso = this.clock.now().toISOString();
    const legacyKey = `legacy:${system}:${key}`;
    type Channels = Map<string, { channel: ChannelType; externalId: string }>;
    const rawChannels = async (identityId: string, scope?: TransactionScope): Promise<Channels> => {
      const out: Channels = new Map();
      for (const l of await this.repo.listLinksForIdentity(identityId, scope)) {
        if (l.external_id.startsWith(ERASED_PREFIX)) continue;
        out.set(`${l.channel_type}:${l.external_id}`, { channel: l.channel_type, externalId: l.external_id });
      }
      return out;
    };
    for (let attempt = 1; ; attempt += 1) {
      // Lock order (review on #153): every account-link path takes its keys in
      // ONE `lockAccountLinkKeys` call, which sorts them, so the order all paths
      // share is `account:` < `channel:` < `legacy:`. `registerIdentity` (#152)
      // takes `[channel:C, legacy:L]` that way. Taking `legacy:` first and the
      // channels in a second call would cross it (40P01, answered 500). So the
      // identity's channels are read first without a lock, every key is locked
      // in one sorted call, and the set is read again under the lock. A channel
      // that appeared in between is not covered by the locks held: the attempt
      // rolls back and starts over; it never takes a lock on top.
      const preIdentity = await this.repo.findIdentityByLegacyId(system, key);
      const preChannels: Channels = preIdentity ? await rawChannels(preIdentity.identity_id) : new Map();
      const outcome = await withTransaction(
        this.tx,
        async (uow, scope): Promise<{ done: EraseLegacyIdentityResult } | { moved: true }> => {
          const channelKeys = [...preChannels.keys()].map((k) => `channel:${k}`);
          await this.repo.lockAccountLinkKeys(scope, [legacyKey, ...channelKeys]);
          const identity = await this.repo.findIdentityByLegacyId(system, key, scope);
          if (!identity) {
            if (preIdentity) return { moved: true };
            return {
              done: { legacy_released: false, erasure_complete: true, erased_identity_links: [], retained_identity_links: [] },
            };
          }
          const candidates = await rawChannels(identity.identity_id, scope);
          const covered =
            identity.identity_id === preIdentity?.identity_id && [...candidates.keys()].every((k) => preChannels.has(k));
          if (!covered) return { moved: true };
          await this.repo.updateIdentity(
            { ...identity, legacy_id: `${ERASED_PREFIX}${identity.identity_id}`, updated_at: nowIso },
            scope,
          );
          uow.audit({
            actor_type: "service",
            actor_id: actor.principal_id,
            action: "identity.legacy_released",
            entity_type: "identity",
            entity_id: identity.identity_id,
            correlation_id: correlationId,
            // The key itself is MOVE's identifier for a person: never recorded here.
            metadata: { system, reason: trimmedReason },
          });
          const { erased, retained } = await this.settleChannelLinks(candidates, {
            uow,
            scope,
            actor,
            system,
            nowIso,
            correlationId,
            via: "legacy_erasure",
          });
          return {
            done: {
              legacy_released: true,
              erasure_complete: retained.length === 0,
              erased_identity_links: erased,
              retained_identity_links: retained,
            },
          };
        },
      );
      if ("done" in outcome) return outcome.done;
      if (attempt >= LINK_MAX_ATTEMPTS) {
        throw unavailable("the identity's channel links kept changing while its legacy key was being released; retry", {});
      }
    }
  }
}

/** What an erasure did, in counts only: the answer never carries a contact. */
export interface EraseAccountBasisResult {
  account_id: string;
  system: AccountSystem;
  link_ended: boolean;
  erased_account_links: number;
  erased_review_cases: number;
  /** False while any channel link this account rested on is still retained. */
  erasure_complete: boolean;
  /** Channel links erased by this call (id and type, never the value). */
  erased_identity_links: ErasedIdentityLink[];
  /** Channel links that keep their raw value for now, each with why (never the value). */
  retained_identity_links: RetainedIdentityLink[];
}

/** What MOVE's legacy erasure did (directive §12): ids and reasons only, never a value or the key. */
export interface EraseLegacyIdentityResult {
  /** True when this call released MOVE's key; false for an unknown or already released key. */
  legacy_released: boolean;
  /** False while any channel link of the identity is still retained. */
  erasure_complete: boolean;
  erased_identity_links: ErasedIdentityLink[];
  retained_identity_links: RetainedIdentityLink[];
}

/** MOVE still resolves this identity by its key: set, and not released (`erased:`). */
export function legacyHeld(identity: Identity): boolean {
  return identity.legacy_id !== null && !identity.legacy_id.startsWith(ERASED_PREFIX);
}

/** `active_link:<system>` names the product still holding the channel; `legacy_id` is MOVE's legacy key. */
export type RetentionReason = `active_link:${AccountSystem}` | "legacy_id";

export interface ErasedIdentityLink {
  identity_link_id: string;
  channel_type: ChannelType;
}

export interface RetainedIdentityLink extends ErasedIdentityLink {
  reason: RetentionReason;
}

/** The value that replaces a raw contact; reveals nothing and is unique per row. */
export const erasedMarker = (rowId: string): string => `${ERASED_PREFIX}${rowId}`;

/** The answer a product sees: its own link, without the other products'. */
export function accountLinkView(link: AccountLink) {
  return {
    account_link_id: link.account_link_id,
    identity_id: link.identity_id,
    system: link.system,
    account_id: link.account_id,
    basis_channel_type: link.basis_channel_type,
    basis_verified_at: link.basis_verified_at,
    status: link.status,
    linked_at: link.linked_at,
    unlinked_at: link.unlinked_at,
  };
}
