import type { TransactionBoundary } from "../../platform/persistence/transaction.js";
import type { Clock } from "../../platform/clock.js";
import { conflict, forbidden, invalid, notFound } from "../../platform/errors.js";
import { newId } from "../../platform/ids.js";
import type { AuditLog } from "../../platform/audit/audit.js";
import { makeEvent } from "../../platform/eventing/envelope.js";
import type { OutboxStore } from "../../platform/eventing/outbox.js";
import { withTransaction } from "../../platform/eventing/unit-of-work.js";
import {
  ACCOUNT_LINK_BASES,
  type AccountLink,
  type AccountLinkBasis,
  type AccountSystem,
} from "./domain.js";
import type { Role } from "./domain.js";
import type { IdentityRepository } from "./ports.js";
import { violates, type AuthenticatedPrincipal, type AuthorityReader } from "./service.js";

const PRODUCER = "wasla-core";

/**
 * How long a resolved case may be appealed. The owner's default for a review
 * that can be withdrawn or corrected is 72 hours; a case is the same kind of
 * decision, so it carries the same window rather than a second number.
 */
export const REVIEW_APPEAL_WINDOW_MS = 72 * 60 * 60 * 1000;

/** A reason is required and bounded, like an unlink's. */
export const REVIEW_REASON_MAX_LENGTH = 500;

/** The roles that may act on a case. CORE-level, like every other role. */
export const REVIEWER_ROLES = ["platform_admin", "support_agent"] as const;

/** Why a case was opened. Each names a different fact the data showed. */
export const CONFLICT_KINDS = [
  "account_linked_elsewhere",
  "identity_linked_elsewhere",
  "verified_channel_inactive",
] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

