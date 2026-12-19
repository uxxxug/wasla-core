import { createHash } from "node:crypto";
import type { ReferenceKeys } from "../../platform/persistence/reference-keys.js";
import {
  journalMapWrite,
  journalOf,
  type TransactionScope,
} from "../../platform/persistence/transaction.js";
import {
  RETIRED_IDENTITY_COLUMNS,
  type AccountLink,
  type AccountSystem,
  type ChannelType,
  type Identity,
  type IdentityLink,
  type Membership,
  type Principal,
  type Session,
} from "./domain.js";

/** An `Identity` as callers see it: the stored row less the retired legacy columns. */
function withoutRetired(row: Identity): Identity {
  const { source_system: _s, legacy_id: _l, ...identity } = row as Identity & { source_system?: unknown; legacy_id?: unknown };
  return identity;
}
import type { AccountLinkReviewCase, ReviewStatus } from "./account-link-review.js";
import type { IdentityRepository } from "./ports.js";
import type { IdentityPublicHandle } from "./public-handle.js";
import { putRow, type Row } from "../../platform/persistence/row-rules.js";
import { assertTransition } from "../../platform/persistence/transition-rules.js";
import { orderedBy } from "../../platform/persistence/list-order.js";

/**
 * Reference implementation of the identity repository.
 * The Postgres adapter (db/migrations/0001_core_foundation.sql) implements the
 * same port; tests run against this one so they need no database.
 */
export class InMemoryIdentityRepository implements IdentityRepository {
  private identities = new Map<string, Identity>();
  private links = new Map<string, IdentityLink>();
  private principals = new Map<string, Principal>();
  private sessions = new Map<string, Session>();
  private memberships = new Map<string, Membership>();
  private publicHandles = new Map<string, IdentityPublicHandle>();
  private accountLinks = new Map<string, AccountLink>();
  private reviewCases = new Map<string, AccountLinkReviewCase>();

  /**
   * `identity` and `principal` are parents of five keys between them, and the
   * `session` registration is what made `session_principal_id_fkey` checkable
   * at all: sessions used to be written with a bare `map.set`.
   */
  constructor(keys?: ReferenceKeys) {
    keys?.attach("identity", this.identities);
    keys?.attach("identity_link", this.links);
    keys?.attach("principal", this.principals);
    keys?.attach("session", this.sessions);
    keys?.attach("membership", this.memberships);
    keys?.attach("identity_public_handle", this.publicHandles);
    keys?.attach("account_link", this.accountLinks);
    keys?.attach("account_link_review_case", this.reviewCases);
  }

  /**
   * The wording Postgres uses, so a caller cannot tell the two backends apart.
   *
   * Every refusal below quotes the schema rule that would have refused it, which
   * is what makes a reference-store green mean the same thing as a database
   * green (B-12). A message that only says "already exists" leaves the reader
   * guessing which rule fired and lets the rule be renamed without a test
   * noticing.
   */
  private duplicate(constraint: string): Error {
    return new Error(`duplicate key value violates unique constraint "${constraint}"`);
  }

  /**
   * The row carries the retired legacy columns, as the table does (migration
   * 0037): a new identity writes `RETIRED_IDENTITY_COLUMNS`, an update leaves
   * what the row holds — PostgreSQL's update does not name them either. They
   * are never returned: an `Identity` has no legacy fields.
   */
  async insertIdentity(identity: Identity, _scope?: TransactionScope): Promise<void> {
    journalMapWrite(_scope, this.identities, identity.identity_id);
    putRow("identity", this.identities, identity.identity_id, { ...identity, ...RETIRED_IDENTITY_COLUMNS } as Identity);
  }
  async getIdentity(identityId: string): Promise<Identity | undefined> {
    const row = this.identities.get(identityId);
    return row ? withoutRetired(row) : undefined;
  }
  async updateIdentity(identity: Identity, _scope?: TransactionScope): Promise<void> {
    const stored = this.identities.get(identity.identity_id) as (Identity & Record<string, unknown>) | undefined;
    const retired = stored
      ? { source_system: stored["source_system"], legacy_id: stored["legacy_id"] }
      : RETIRED_IDENTITY_COLUMNS;
    journalMapWrite(_scope, this.identities, identity.identity_id);
    putRow("identity", this.identities, identity.identity_id, { ...identity, ...retired } as Identity);
  }
  async listIdentities(): Promise<Identity[]> {
    return orderedBy(this.identities.values(), (i) => i.created_at, (i) => i.identity_id).map(withoutRetired);
  }

