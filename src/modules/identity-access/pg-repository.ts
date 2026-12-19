import { iso, isoRequired, runner, type Queryable } from "../../platform/persistence/postgres.js";
import { NO_SCOPE, type TransactionScope } from "../../platform/persistence/transaction.js";
import type {
  AccountLink,
  AccountSystem,
  ChannelType,
  Identity,
  IdentityLink,
  IdentityStatus,
  Membership,
  Principal,
  Role,
  Session,
} from "./domain.js";
import type { IdentityRepository } from "./ports.js";
import type { AccountLinkReviewCase, ReviewStatus } from "./account-link-review.js";
import type { IdentityPublicHandle } from "./public-handle.js";

interface IdentityRow {
  identity_id: string;
  status: IdentityStatus;
  canonical_identity_id: string | null;
  display_name: string | null;
  created_at: Date;
  updated_at: Date;
  source_system: string;
  legacy_id: string | null;
}

interface LinkRow {
  identity_link_id: string;
  identity_id: string;
  channel_type: ChannelType;
  external_id: string;
  verified_at: Date | null;
  created_at: Date;
  erasure_requested_at: Date | null;
}

interface PrincipalRow {
  principal_id: string;
  identity_id: string;
  created_at: Date;
  service_name: string | null;
}

interface SessionRow {
  session_id: string;
  principal_id: string;
  token_hash: string;
  channel_type: ChannelType;
  issued_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

interface MembershipRow {
  membership_id: string;
  principal_id: string;
  organization_id: string;
  roles: Role[];
  created_at: Date;
  version: number;
  expires_at: Date | null;
  revoked_at: Date | null;
}

interface PublicHandleRow {
  identity_id: string;
  wasla_code: string;
  qr_token_version: number;
  qr_rotated_at: Date | null;
  created_at: Date;
}

const toPublicHandle = (row: PublicHandleRow): IdentityPublicHandle => ({
  identity_id: row.identity_id,
  wasla_code: row.wasla_code,
  qr_token_version: row.qr_token_version,
  qr_rotated_at: iso(row.qr_rotated_at),
  created_at: isoRequired(row.created_at),
});

const toIdentity = (row: IdentityRow): Identity => ({
  identity_id: row.identity_id,
  status: row.status,
  canonical_identity_id: row.canonical_identity_id,
  display_name: row.display_name,
  created_at: isoRequired(row.created_at),
  updated_at: isoRequired(row.updated_at),
  source_system: row.source_system,
  legacy_id: row.legacy_id,
});

const toLink = (row: LinkRow): IdentityLink => ({
  identity_link_id: row.identity_link_id,
  identity_id: row.identity_id,
  channel_type: row.channel_type,
  external_id: row.external_id,
  verified_at: iso(row.verified_at),
  created_at: isoRequired(row.created_at),
  erasure_requested_at: iso(row.erasure_requested_at),
});

const toPrincipal = (row: PrincipalRow): Principal => ({
  principal_id: row.principal_id,
  identity_id: row.identity_id,
  created_at: isoRequired(row.created_at),
  service_name: row.service_name,
});

const toSession = (row: SessionRow): Session => ({
  session_id: row.session_id,
  principal_id: row.principal_id,
  token_hash: row.token_hash,
  channel_type: row.channel_type,
  issued_at: isoRequired(row.issued_at),
  expires_at: isoRequired(row.expires_at),
  revoked_at: iso(row.revoked_at),
});

const toMembership = (row: MembershipRow): Membership => ({
  membership_id: row.membership_id,
  principal_id: row.principal_id,
  organization_id: row.organization_id,
  roles: [...row.roles],
  created_at: isoRequired(row.created_at),
  version: row.version,
  expires_at: iso(row.expires_at),
  revoked_at: iso(row.revoked_at),
});

const IDENTITY_COLUMNS = `identity_id, status, canonical_identity_id, display_name,
  created_at, updated_at, source_system, legacy_id`;
const ACCOUNT_LINK_COLUMNS = `account_link_id, identity_id, system, account_id, basis_channel_type,
  basis_external_id, basis_verified_at, status, linked_at, unlinked_at`;

interface AccountLinkRow {
  account_link_id: string;
  identity_id: string;
  system: AccountLink["system"];
  account_id: string;
  basis_channel_type: AccountLink["basis_channel_type"];
  basis_external_id: string;
  basis_verified_at: Date | string;
  status: AccountLink["status"];
  linked_at: Date | string;
  unlinked_at: Date | string | null;
}

function toAccountLink(row: AccountLinkRow): AccountLink {
  return {
    account_link_id: row.account_link_id,
    identity_id: row.identity_id,
    system: row.system,
    account_id: row.account_id,
    basis_channel_type: row.basis_channel_type,
    basis_external_id: row.basis_external_id,
    basis_verified_at: isoRequired(row.basis_verified_at),
    status: row.status,
    linked_at: isoRequired(row.linked_at),
    unlinked_at: iso(row.unlinked_at),
  };
}

const LINK_COLUMNS = `identity_link_id, identity_id, channel_type, external_id, verified_at, created_at, erasure_requested_at`;
const SESSION_COLUMNS = `session_id, principal_id, token_hash, channel_type, issued_at, expires_at, revoked_at`;
const PUBLIC_HANDLE_COLUMNS = `identity_id, wasla_code, qr_token_version, qr_rotated_at, created_at`;
const MEMBERSHIP_COLUMNS = `membership_id, principal_id, organization_id, roles, created_at,
  version, expires_at, revoked_at`;

/**
 * Postgres adapter for the identity ports.
 *
 * Every write takes the caller's scope and runs through `runner`, so a write
 * issued inside a unit of work lands in that transaction. Reads go to the pool:
 * the unit of work applies its mutations at the commit point, after the service
 * has finished reading, so no read needs to see an uncommitted write.
 *
 * Uniqueness is enforced by the schema, not restated here. `identity_link` has
 * a unique index on (channel_type, external_id) and `session` one on
 * token_hash; letting the database refuse a duplicate is the only check that
 * stays correct with more than one process running.
 */
const REVIEW_CASE_COLUMNS = `review_case_id, system, account_id, conflict_kind,
  existing_account_link_id, existing_identity_id, claimed_identity_id,
  channel_type, channel_external_id, status, assigned_reviewer_principal_id,
  evidence, opened_at, updated_at, resolved_at, resolved_by_principal_id,
  decision, decision_reason`;

interface ReviewCaseRow {
  review_case_id: string;
  system: AccountLinkReviewCase["system"];
  account_id: string;
  conflict_kind: AccountLinkReviewCase["conflict_kind"];
  existing_account_link_id: string | null;
  existing_identity_id: string;
  claimed_identity_id: string | null;
  channel_type: AccountLinkReviewCase["channel_type"];
  channel_external_id: string;
  status: ReviewStatus;
  assigned_reviewer_principal_id: string | null;
  evidence: Record<string, unknown>;
  opened_at: Date | string;
  updated_at: Date | string;
  resolved_at: Date | string | null;
  resolved_by_principal_id: string | null;
  decision: AccountLinkReviewCase["decision"];
  decision_reason: string | null;
}

function toReviewCase(row: ReviewCaseRow): AccountLinkReviewCase {
  return {
    review_case_id: row.review_case_id,
    system: row.system,
    account_id: row.account_id,
    conflict_kind: row.conflict_kind,
    existing_account_link_id: row.existing_account_link_id,
    existing_identity_id: row.existing_identity_id,
    claimed_identity_id: row.claimed_identity_id,
    channel_type: row.channel_type,
    channel_external_id: row.channel_external_id,
    status: row.status,
    assigned_reviewer_principal_id: row.assigned_reviewer_principal_id,
    evidence: row.evidence,
    opened_at: isoRequired(row.opened_at),
    updated_at: isoRequired(row.updated_at),
    resolved_at: iso(row.resolved_at),
    resolved_by_principal_id: row.resolved_by_principal_id,
    decision: row.decision,
    decision_reason: row.decision_reason,
  };
}

export class PgIdentityRepository implements IdentityRepository {
  constructor(private readonly pool: Queryable) {}