/** A case's life. Terminals are `resolved_upheld` and `resolved_dismissed`. */
export const REVIEW_STATUSES = [
  "open",
  "in_review",
  "awaiting_information",
  "resolved_upheld",
  "resolved_dismissed",
  "reopened",
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export type ReviewDecision = "upheld" | "dismissed";

/**
 * The transitions this module permits, in one table.
 *
 * The database enforces the same table in `account_link_review_transition`, so a
 * second code path cannot invent a shortcut; a test walks every pair and
 * requires both to agree.
 */
export const REVIEW_TRANSITIONS: Readonly<Record<ReviewStatus, readonly ReviewStatus[]>> = Object.freeze({
  open: ["in_review"],
  in_review: ["awaiting_information", "resolved_upheld", "resolved_dismissed"],
  awaiting_information: ["in_review"],
  resolved_upheld: ["reopened"],
  resolved_dismissed: ["reopened"],
  reopened: ["in_review"],
});

/** A live case is one nobody has resolved; at most one exists per account. */
export const ACTIVE_REVIEW_STATUSES: readonly ReviewStatus[] = [
  "open",
  "in_review",
  "awaiting_information",
  "reopened",
];

export interface AccountLinkReviewCase {
  review_case_id: string;
  system: AccountSystem;
  account_id: string;
  conflict_kind: ConflictKind;
  existing_account_link_id: string | null;
  existing_identity_id: string;
  claimed_identity_id: string | null;
  channel_type: AccountLinkBasis;
  channel_external_id: string;
  status: ReviewStatus;
  assigned_reviewer_principal_id: string | null;
  evidence: Record<string, unknown>;
  opened_at: string;
  updated_at: string;
  resolved_at: string | null;
  resolved_by_principal_id: string | null;
  decision: ReviewDecision | null;
  decision_reason: string | null;
}

export interface OpenReviewCaseInput {
  system: AccountSystem;
  account_id: string;
  conflict_kind: ConflictKind;
  existing_link: AccountLink | null;
  existing_identity_id: string;
  claimed_identity_id: string | null;
  channel_type: AccountLinkBasis;
  channel_external_id: string;
  correlation_id: string;
  opened_by_principal_id: string;
  evidence: Record<string, unknown>;
}

export interface OpenReviewCaseResult {
  review_case: AccountLinkReviewCase;
  created: boolean;
}

/**
 * The account-link review queue (ADR 0031).
 *
 * It exists because ADR 0027's refusal is correct but incomplete: CORE will not
 * merge two accounts, and a product that hit that refusal needs a case it can
 * point at, an owner, and a decision with a reason. Nothing here links, unlinks
 * or merges: a decision is a finding, and changing a link stays an explicit,
 * separately audited act through the account-link API. Automatic merge and
 * automatic unlink are refused by construction because this module contains no
 * write to `account_link` at all.
 */
export class AccountLinkReviewService {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly outbox: OutboxStore,
    private readonly boundary: TransactionBoundary,
    private readonly audit: AuditLog,
    private readonly clock: Clock,
    /** Where the caller's CURRENT roles come from (B-42); never `actor.roles`. */
    private readonly authority: AuthorityReader,
  ) {}

  private get tx() {
    return { boundary: this.boundary, outbox: this.outbox, audit: this.audit };
  }

  /** The caller's roles as the store holds them now (B-42). */
  private async rolesOf(actor: AuthenticatedPrincipal): Promise<readonly Role[]> {
    return (await this.authority.currentAuthority(actor)).roles;
  }

  private async isReviewer(actor: AuthenticatedPrincipal): Promise<boolean> {
    const roles = await this.rolesOf(actor);
    return REVIEWER_ROLES.some((role) => roles.includes(role));
  }

  private async requireReviewer(actor: AuthenticatedPrincipal): Promise<void> {
    if (!(await this.isReviewer(actor))) {
      throw forbidden("account-link review is an authorized reviewer's act", {
        roles: [...REVIEWER_ROLES],
      });
    }
  }

  /** The product a credential speaks for, or a refusal (same rule as links). */
  private async systemOf(actor: AuthenticatedPrincipal): Promise<AccountSystem> {
    if (!(await this.rolesOf(actor)).includes("service")) {
      throw forbidden("account links are read by a product's service credential");
    }
    const name = actor.service_name;
    if (name === null) {
      throw forbidden("only a product's own service credential may read its account-link cases");
    }
    return name as AccountSystem;
  }

  private reason(value: string, what: string): string {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed.length > REVIEW_REASON_MAX_LENGTH) {
      throw invalid(`a ${what} needs a stated reason of at most ${REVIEW_REASON_MAX_LENGTH} characters`);
    }
    return trimmed;
  }

  /**
   * Opens a case for a conflict, or returns the one already live for the same
   * account. Idempotent: a repeated conflicting link answers with the same
   * case id and writes nothing, so a retrying product does not fill the queue.
   */
  async openCaseForConflict(input: OpenReviewCaseInput): Promise<OpenReviewCaseResult> {
    const existing = await this.repo.findActiveReviewCase(input.system, input.account_id);
    if (existing) return { review_case: existing, created: false };

    const nowIso = this.clock.now().toISOString();
    const reviewCase: AccountLinkReviewCase = {
      review_case_id: newId(),
      system: input.system,
      account_id: input.account_id,
      conflict_kind: input.conflict_kind,
      existing_account_link_id: input.existing_link?.account_link_id ?? null,
      existing_identity_id: input.existing_identity_id,
      claimed_identity_id: input.claimed_identity_id,
      channel_type: input.channel_type,
      channel_external_id: input.channel_external_id,
      status: "open",
      assigned_reviewer_principal_id: null,
      evidence: input.evidence,
      opened_at: nowIso,
      updated_at: nowIso,
      resolved_at: null,
      resolved_by_principal_id: null,
      decision: null,
      decision_reason: null,
    };

    try {
      await withTransaction(this.tx, (uow) => {
        uow.stage((scope) => this.repo.insertReviewCase(reviewCase, scope));
        uow.emit(
          makeEvent({
            event_type: "core.identity.account_link_review.opened",
            version: 1,
            producer: PRODUCER,
            occurred_at: new Date(nowIso),
            correlation_id: input.correlation_id,
            entity_type: "account_link_review_case",
            entity_id: reviewCase.review_case_id,
            payload: {
              review_case_id: reviewCase.review_case_id,
              system: reviewCase.system,
              account_id: reviewCase.account_id,
              conflict_kind: reviewCase.conflict_kind,
              status: reviewCase.status,
              opened_at: reviewCase.opened_at,
            },
          }),
        );
        uow.audit({
          actor_type: "service",
          actor_id: input.opened_by_principal_id,
          action: "account_link_review.opened",
          entity_type: "account_link_review_case",
          entity_id: reviewCase.review_case_id,
          correlation_id: input.correlation_id,
          metadata: {
            system: reviewCase.system,
            conflict_kind: reviewCase.conflict_kind,
            existing_identity_id: reviewCase.existing_identity_id,
            claimed_identity_id: reviewCase.claimed_identity_id,
            channel_type: reviewCase.channel_type,
          },
        });
      });
      return { review_case: reviewCase, created: true };
    } catch (error) {
      // Two conflicting calls raced; the unique live-case index picked one. The
      // loser reads the winner and answers with it, which is the same answer an
      // idempotent repeat gets.
      if (violates(error, "account_link_review_active_key")) {
        const winner = await this.repo.findActiveReviewCase(input.system, input.account_id);
        if (winner) return { review_case: winner, created: false };
      }
      throw error;
    }
  }

  /** A product reads its own case; a reviewer reads any. */
  async getCase(actor: AuthenticatedPrincipal, reviewCaseId: string): Promise<AccountLinkReviewCase> {
    const reviewCase = await this.repo.getReviewCase(this.caseId(reviewCaseId));
    if (!reviewCase) throw notFound("no such review case");
    if (await this.isReviewer(actor)) return reviewCase;
    const system = await this.systemOf(actor);
    // A product learns nothing about another product's conflict: same 404 as a
    // case that does not exist, never a 403 that confirms one.
    if (reviewCase.system !== system) throw notFound("no such review case");
    return reviewCase;
  }

  /** The reviewer queue, optionally narrowed to one status. */
  async listCases(
    actor: AuthenticatedPrincipal,
    status: ReviewStatus | undefined,
    limit = 50,
  ): Promise<AccountLinkReviewCase[]> {
    await this.requireReviewer(actor);
    if (status !== undefined && !(REVIEW_STATUSES as readonly string[]).includes(status)) {
      throw invalid("unknown review status", { allowed: [...REVIEW_STATUSES] });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw invalid("limit must be an integer between 1 and 200");
    }
    return this.repo.listReviewCases(status, limit);
  }

  /**
   * Assigns a case to a reviewer. `open` and `reopened` enter `in_review`; a
   * case already in review can be reassigned without a transition. The
   * assignee's authority is checked when they act, not here: assignment is
   * routing, and a routing hint is not a grant.
   */
  async assign(
    actor: AuthenticatedPrincipal,
    reviewCaseId: string,
    reviewerPrincipalId: string,
    correlationId: string,
  ): Promise<AccountLinkReviewCase> {
    await this.requireReviewer(actor);
    const reviewCase = await this.requireCase(reviewCaseId);
    const reviewer = await this.repo.getPrincipal(reviewerPrincipalId);
    if (!reviewer) throw notFound("no such reviewer principal");
    if (reviewer.service_name !== null) {
      throw invalid("a case is assigned to a person, not a service principal");
    }
    const roles = await this.rolesOf(actor);
    const reviewing = REVIEWER_ROLES.some((role) => roles.includes(role));
    if (!reviewing || (actor.principal_id !== reviewerPrincipalId && !roles.includes("platform_admin"))) {
      throw forbidden("a reviewer assigns themselves; only a platform admin assigns someone else");
    }

    const nowIso = this.clock.now().toISOString();
    const next: AccountLinkReviewCase = {
      ...reviewCase,
      assigned_reviewer_principal_id: reviewerPrincipalId,
      status: reviewCase.status === "open" || reviewCase.status === "reopened" ? "in_review" : reviewCase.status,
      updated_at: nowIso,
    };
    if (next.status === reviewCase.status && reviewCase.assigned_reviewer_principal_id === reviewerPrincipalId) {
      return reviewCase; // idempotent: same reviewer, same state, nothing written
    }
    this.assertTransition(reviewCase.status, next.status);
    await this.persist(actor, reviewCase, next, correlationId, "account_link_review.assigned", {
      reviewer_principal_id: reviewerPrincipalId,
    });
    return next;
  }

  /** A reviewer records that the information they asked for is still missing. */
  async requestInformation(
    actor: AuthenticatedPrincipal,
    reviewCaseId: string,
    reason: string,
    correlationId: string,
  ): Promise<AccountLinkReviewCase> {
    return this.transitionByReviewer(actor, reviewCaseId, "awaiting_information", reason, correlationId, "account_link_review.information_requested");
  }

  /** The requested information arrived; the case returns to review. */
  async provideInformation(
    actor: AuthenticatedPrincipal,
    reviewCaseId: string,
    reason: string,
    correlationId: string,
  ): Promise<AccountLinkReviewCase> {
    return this.transitionByReviewer(actor, reviewCaseId, "in_review", reason, correlationId, "account_link_review.information_provided");
  }

  /**
   * Records the finding. Only the assigned reviewer decides; a platform admin
   * who wants to decide reassigns first, so the trail names one person.
   */
  async decide(
    actor: AuthenticatedPrincipal,
    reviewCaseId: string,
    decision: ReviewDecision,
    reason: string,
    correlationId: string,
  ): Promise<AccountLinkReviewCase> {
    await this.requireReviewer(actor);
    if (decision !== "upheld" && decision !== "dismissed") {
      throw invalid("a decision is `upheld` or `dismissed`", { allowed: ["upheld", "dismissed"] });
    }
    const stated = this.reason(reason, "decision");
    const reviewCase = await this.requireCase(reviewCaseId);
    if (reviewCase.assigned_reviewer_principal_id !== actor.principal_id) {
      throw forbidden("only the assigned reviewer decides this case", {
        review_case_id: reviewCase.review_case_id,
      });
    }
    const status: ReviewStatus = decision === "upheld" ? "resolved_upheld" : "resolved_dismissed";
    this.assertTransition(reviewCase.status, status);
    const nowIso = this.clock.now().toISOString();
    const next: AccountLinkReviewCase = {
      ...reviewCase,
      status,
      decision,
      decision_reason: stated,
      resolved_at: nowIso,
      resolved_by_principal_id: actor.principal_id,
      updated_at: nowIso,
    };
    await this.persist(actor, reviewCase, next, correlationId, "account_link_review.decided", {
      decision,
      reason: stated,
    });
    return next;
  }

  /**
   * Reopens a resolved case within the appeal window. The owning product may
   * appeal its own case; a reviewer may reopen any. Nothing about the links
   * changes: a reopened case is the same conflict looked at again.
   */
  async appeal(
    actor: AuthenticatedPrincipal,
    reviewCaseId: string,
    reason: string,
    correlationId: string,
  ): Promise<AccountLinkReviewCase> {
    const stated = this.reason(reason, "appeal");
    const reviewCase = await this.requireCase(reviewCaseId);
    // Ownership is decided before state: a product appealing another product's
    // open case must learn nothing, and a 409 about its status would confirm it.
    if (!(await this.isReviewer(actor))) {
      const system = await this.systemOf(actor);
      if (reviewCase.system !== system) throw notFound("no such review case");
    }
    if (reviewCase.status !== "resolved_upheld" && reviewCase.status !== "resolved_dismissed") {
      throw conflict("only a resolved case can be appealed", { status: reviewCase.status });
    }
    const resolvedAt = reviewCase.resolved_at === null ? 0 : Date.parse(reviewCase.resolved_at);
    if (this.clock.now().getTime() - resolvedAt > REVIEW_APPEAL_WINDOW_MS) {
      throw conflict("the appeal window for this case has closed", {
        resolved_at: reviewCase.resolved_at,
        window_ms: REVIEW_APPEAL_WINDOW_MS,
      });
    }
    const nowIso = this.clock.now().toISOString();
    const next: AccountLinkReviewCase = {
      ...reviewCase,
      status: "reopened",
      updated_at: nowIso,
    };
    this.assertTransition(reviewCase.status, next.status);
    await this.persist(actor, reviewCase, next, correlationId, "account_link_review.appealed", { reason: stated });
    return next;
  }

  /** What a product sees: the case's state, never another product's. */
  view(reviewCase: AccountLinkReviewCase) {
    return {
      review_case_id: reviewCase.review_case_id,
      system: reviewCase.system,
      account_id: reviewCase.account_id,
      conflict_kind: reviewCase.conflict_kind,
      status: reviewCase.status,
      decision: reviewCase.decision,
      decision_reason: reviewCase.decision_reason,
      assigned: reviewCase.assigned_reviewer_principal_id !== null,
      opened_at: reviewCase.opened_at,
      updated_at: reviewCase.updated_at,
      resolved_at: reviewCase.resolved_at,
    };
  }

  private async transitionByReviewer(
    actor: AuthenticatedPrincipal,
    reviewCaseId: string,
    status: ReviewStatus,
    reason: string,
    correlationId: string,
    action: string,
  ): Promise<AccountLinkReviewCase> {
    await this.requireReviewer(actor);
    const stated = this.reason(reason, "transition");
    const reviewCase = await this.requireCase(reviewCaseId);
    if (reviewCase.assigned_reviewer_principal_id !== actor.principal_id) {
      throw forbidden("only the assigned reviewer may move this case", {
        review_case_id: reviewCase.review_case_id,
      });
    }
    this.assertTransition(reviewCase.status, status);
    const next: AccountLinkReviewCase = {
      ...reviewCase,
      status,
      updated_at: this.clock.now().toISOString(),
    };
    await this.persist(actor, reviewCase, next, correlationId, action, { reason: stated });
    return next;
  }

  private async requireCase(reviewCaseId: string): Promise<AccountLinkReviewCase> {
    const reviewCase = await this.repo.getReviewCase(this.caseId(reviewCaseId));
    if (!reviewCase) throw notFound("no such review case");
    return reviewCase;
  }

  private caseId(value: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      throw invalid("review_case_id must be a UUID");
    }
    return value;
  }

  private assertTransition(from: ReviewStatus, to: ReviewStatus): void {
    if (from === to) return;
    if (!REVIEW_TRANSITIONS[from].includes(to)) {
      throw conflict("that transition is not permitted for this case", { from, to });
    }
  }

  private async persist(
    actor: AuthenticatedPrincipal,
    before: AccountLinkReviewCase,
    after: AccountLinkReviewCase,
    correlationId: string,
    action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const reviewer = await this.isReviewer(actor);
    await withTransaction(this.tx, async (uow) => {
      uow.stage(async (scope) => {
        const applied = await this.repo.updateReviewCase(after, before.status, scope);
        // Lost the race: someone else moved the case between the read and this
        // write. Throwing rolls the unit back, so the audit entry below is not
        // committed for a change that did not happen.
        if (!applied) {
          throw conflict("the case changed while this action was being applied; reload and retry", {
            review_case_id: after.review_case_id,
          });
        }
      });
      uow.audit({
        actor_type: reviewer ? "principal" : "service",
        actor_id: actor.principal_id,
        action,
        entity_type: "account_link_review_case",
        entity_id: after.review_case_id,
        correlation_id: correlationId,
        metadata: {
          ...metadata,
          from_status: before.status,
          to_status: after.status,
          system: after.system,
        },
      });
    });
  }
}

/** The channel bases a case may rest on; exported so the HTTP layer validates once. */
export const REVIEW_CHANNEL_BASES = ACCOUNT_LINK_BASES;
