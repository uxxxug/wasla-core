import type { TransactionScope } from "../../platform/persistence/transaction.js";
import type { AccountLink, AccountSystem, ChannelType, Identity, IdentityLink, Membership, Principal, Session } from "./domain.js";
import type { AccountLinkReviewCase, ReviewStatus } from "./account-link-review.js";
import type { IdentityPublicHandle } from "./public-handle.js";

export interface IdentityRepository {
  insertIdentity(identity: Identity, scope: TransactionScope): Promise<void>;
  getIdentity(identityId: string, scope?: TransactionScope): Promise<Identity | undefined>;
  updateIdentity(identity: Identity, scope: TransactionScope): Promise<void>;
  listIdentities(): Promise<Identity[]>;

  insertLink(link: IdentityLink, scope: TransactionScope): Promise<void>;
  findLink(channelType: ChannelType, externalId: string, scope?: TransactionScope): Promise<IdentityLink | undefined>;
  listLinksForIdentity(identityId: string, scope?: TransactionScope): Promise<IdentityLink[]>;
  /** The identity MOVE knows by this key (`identity_legacy_idx`), or none (ADR 0035 §MOVE). */
  findIdentityByLegacyId(sourceSystem: string, legacyId: string, scope?: TransactionScope): Promise<Identity | undefined>;

  // Account links (migration 0026, ADR 0027). Only active rows are unique.
  /**
   * Serialises every account-link decision that names one of these keys, for
   * the rest of the surrounding transaction. Keys are taken one at a time in
   * sorted order, so two decisions naming the same two keys cannot deadlock.
   * Postgres: `pg_advisory_xact_lock`, released by COMMIT or ROLLBACK. Memory:
   * a per-key queue released when the journal settles. Refused outside a
   * transaction, where there is no point at which to release it.
   */
  lockAccountLinkKeys(scope: TransactionScope, keys: readonly string[]): Promise<void>;
  insertAccountLink(link: AccountLink, scope: TransactionScope): Promise<void>;
  updateAccountLink(link: AccountLink, scope: TransactionScope): Promise<void>;
  findActiveAccountLink(
    system: AccountSystem,
    accountId: string,
    scope?: TransactionScope,
  ): Promise<AccountLink | undefined>;
  findActiveAccountLinkForIdentity(
    identityId: string,
    system: AccountSystem,
    scope?: TransactionScope,
  ): Promise<AccountLink | undefined>;
  listAccountLinksForIdentity(identityId: string): Promise<AccountLink[]>;

  // Erasure of a product account's contact basis (migration 0034, ADR 0035).
  /** Every link, active or not, a product ever held for one of its accounts. */
  listAccountLinksForAccount(system: AccountSystem, accountId: string, scope: TransactionScope): Promise<AccountLink[]>;
  /** Every review case a product's account ever opened, in any status. */
  listReviewCasesForAccount(
    system: AccountSystem,
    accountId: string,
    scope: TransactionScope,
  ): Promise<AccountLinkReviewCase[]>;
  /**
   * Replaces a channel link's raw `external_id` with `erased:<identity_link_id>`.
   * The row stays (it is the identity's history); the channel no longer
   * resolves to it, so the same contact presented later is a new person.
   */
  eraseIdentityLink(link: IdentityLink, scope: TransactionScope): Promise<void>;
  /** The systems of the ACTIVE links, of any product, resting on this exact basis (sorted, distinct). */
  activeAccountLinkSystemsOnBasis(channelType: ChannelType, externalId: string, scope: TransactionScope): Promise<AccountSystem[]>;
  /**
   * Records that a product erased an account resting on this channel link
   * while something else still held it (review on #153). Sets
   * `identity_link.erasure_requested_at` once and keeps the first instant;
   * answers whether this call set it. A raw link only.
   */
  requestIdentityLinkErasure(identityLinkId: string, at: string, scope: TransactionScope): Promise<boolean>;
  /** The still-raw channel links of these identities that some erasure asked for. */
  listIdentityLinksAwaitingErasure(identityIds: readonly string[], scope: TransactionScope): Promise<IdentityLink[]>;

  // Account-link review cases (migration 0027, ADR 0031). A case records a
  // conflict and its handling; it never writes an account_link.
  insertReviewCase(reviewCase: AccountLinkReviewCase, scope: TransactionScope): Promise<void>;
  /** `scope` reads inside a transaction (the erasure's re-read, review on #153). */
  getReviewCase(reviewCaseId: string, scope?: TransactionScope): Promise<AccountLinkReviewCase | undefined>;
  findActiveReviewCase(system: AccountSystem, accountId: string): Promise<AccountLinkReviewCase | undefined>;
  listReviewCases(status: ReviewStatus | undefined, limit: number): Promise<AccountLinkReviewCase[]>;
  /**
   * Conditional update: applies only when the stored status still equals
   * `expectedStatus`, and reports whether it did. A false return means a
   * concurrent action moved the case first; the caller reloads and decides.
   */
  updateReviewCase(
    reviewCase: AccountLinkReviewCase,
    expectedStatus: ReviewStatus,
    scope: TransactionScope,
  ): Promise<boolean>;

  insertPrincipal(principal: Principal, scope: TransactionScope): Promise<void>;
  getPrincipal(principalId: string): Promise<Principal | undefined>;
  findPrincipalByIdentity(identityId: string): Promise<Principal | undefined>;

  insertSession(session: Session, scope: TransactionScope): Promise<void>;
  getSessionByTokenHash(tokenHash: string): Promise<Session | undefined>;
  getSession(sessionId: string): Promise<Session | undefined>;
  updateSession(session: Session, scope: TransactionScope): Promise<void>;

  insertMembership(membership: Membership, scope: TransactionScope): Promise<void>;
  /**
   * Every membership the principal has, active or not (B-42: the caller
   * decides what is active at its own `now`). Always read from the store,
   * never from a cache: this is the authoritative membership source.
   */
  listMemberships(principalId: string): Promise<Membership[]>;
  findMembership(principalId: string, organizationId: string): Promise<Membership | undefined>;
  getMembership(membershipId: string): Promise<Membership | undefined>;
  /**
   * Conditional update (migration 0036): applies only when the stored
   * `version` still equals `expectedVersion`, and reports whether it did. A
   * false return means a concurrent change won; the caller refuses (409).
   */
  updateMembership(membership: Membership, expectedVersion: number, scope: TransactionScope): Promise<boolean>;

  // The public handle (Wasla ID, migration 0022, ADR 0021). No route reads or
  // writes these in Phase 0; they exist so the shape is proved on both backends.
  insertPublicHandle(handle: IdentityPublicHandle, scope: TransactionScope): Promise<void>;
  getPublicHandle(identityId: string): Promise<IdentityPublicHandle | undefined>;
  findPublicHandleByCode(waslaCode: string): Promise<IdentityPublicHandle | undefined>;
}