  async insertIdentity(identity: Identity, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into identity (${IDENTITY_COLUMNS}) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        identity.identity_id,
        identity.status,
        identity.canonical_identity_id,
        identity.display_name,
        identity.created_at,
        identity.updated_at,
        identity.source_system,
        identity.legacy_id,
      ],
    );
  }

  async getIdentity(identityId: string, scope: TransactionScope = NO_SCOPE): Promise<Identity | undefined> {
    const result = await runner(this.pool, scope).query<IdentityRow>(
      `select ${IDENTITY_COLUMNS} from identity where identity_id = $1`,
      [identityId],
    );
    const row = result.rows[0];
    return row ? toIdentity(row) : undefined;
  }

  async updateIdentity(identity: Identity, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `update identity
       set status = $2, canonical_identity_id = $3, display_name = $4,
           updated_at = $5, source_system = $6, legacy_id = $7
       where identity_id = $1`,
      [
        identity.identity_id,
        identity.status,
        identity.canonical_identity_id,
        identity.display_name,
        identity.updated_at,
        identity.source_system,
        identity.legacy_id,
      ],
    );
  }

  async listIdentities(): Promise<Identity[]> {
    const result = await this.pool.query<IdentityRow>(
      `select ${IDENTITY_COLUMNS} from identity order by created_at, identity_id`,
    );
    return result.rows.map(toIdentity);
  }

  async insertLink(link: IdentityLink, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into identity_link (${LINK_COLUMNS}) values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        link.identity_link_id,
        link.identity_id,
        link.channel_type,
        link.external_id,
        link.verified_at,
        link.created_at,
        link.erasure_requested_at,
      ],
    );
  }

  async findLink(
    channelType: ChannelType,
    externalId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<IdentityLink | undefined> {
    const result = await runner(this.pool, scope).query<LinkRow>(
      `select ${LINK_COLUMNS} from identity_link where channel_type = $1 and external_id = $2`,
      [channelType, externalId],
    );
    const row = result.rows[0];
    return row ? toLink(row) : undefined;
  }

  async findIdentityByLegacyId(
    sourceSystem: string,
    legacyId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<Identity | undefined> {
    const result = await runner(this.pool, scope).query<IdentityRow>(
      `select ${IDENTITY_COLUMNS} from identity where source_system = $1 and legacy_id = $2`,
      [sourceSystem, legacyId],
    );
    const row = result.rows[0];
    return row ? toIdentity(row) : undefined;
  }

  async listLinksForIdentity(identityId: string, scope: TransactionScope = NO_SCOPE): Promise<IdentityLink[]> {
    const result = await runner(this.pool, scope).query<LinkRow>(
      `select ${LINK_COLUMNS} from identity_link where identity_id = $1 order by created_at, identity_link_id`,
      [identityId],
    );
    return result.rows.map(toLink);
  }

  async insertAccountLink(link: AccountLink, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into account_link (${ACCOUNT_LINK_COLUMNS}) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        link.account_link_id,
        link.identity_id,
        link.system,
        link.account_id,
        link.basis_channel_type,
        link.basis_external_id,
        link.basis_verified_at,
        link.status,
        link.linked_at,
        link.unlinked_at,
      ],
    );
  }

  /**
   * The only change the port expresses is the unlink. Every column is written,
   * so a change to a frozen one reaches `account_link_transition` and is refused
   * there rather than silently dropped here.
   */
  async updateAccountLink(link: AccountLink, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `update account_link set identity_id = $2, system = $3, account_id = $4,
         basis_channel_type = $5, basis_external_id = $6, basis_verified_at = $7,
         status = $8, linked_at = $9, unlinked_at = $10
       where account_link_id = $1`,
      [
        link.account_link_id,
        link.identity_id,
        link.system,
        link.account_id,
        link.basis_channel_type,
        link.basis_external_id,
        link.basis_verified_at,
        link.status,
        link.linked_at,
        link.unlinked_at,
      ],
    );
  }

  /**
   * The lock behind every account-link decision (see `AccountLinkService`).
   * `hashtextextended` is the stable 64-bit hash, so every CORE process agrees
   * on the lock a key names; the `account_link:` prefix keeps these keys apart
   * from the trust graph's keys, which share the advisory-lock space.
   */
  async lockAccountLinkKeys(scope: TransactionScope, keys: readonly string[]): Promise<void> {
    if (scope.handle === null || scope.handle === undefined) {
      throw new Error("an account-link lock must be taken inside a transaction");
    }
    for (const key of [...new Set(keys)].sort()) {
      await runner(this.pool, scope).query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `account_link:${key}`,
      ]);
    }
  }

  async findActiveAccountLink(
    system: AccountSystem,
    accountId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<AccountLink | undefined> {
    const result = await runner(this.pool, scope).query<AccountLinkRow>(
      `select ${ACCOUNT_LINK_COLUMNS} from account_link
       where system = $1 and account_id = $2 and status = 'active'`,
      [system, accountId],
    );
    const row = result.rows[0];
    return row ? toAccountLink(row) : undefined;
  }

  async findActiveAccountLinkForIdentity(
    identityId: string,
    system: AccountSystem,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<AccountLink | undefined> {
    const result = await runner(this.pool, scope).query<AccountLinkRow>(
      `select ${ACCOUNT_LINK_COLUMNS} from account_link
       where identity_id = $1 and system = $2 and status = 'active'`,
      [identityId, system],
    );
    const row = result.rows[0];
    return row ? toAccountLink(row) : undefined;
  }

  async listAccountLinksForIdentity(identityId: string): Promise<AccountLink[]> {
    const result = await this.pool.query<AccountLinkRow>(
      `select ${ACCOUNT_LINK_COLUMNS} from account_link
       where identity_id = $1 order by linked_at, account_link_id`,
      [identityId],
    );
    return result.rows.map(toAccountLink);
  }

  async listAccountLinksForAccount(
    system: AccountSystem,
    accountId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<AccountLink[]> {
    const result = await runner(this.pool, scope).query<AccountLinkRow>(
      `select ${ACCOUNT_LINK_COLUMNS} from account_link
       where system = $1 and account_id = $2 order by linked_at, account_link_id`,
      [system, accountId],
    );
    return result.rows.map(toAccountLink);
  }

  async listReviewCasesForAccount(
    system: AccountSystem,
    accountId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<AccountLinkReviewCase[]> {
    const result = await runner(this.pool, scope).query<ReviewCaseRow>(
      `select ${REVIEW_CASE_COLUMNS} from account_link_review_case
       where system = $1 and account_id = $2 order by opened_at, review_case_id`,
      [system, accountId],
    );
    return result.rows.map(toReviewCase);
  }

  async eraseIdentityLink(link: IdentityLink, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `update identity_link set external_id = 'erased:' || identity_link_id::text
       where identity_link_id = $1`,
      [link.identity_link_id],
    );
  }

  async activeAccountLinkSystemsOnBasis(
    channelType: ChannelType,
    externalId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<AccountSystem[]> {
    const result = await runner(this.pool, scope).query<{ system: AccountSystem }>(
      `select distinct system from account_link
       where status = 'active' and basis_channel_type = $1 and basis_external_id = $2
       order by system`,
      [channelType, externalId],
    );
    return result.rows.map((r) => r.system);
  }

  async requestIdentityLinkErasure(identityLinkId: string, at: string, scope: TransactionScope = NO_SCOPE): Promise<boolean> {
    const result = await runner(this.pool, scope).query(
      `update identity_link set erasure_requested_at = $2
       where identity_link_id = $1 and erasure_requested_at is null
         and external_id <> 'erased:' || identity_link_id::text`,
      [identityLinkId, at],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listIdentityLinksAwaitingErasure(identityIds: readonly string[], scope: TransactionScope = NO_SCOPE): Promise<IdentityLink[]> {
    if (identityIds.length === 0) return [];
    const result = await runner(this.pool, scope).query<LinkRow>(
      `select ${LINK_COLUMNS} from identity_link
       where identity_id = any($1::uuid[]) and erasure_requested_at is not null
         and external_id <> 'erased:' || identity_link_id::text
       order by identity_link_id`,
      [[...identityIds]],
    );
    return result.rows.map(toLink);
  }

  async insertReviewCase(reviewCase: AccountLinkReviewCase, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into account_link_review_case (${REVIEW_CASE_COLUMNS})
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        reviewCase.review_case_id,
        reviewCase.system,
        reviewCase.account_id,
        reviewCase.conflict_kind,
        reviewCase.existing_account_link_id,
        reviewCase.existing_identity_id,
        reviewCase.claimed_identity_id,
        reviewCase.channel_type,
        reviewCase.channel_external_id,
        reviewCase.status,
        reviewCase.assigned_reviewer_principal_id,
        reviewCase.evidence,
        reviewCase.opened_at,
        reviewCase.updated_at,
        reviewCase.resolved_at,
        reviewCase.resolved_by_principal_id,
        reviewCase.decision,
        reviewCase.decision_reason,
      ],
    );
  }

  async getReviewCase(reviewCaseId: string, scope: TransactionScope = NO_SCOPE): Promise<AccountLinkReviewCase | undefined> {
    const result = await runner(this.pool, scope).query<ReviewCaseRow>(
      `select ${REVIEW_CASE_COLUMNS} from account_link_review_case where review_case_id = $1`,
      [reviewCaseId],
    );
    const row = result.rows[0];
    return row ? toReviewCase(row) : undefined;
  }

  async findActiveReviewCase(
    system: AccountSystem,
    accountId: string,
  ): Promise<AccountLinkReviewCase | undefined> {
    const result = await this.pool.query<ReviewCaseRow>(
      `select ${REVIEW_CASE_COLUMNS} from account_link_review_case
       where system = $1 and account_id = $2
         and status in ('open', 'in_review', 'awaiting_information', 'reopened')`,
      [system, accountId],
    );
    const row = result.rows[0];
    return row ? toReviewCase(row) : undefined;
  }

  async listReviewCases(status: ReviewStatus | undefined, limit: number): Promise<AccountLinkReviewCase[]> {
    const result = status === undefined
      ? await this.pool.query<ReviewCaseRow>(
          `select ${REVIEW_CASE_COLUMNS} from account_link_review_case
           order by opened_at desc, review_case_id limit $1`,
          [limit],
        )
      : await this.pool.query<ReviewCaseRow>(
          `select ${REVIEW_CASE_COLUMNS} from account_link_review_case
           where status = $1 order by opened_at desc, review_case_id limit $2`,
          [status, limit],
        );
    return result.rows.map(toReviewCase);
  }

  /**
   * Conditional write: the WHERE clause carries the status the caller read, so
   * two reviewers deciding the same case cannot both win — the second update
   * matches no row and reports false instead of overwriting the first.
   *
   * The statement writes every column the case owns, including the identity and
   * evidence columns the trigger holds immutable. Handing back a different
   * identity or different evidence is therefore refused by
   * `account_link_review_transition` rather than silently dropped, which is also
   * what the reference store does; the two backends refuse the same writes.
   */
  async updateReviewCase(
    reviewCase: AccountLinkReviewCase,
    expectedStatus: ReviewStatus,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    const result = await runner(this.pool, scope).query(
      `update account_link_review_case set
         system = $2, account_id = $3, conflict_kind = $4,
         existing_account_link_id = $5, existing_identity_id = $6,
         claimed_identity_id = $7, channel_type = $8, channel_external_id = $9,
         evidence = $10, opened_at = $11, status = $12,
         assigned_reviewer_principal_id = $13, updated_at = $14,
         resolved_at = $15, resolved_by_principal_id = $16,
         decision = $17, decision_reason = $18
       where review_case_id = $1 and status = $19`,
      [
        reviewCase.review_case_id,
        reviewCase.system,
        reviewCase.account_id,
        reviewCase.conflict_kind,
        reviewCase.existing_account_link_id,
        reviewCase.existing_identity_id,
        reviewCase.claimed_identity_id,
        reviewCase.channel_type,
        reviewCase.channel_external_id,
        reviewCase.evidence,
        reviewCase.opened_at,
        reviewCase.status,
        reviewCase.assigned_reviewer_principal_id,
        reviewCase.updated_at,
        reviewCase.resolved_at,
        reviewCase.resolved_by_principal_id,
        reviewCase.decision,
        reviewCase.decision_reason,
        expectedStatus,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async insertPrincipal(principal: Principal, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into principal (principal_id, identity_id, created_at, service_name)
       values ($1,$2,$3,$4)`,
      [
        principal.principal_id,
        principal.identity_id,
        principal.created_at,
        principal.service_name,
      ],
    );
  }

  async getPrincipal(principalId: string): Promise<Principal | undefined> {
    const result = await this.pool.query<PrincipalRow>(
      `select principal_id, identity_id, created_at, service_name from principal where principal_id = $1`,
      [principalId],
    );
    const row = result.rows[0];
    return row ? toPrincipal(row) : undefined;
  }

  async findPrincipalByIdentity(identityId: string): Promise<Principal | undefined> {
    const result = await this.pool.query<PrincipalRow>(
      `select principal_id, identity_id, created_at, service_name from principal where identity_id = $1`,
      [identityId],
    );
    const row = result.rows[0];
    return row ? toPrincipal(row) : undefined;
  }

  async insertSession(session: Session, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into session (${SESSION_COLUMNS}) values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        session.session_id,
        session.principal_id,
        session.token_hash,
        session.channel_type,
        session.issued_at,
        session.expires_at,
        session.revoked_at,
      ],
    );
  }

  async getSessionByTokenHash(tokenHash: string): Promise<Session | undefined> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from session where token_hash = $1`,
      [tokenHash],
    );
    const row = result.rows[0];
    return row ? toSession(row) : undefined;
  }

  async getSession(sessionId: string): Promise<Session | undefined> {
    const result = await this.pool.query<SessionRow>(
      `select ${SESSION_COLUMNS} from session where session_id = $1`,
      [sessionId],
    );
    const row = result.rows[0];
    return row ? toSession(row) : undefined;
  }

  async updateSession(session: Session, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `update session set token_hash = $2, expires_at = $3, revoked_at = $4 where session_id = $1`,
      [session.session_id, session.token_hash, session.expires_at, session.revoked_at],
    );
  }

  async insertMembership(
    membership: Membership,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into membership (${MEMBERSHIP_COLUMNS}) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        membership.membership_id,
        membership.principal_id,
        membership.organization_id,
        membership.roles,
        membership.created_at,
        membership.version,
        membership.expires_at,
        membership.revoked_at,
      ],
    );
  }

  async listMemberships(principalId: string): Promise<Membership[]> {
    const result = await this.pool.query<MembershipRow>(
      `select ${MEMBERSHIP_COLUMNS} from membership where principal_id = $1 order by created_at, membership_id`,
      [principalId],
    );
    return result.rows.map(toMembership);
  }

  async findMembership(
    principalId: string,
    organizationId: string,
  ): Promise<Membership | undefined> {
    const result = await this.pool.query<MembershipRow>(
      `select ${MEMBERSHIP_COLUMNS} from membership where principal_id = $1 and organization_id = $2`,
      [principalId, organizationId],
    );
    const row = result.rows[0];
    return row ? toMembership(row) : undefined;
  }

  async getMembership(membershipId: string): Promise<Membership | undefined> {
    const result = await this.pool.query<MembershipRow>(
      `select ${MEMBERSHIP_COLUMNS} from membership where membership_id = $1`,
      [membershipId],
    );
    const row = result.rows[0];
    return row ? toMembership(row) : undefined;
  }

  async updateMembership(
    membership: Membership,
    expectedVersion: number,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    // Conditional on the version the writer read (migration 0036). Two changes
    // read from one version cannot both apply: the second matches no row.
    const result = await runner(this.pool, scope).query(
      `update membership set roles = $2, version = $3, expires_at = $4, revoked_at = $5
        where membership_id = $1 and version = $6`,
      [
        membership.membership_id,
        membership.roles,
        membership.version,
        membership.expires_at,
        membership.revoked_at,
        expectedVersion,
      ],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async insertPublicHandle(
    handle: IdentityPublicHandle,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into identity_public_handle (${PUBLIC_HANDLE_COLUMNS}) values ($1,$2,$3,$4,$5)`,
      [
        handle.identity_id,
        handle.wasla_code,
        handle.qr_token_version,
        handle.qr_rotated_at,
        handle.created_at,
      ],
    );
  }

  async getPublicHandle(identityId: string): Promise<IdentityPublicHandle | undefined> {
    const result = await this.pool.query<PublicHandleRow>(
      `select ${PUBLIC_HANDLE_COLUMNS} from identity_public_handle where identity_id = $1`,
      [identityId],
    );
    const row = result.rows[0];
    return row ? toPublicHandle(row) : undefined;
  }

  async findPublicHandleByCode(waslaCode: string): Promise<IdentityPublicHandle | undefined> {
    const result = await this.pool.query<PublicHandleRow>(
      `select ${PUBLIC_HANDLE_COLUMNS} from identity_public_handle where wasla_code = $1`,
      [waslaCode],
    );
    const row = result.rows[0];
    return row ? toPublicHandle(row) : undefined;
  }
}