  async insertLink(link: IdentityLink, _scope?: TransactionScope): Promise<void> {
    if (this.channelLink(link.channel_type, link.external_id)) {
      throw this.duplicate("identity_link_channel_type_external_id_key");
    }
    if (this.links.has(link.identity_link_id)) throw this.duplicate("identity_link_pkey");
    journalMapWrite(_scope, this.links, link.identity_link_id);
    putRow("identity_link", this.links, link.identity_link_id, link);
  }
  async findLink(channelType: ChannelType, externalId: string): Promise<IdentityLink | undefined> {
    return this.channelLink(channelType, externalId);
  }
  /**
   * Keyed by `identity_link_id`, as the table's primary key is, and searched
   * by channel: erasure (ADR 0035) rewrites `external_id` in place, so a key
   * built from the value would have to be removed and would hold the raw
   * contact until it was.
   */
  private channelLink(channelType: ChannelType, externalId: string): IdentityLink | undefined {
    for (const l of this.links.values()) {
      if (l.channel_type === channelType && l.external_id === externalId) return l;
    }
    return undefined;
  }
  async listLinksForIdentity(identityId: string, _scope?: TransactionScope): Promise<IdentityLink[]> {
    return orderedBy(
      [...this.links.values()].filter((l) => l.identity_id === identityId),
      (l) => l.created_at,
      (l) => l.identity_link_id,
    );
  }

  /**
   * The two partial unique indexes of migration 0026, checked over active rows
   * only, in the order Postgres reports them (index creation order).
   */
  private assertAccountLinkFree(link: AccountLink): void {
    if (link.status !== "active") return;
    for (const existing of this.accountLinks.values()) {
      if (existing.account_link_id === link.account_link_id || existing.status !== "active") continue;
      if (existing.system === link.system && existing.account_id === link.account_id) {
        throw this.duplicate("account_link_account_active_key");
      }
      if (existing.identity_id === link.identity_id && existing.system === link.system) {
        throw this.duplicate("account_link_identity_active_key");
      }
    }
  }
  async insertAccountLink(link: AccountLink, _scope?: TransactionScope): Promise<void> {
    if (this.accountLinks.has(link.account_link_id)) throw this.duplicate("account_link_pkey");
    this.assertAccountLinkFree(link);
    journalMapWrite(_scope, this.accountLinks, link.account_link_id);
    putRow("account_link", this.accountLinks, link.account_link_id, link);
  }
  async updateAccountLink(link: AccountLink, _scope?: TransactionScope): Promise<void> {
    const previous = this.accountLinks.get(link.account_link_id);
    if (!previous) return;
    // Postgres runs the BEFORE UPDATE trigger before the row reaches the
    // partial unique indexes, so a rewrite is refused as a rewrite, not as a
    // duplicate. The trigger is judged first here for the same answer.
    assertTransition("account_link", previous as unknown as Row, link as unknown as Row, undefined);
    this.assertAccountLinkFree(link);
    journalMapWrite(_scope, this.accountLinks, link.account_link_id);
    putRow("account_link", this.accountLinks, link.account_link_id, link);
  }
  private readonly accountLinkLocks = new Map<string, Promise<void>>();

