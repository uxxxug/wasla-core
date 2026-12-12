import { AUTHENTICATED } from "../../platform/http/authentication.js";
import { objectBody } from "../../platform/http/body.js";
import { natural } from "../../platform/http/retry.js";
import type { Router } from "../../platform/http/router.js";
import {
  AccountLinkReviewService,
  REVIEW_STATUSES,
  type ReviewStatus,
} from "./account-link-review.js";
import { currentPrincipal } from "./http.js";
import type { AuthenticatedPrincipal } from "./service.js";

/**
 * The account-link review API (ADR 0031).
 *
 * Two audiences, one resource. A product reads its own case — it learns the
 * status and the decision, never another product's conflict, and a case that is
 * not its own answers the same 404 as one that does not exist. A reviewer sees
 * the queue and moves a case through its states. No route here links or unlinks
 * anything: a decision is a finding, and changing a link remains the product's
 * explicit, audited call to the account-link API.
 */
export function registerAccountLinkReviewRoutes(
  router: Router<AuthenticatedPrincipal>,
  reviews: AccountLinkReviewService,
): void {
  router.get(
    "/v1/account-link-review-cases",
    [
      { name: "status", kind: "text", required: false },
      { name: "limit", kind: "limit", default: 50, min: 1, max: 200 },
    ],
    AUTHENTICATED,
    async (ctx) => {
      const status = ctx.selection.text("status") as ReviewStatus | undefined;
      const limit = ctx.selection.number("limit");
      const cases = await reviews.listCases(currentPrincipal(ctx), status, limit);
      return { status: 200, body: { cases: cases.map((c) => reviews.view(c)) } };
    },
  );

  router.get(
    "/v1/account-link-review-cases/:review_case_id",
    [],
    AUTHENTICATED,
    async (ctx) => {
      const reviewCase = await reviews.getCase(currentPrincipal(ctx), ctx.params["review_case_id"]!);
      return { status: 200, body: reviews.view(reviewCase) };
    },
  );

  router.post(
    "/v1/account-link-review-cases/:review_case_id/assign",
    objectBody({ name: "reviewer_principal_id", kind: "text", required: true }),
    AUTHENTICATED,
    natural(
      "assigning a case is idempotent for the same reviewer: a repeat finds the case already in that reviewer's hands and returns it unchanged",
    ),
    async (ctx) => {
      const reviewCase = await reviews.assign(
        currentPrincipal(ctx),
        ctx.params["review_case_id"]!,
        ctx.input.requiredText("reviewer_principal_id"),
        ctx.correlation_id,
      );
      return { status: 200, body: reviews.view(reviewCase) };
    },
  );

  router.post(
    "/v1/account-link-review-cases/:review_case_id/information-request",
    objectBody({ name: "reason", kind: "text", required: true }),
    AUTHENTICATED,
    natural(
      "a repeat request for information finds the case already awaiting information and returns it unchanged, so the reviewer's note is recorded once",
    ),
    async (ctx) => {
      const reviewCase = await reviews.requestInformation(
        currentPrincipal(ctx),
        ctx.params["review_case_id"]!,
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: reviews.view(reviewCase) };
    },
  );

  router.post(
    "/v1/account-link-review-cases/:review_case_id/information-response",
    objectBody({ name: "reason", kind: "text", required: true }),
    AUTHENTICATED,
    natural(
      "a repeat response finds the case back in review and returns it unchanged, so information is marked received once",
    ),
    async (ctx) => {
      const reviewCase = await reviews.provideInformation(
        currentPrincipal(ctx),
        ctx.params["review_case_id"]!,
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: reviews.view(reviewCase) };
    },
  );

  router.post(
    "/v1/account-link-review-cases/:review_case_id/decision",
    objectBody(
      { name: "decision", kind: "enum", values: ["upheld", "dismissed"], required: true },
      { name: "reason", kind: "text", required: true },
    ),
    AUTHENTICATED,
    natural(
      "a decision applies once: a repeat finds the case already resolved with that decision and returns it, and a conflicting second decision is refused",
    ),
    async (ctx) => {
      const reviewCase = await reviews.decide(
        currentPrincipal(ctx),
        ctx.params["review_case_id"]!,
        ctx.input.requiredText("decision") as "upheld" | "dismissed",
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: reviews.view(reviewCase) };
    },
  );

  router.post(
    "/v1/account-link-review-cases/:review_case_id/appeal",
    objectBody({ name: "reason", kind: "text", required: true }),
    AUTHENTICATED,
    natural(
      "an appeal reopens a resolved case once: a repeat finds it already reopened and returns it unchanged",
    ),
    async (ctx) => {
      const reviewCase = await reviews.appeal(
        currentPrincipal(ctx),
        ctx.params["review_case_id"]!,
        ctx.input.requiredText("reason"),
        ctx.correlation_id,
      );
      return { status: 200, body: reviews.view(reviewCase) };
    },
  );
}

/** The statuses the queue accepts, re-exported so a test can walk them all. */
export const REVIEW_QUEUE_STATUSES = REVIEW_STATUSES;
