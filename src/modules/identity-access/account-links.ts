import type { TransactionBoundary, TransactionScope } from "../../platform/persistence/transaction.js";
import type { Clock } from "../../platform/clock.js";
import { conflict, forbidden, invalid, notFound } from "../../platform/errors.js";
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
  type Identity,
  type IdentityLink,
  type Principal,
} from "./domain.js";
import type { IdentityRepository } from "./ports.js";
import { AccountLinkReviewService, type AccountLinkReviewCase, type OpenReviewCaseResult } from "./account-link-review.js";
import { violates, type AuthenticatedPrincipal } from "./service.js";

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
  ) {}

  private get tx() {
    return { boundary: this.boundary, outbox: this.outbox, audit: this.audit };
  }

  /** The product a credential speaks for, or a refusal. */
  systemOf(actor: AuthenticatedPrincipal): AccountSystem {
    // Gated on the `service` role and the credential's own name rather than on
    // a new permission: a new value in the published Permission enum would be a
    // breaking change for every consumer that validates `permissions` strictly,
    // and the role plus the name is the exact statement "this is that product".
    if (!actor.roles.includes("service")) {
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
    const system = this.systemOf(actor);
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
    const system = this.systemOf(actor);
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
    const system = this.systemOf(actor);
    const trimmedReason = reason.trim();
    if (trimmedReason === "" || trimmedReason.length > 500) {
      throw invalid("an unlink needs a stated reason of at most 500 characters");
    }
    const link = await this.repo.findActiveAccountLink(system, this.accountId(accountId));
    if (!link) throw notFound("no active link for this account");
    const unlinked: AccountLink = { ...link, status: "unlinked", unlinked_at: this.clock.now().toISOString() };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.updateAccountLink(unlinked, scope));
      uow.audit({
        actor_type: "service",
        actor_id: actor.principal_id,
        action: "account.unlinked",
        entity_type: "account_link",
        entity_id: link.account_link_id,
        correlation_id: correlationId,
        metadata: { system, identity_id: link.identity_id, reason: trimmedReason },
      });
    });
    return unlinked;
  }

  /** True when another product still resolves people through this identity (ADR 0035 §4). */
  private async identityStillUsed(identityId: string, scope: TransactionScope): Promise<boolean> {
    const identity = await this.repo.getIdentity(identityId, scope);
    if (!identity || identity.legacy_id !== null) return true;
    for (const other of ACCOUNT_SYSTEMS) {
      if (await this.repo.findActiveAccountLinkForIdentity(identityId, other, scope)) return true;
    }
    return false;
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
   * Each erased row is audited with its id and channel type, never the value.
   * Idempotent: a repeat, or an account CORE never saw, finds nothing raw and
   * answers with zero counts and no audit entry. Rows are never deleted.
   */
  async eraseAccountBasis(
    actor: AuthenticatedPrincipal,
    accountId: string,
    reason: string,
    correlationId: string,
  ): Promise<EraseAccountBasisResult> {
    const system = this.systemOf(actor);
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
      await this.repo.lockAccountLinkKeys(scope, [...bases.keys()].map((key) => `channel:${key}`));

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
          if (attempt >= LINK_MAX_ATTEMPTS) throw new Error("review case kept moving while it was being erased");
          current = await this.repo.getReviewCase(current.review_case_id);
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
      for (const { channel, externalId } of bases.values()) {
        if ((await this.repo.countActiveAccountLinksOnBasis(channel, externalId, scope)) > 0) continue;
        const identityLink = await this.repo.findLink(channel, externalId, scope);
        if (!identityLink) continue;
        if (await this.identityStillUsed(identityLink.identity_id, scope)) continue;
        await this.repo.eraseIdentityLink(identityLink, scope);
        uow.audit({
          actor_type: "service",
          actor_id: actor.principal_id,
          action: "identity_link.erased",
          entity_type: "identity",
          entity_id: identityLink.identity_id,
          correlation_id: correlationId,
          metadata: { system, channel_type: channel, identity_link_id: identityLink.identity_link_id },
        });
      }
      return {
        account_id: account,
        system,
        link_ended: linkEnded,
        erased_account_links: rawLinks.length,
        erased_review_cases: rawCases.length,
      };
    });
  }
}

/** What an erasure did, in counts only: the answer never carries a contact. */
export interface EraseAccountBasisResult {
  account_id: string;
  system: AccountSystem;
  link_ended: boolean;
  erased_account_links: number;
  erased_review_cases: number;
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