  /**
   * Same contract as the Postgres advisory lock: per key, sorted, released at
   * settle. A released key's settled tail is kept rather than removed: removing
   * it would be a `Map.delete` in a reference store, which the delete-path gate
   * reserves for row removal, and one settled promise per (account, channel)
   * key is the same growth as the account_link rows this store already keeps.
   */
  async lockAccountLinkKeys(scope: TransactionScope, keys: readonly string[]): Promise<void> {
    const journal = journalOf(scope);
    if (!journal) throw new Error("an account-link lock must be taken inside a transaction");
    for (const name of [...new Set(keys)].sort()) {
      // Held by digest, as Postgres holds `hashtextextended(key)`: a channel
      // key carries a raw contact, and the registry keeps settled keys, so a
      // plain key would outlive the contact's erasure (ADR 0035).
      const key = createHash("sha256").update(name).digest("hex");
      const tail = this.accountLinkLocks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = tail.then(() => held);
      this.accountLinkLocks.set(key, next);
      journal.onSettle(release);
      await tail;
    }
  }

  async findActiveAccountLink(system: AccountSystem, accountId: string, _scope?: TransactionScope): Promise<AccountLink | undefined> {
    return [...this.accountLinks.values()].find(
      (l) => l.status === "active" && l.system === system && l.account_id === accountId,
    );
  }
  async findActiveAccountLinkForIdentity(
    identityId: string,
    system: AccountSystem,
    _scope?: TransactionScope,
  ): Promise<AccountLink | undefined> {
    return [...this.accountLinks.values()].find(
      (l) => l.status === "active" && l.identity_id === identityId && l.system === system,
    );
  }
  async listAccountLinksForIdentity(identityId: string): Promise<AccountLink[]> {
    return orderedBy(
      [...this.accountLinks.values()].filter((l) => l.identity_id === identityId),
      (l) => l.linked_at,
      (l) => l.account_link_id,
    );
  }

  private assertReviewCaseFree(reviewCase: AccountLinkReviewCase): void {
    const active = ["open", "in_review", "awaiting_information", "reopened"];
    if (!active.includes(reviewCase.status)) return;
    for (const existing of this.reviewCases.values()) {
      if (existing.review_case_id === reviewCase.review_case_id) continue;
      if (!active.includes(existing.status)) continue;
      if (existing.system === reviewCase.system && existing.account_id === reviewCase.account_id) {
        throw this.duplicate("account_link_review_active_key");
      }
    }
  }

  async listAccountLinksForAccount(system: AccountSystem, accountId: string): Promise<AccountLink[]> {
    return orderedBy(
      [...this.accountLinks.values()].filter((l) => l.system === system && l.account_id === accountId),
      (l) => l.linked_at,
      (l) => l.account_link_id,
    );
  }
  async listReviewCasesForAccount(system: AccountSystem, accountId: string): Promise<AccountLinkReviewCase[]> {
    return orderedBy(
      [...this.reviewCases.values()].filter((c) => c.system === system && c.account_id === accountId),
      (c) => c.opened_at,
      (c) => c.review_case_id,
    );
  }
  async eraseIdentityLink(link: IdentityLink, scope?: TransactionScope): Promise<void> {
    const stored = this.links.get(link.identity_link_id);
    if (!stored || stored.external_id.startsWith("erased:")) return;
    journalMapWrite(scope, this.links, stored.identity_link_id);
    putRow("identity_link", this.links, stored.identity_link_id, {
      ...stored,
      external_id: `erased:${stored.identity_link_id}`,
    });
  }
  async activeAccountLinkSystemsOnBasis(channelType: ChannelType, externalId: string): Promise<AccountSystem[]> {
    const systems = new Set<AccountSystem>();
    for (const l of this.accountLinks.values()) {
      if (l.status === "active" && l.basis_channel_type === channelType && l.basis_external_id === externalId) systems.add(l.system);
    }
    return [...systems].sort();
  }
  async requestIdentityLinkErasure(identityLinkId: string, at: string, scope?: TransactionScope): Promise<boolean> {
    const stored = this.links.get(identityLinkId);
    if (!stored || stored.external_id.startsWith("erased:") || stored.erasure_requested_at !== null) return false;
    journalMapWrite(scope, this.links, identityLinkId);
    putRow("identity_link", this.links, identityLinkId, { ...stored, erasure_requested_at: at });
    return true;
  }
  async listIdentityLinksAwaitingErasure(identityIds: readonly string[]): Promise<IdentityLink[]> {
    const wanted = new Set(identityIds);
    return [...this.links.values()]
      .filter((l) => wanted.has(l.identity_id) && l.erasure_requested_at !== null && !l.external_id.startsWith("erased:"))
      .sort((a, b) => a.identity_link_id.localeCompare(b.identity_link_id));
  }
  async insertReviewCase(reviewCase: AccountLinkReviewCase, _scope?: TransactionScope): Promise<void> {
    if (this.reviewCases.has(reviewCase.review_case_id)) throw this.duplicate("account_link_review_case_pkey");
    this.assertReviewCaseFree(reviewCase);
    journalMapWrite(_scope, this.reviewCases, reviewCase.review_case_id);
    putRow("account_link_review_case", this.reviewCases, reviewCase.review_case_id, reviewCase);
  }

