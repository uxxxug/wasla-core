import type { TransactionScope } from "../../platform/persistence/transaction.js";
import type { AccountLink, AccountSystem, ChannelType, Identity, IdentityLink, Membership, Principal, Session } from "./domain.js";
import type { IdentityPublicHandle } from "./public-handle.js";

export interface IdentityRepository {
  insertIdentity(identity: Identity, scope: TransactionScope): Promise<void>;
  getIdentity(identityId: string): Promise<Identity | undefined>;
  updateIdentity(identity: Identity, scope: TransactionScope): Promise<void>;
  listIdentities(): Promise<Identity[]>;

  insertLink(link: IdentityLink, scope: TransactionScope): Promise<void>;
  findLink(channelType: ChannelType, externalId: string): Promise<IdentityLink | undefined>;
  listLinksForIdentity(identityId: string): Promise<IdentityLink[]>;

  // Account links (migration 0026, ADR 0027). Only active rows are unique.
  insertAccountLink(link: AccountLink, scope: TransactionScope): Promise<void>;
  updateAccountLink(link: AccountLink, scope: TransactionScope): Promise<void>;
  findActiveAccountLink(system: AccountSystem, accountId: string): Promise<AccountLink | undefined>;
  findActiveAccountLinkForIdentity(
    identityId: string,
    system: AccountSystem,
  ): Promise<AccountLink | undefined>;
  listAccountLinksForIdentity(identityId: string): Promise<AccountLink[]>;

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
