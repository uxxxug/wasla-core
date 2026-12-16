import type { TransactionScope } from "../../platform/persistence/transaction.js";
import type { AccountLink, AccountSystem, ChannelType, Identity, IdentityLink, Membership, Principal, Session } from "./domain.js";
import type { AccountLinkReviewCase, ReviewStatus } from "./account-link-review.js";
import type { IdentityPublicHandle } from "./public-handle.js";

export interface IdentityRepository {
  insertIdentity(identity: Identity, scope: TransactionScope): Promise<void>;
  getIdentity(identityId: string, scope?: TransactionScope): Promise<Identity | undefined>;
  /** The identity that owns `(source_system, legacy_id)` — `identity_legacy_idx` allows at most one. */
  findIdentityByLegacy(sourceSystem: string, legacyId: string, scope?: TransactionScope): Promise<Identity | undefined>;
  updateIdentity(identity: Identity, scope: TransactionScope): Promise<void>;
  listIdentities(): Promise<Identity[]>;

  insertLink(link: IdentityLink, scope: TransactionScope): Promise<void>;
  findLink(channelType: ChannelType, externalId: string, scope?: TransactionScope): Promise<IdentityLink | undefined>;
  listLinksForIdentity(identityId: string): Promise<IdentityLink[]>;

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

  // Account-link review cases (migration 0027, ADR 0031). A case records a
  // conflict and its handling; it never writes an account_link.
  insertReviewCase(reviewCase: AccountLinkReviewCase, scope: TransactionScope): Promise<void>;
  getReviewCase(reviewCaseId: string): Promise<AccountLinkReviewCase | undefined>;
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
  listMemberships(principalId: string): Promise<Membership[]>;
  findMembership(principalId: string, organizationId: string): Promise<Membership | undefined>;

  // The public handle (Wasla ID, migration 0022, ADR 0021). No route reads or
  // writes these in Phase 0; they exist so the shape is proved on both backends.
  insertPublicHandle(handle: IdentityPublicHandle, scope: TransactionScope): Promise<void>;
  getPublicHandle(identityId: string): Promise<IdentityPublicHandle | undefined>;
  findPublicHandleByCode(waslaCode: string): Promise<IdentityPublicHandle | undefined>;
}