  async getReviewCase(reviewCaseId: string): Promise<AccountLinkReviewCase | undefined> {
    return this.reviewCases.get(reviewCaseId);
  }

  async findActiveReviewCase(
    system: AccountSystem,
    accountId: string,
  ): Promise<AccountLinkReviewCase | undefined> {
    const active = ["open", "in_review", "awaiting_information", "reopened"];
    return [...this.reviewCases.values()].find(
      (c) => active.includes(c.status) && c.system === system && c.account_id === accountId,
    );
  }

  async listReviewCases(status: ReviewStatus | undefined, limit: number): Promise<AccountLinkReviewCase[]> {
    const rows = [...this.reviewCases.values()].filter((c) => status === undefined || c.status === status);
    rows.sort((a, b) => (a.opened_at === b.opened_at ? a.review_case_id.localeCompare(b.review_case_id) : a.opened_at < b.opened_at ? 1 : -1));
    return rows.slice(0, limit);
  }

  async updateReviewCase(
    reviewCase: AccountLinkReviewCase,
    expectedStatus: ReviewStatus,
    _scope?: TransactionScope,
  ): Promise<boolean> {
    const previous = this.reviewCases.get(reviewCase.review_case_id);
    // The conditional update is the concurrency answer, not a convenience: a
    // false return tells the service another action moved the case first.
    if (!previous || previous.status !== expectedStatus) return false;
    journalMapWrite(_scope, this.reviewCases, reviewCase.review_case_id);
    putRow("account_link_review_case", this.reviewCases, reviewCase.review_case_id, reviewCase);
    return true;
  }

  async insertPrincipal(principal: Principal, _scope?: TransactionScope): Promise<void> {
    for (const existing of this.principals.values()) {
      if (existing.principal_id === principal.principal_id) continue;
      // Two principals for one identity would make an authorization answer
      // depend on which row a query happened to reach first.
      if (existing.identity_id === principal.identity_id) {
        throw this.duplicate("principal_identity_id_key");
      }
      if (principal.service_name !== null && existing.service_name === principal.service_name) {
        throw this.duplicate("principal_service_name_key");
      }
    }
    journalMapWrite(_scope, this.principals, principal.principal_id);
    putRow("principal", this.principals, principal.principal_id, principal);
  }
  async getPrincipal(principalId: string): Promise<Principal | undefined> {
    return this.principals.get(principalId);
  }
  async findPrincipalByIdentity(identityId: string): Promise<Principal | undefined> {
    return [...this.principals.values()].find((p) => p.identity_id === identityId);
  }

  async insertSession(session: Session, _scope?: TransactionScope): Promise<void> {
    for (const existing of this.sessions.values()) {
      // One bearer token resolving to two sessions is one credential with two
      // sets of rights, so the token hash is unique for every session ever
      // issued, revoked or not.
      if (existing.session_id !== session.session_id && existing.token_hash === session.token_hash) {
        throw this.duplicate("session_token_hash_key");
      }
    }
    journalMapWrite(_scope, this.sessions, session.session_id);
    // `session_principal_id_fkey`: a session is a set of rights, and one naming
    // a principal that does not exist is a bearer token resolving to rights
    // nobody was granted. Postgres has always refused it; until this cycle the
    // reference store wrote sessions with a bare `map.set`, so it did not.
    putRow("session", this.sessions, session.session_id, session);
  }
  async getSessionByTokenHash(tokenHash: string): Promise<Session | undefined> {
    return [...this.sessions.values()].find((s) => s.token_hash === tokenHash);
  }
  async getSession(sessionId: string): Promise<Session | undefined> {
    return this.sessions.get(sessionId);
  }
  async updateSession(session: Session, _scope?: TransactionScope): Promise<void> {
    journalMapWrite(_scope, this.sessions, session.session_id);
    putRow("session", this.sessions, session.session_id, session);
  }

  async insertMembership(membership: Membership, _scope?: TransactionScope): Promise<void> {
    for (const existing of this.memberships.values()) {
      if (existing.membership_id === membership.membership_id) continue;
      // Roles live in one row per pair, so a second row is a second answer to
      // "what may this principal do here".
      if (
        existing.principal_id === membership.principal_id &&
        existing.organization_id === membership.organization_id
      ) {
        throw this.duplicate("membership_principal_id_organization_id_key");
      }
    }
    journalMapWrite(_scope, this.memberships, membership.membership_id);
    putRow("membership", this.memberships, membership.membership_id, membership);
  }
  async listMemberships(principalId: string): Promise<Membership[]> {
    return orderedBy(
      [...this.memberships.values()].filter((m) => m.principal_id === principalId),
      (m) => m.created_at,
      (m) => m.membership_id,
    );
  }
  async findMembership(principalId: string, organizationId: string): Promise<Membership | undefined> {
    return [...this.memberships.values()].find(
      (m) => m.principal_id === principalId && m.organization_id === organizationId,
    );
  }
  async getMembership(membershipId: string): Promise<Membership | undefined> {
    return this.memberships.get(membershipId);
  }
  async updateMembership(
    membership: Membership,
    expectedVersion: number,
    _scope?: TransactionScope,
  ): Promise<boolean> {
    const previous = this.memberships.get(membership.membership_id);
    // The version is the concurrency answer (B-42): a false return tells the
    // service another change landed between its read and this write.
    if (!previous || previous.version !== expectedVersion) return false;
    journalMapWrite(_scope, this.memberships, membership.membership_id);
    putRow("membership", this.memberships, membership.membership_id, membership);
    return true;
  }

  async insertPublicHandle(handle: IdentityPublicHandle, _scope?: TransactionScope): Promise<void> {
    // Both directions are unique, and the primary key is checked first because
    // Postgres reports the primary key before a secondary unique index.
    if (this.publicHandles.has(handle.identity_id)) {
      throw this.duplicate("identity_public_handle_pkey");
    }
    for (const existing of this.publicHandles.values()) {
      // One code naming two people is the defect a trust network exists to
      // prevent, so the code is unique across every handle ever issued.
      if (existing.wasla_code === handle.wasla_code) {
        throw this.duplicate("identity_public_handle_wasla_code_key");
      }
    }
    journalMapWrite(_scope, this.publicHandles, handle.identity_id);
    putRow("identity_public_handle", this.publicHandles, handle.identity_id, handle);
  }
  async getPublicHandle(identityId: string): Promise<IdentityPublicHandle | undefined> {
    return this.publicHandles.get(identityId);
  }
  async findPublicHandleByCode(waslaCode: string): Promise<IdentityPublicHandle | undefined> {
    return [...this.publicHandles.values()].find((h) => h.wasla_code === waslaCode);
  }
}
