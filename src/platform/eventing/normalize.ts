/**
 * Inbound event normalisation (milestone 6).
 *
 * Four stages, deliberately named apart because conflating them is how a system
 * ends up with each consumer inventing its own reading of the same event:
 *
 * 1. **raw** — whatever arrived: a JSON body at the ingress edge, or a `payload`
 *    column written months ago by a producer version nobody runs any more.
 * 2. **validated envelope** — the transport-level fields are present and
 *    well-typed (`isValidEnvelope`). Says nothing about the payload.
 * 3. **canonical event** — this file. The event type is one CORE has a consumer
 *    for, the version is one CORE knows how to read, the payload has been
 *    checked field by field and reduced to the single shape the current code
 *    expects, and the two timestamps that matter are separated: `occurred_at` is
 *    the producer's claim, `received_at` is CORE's own durable fact.
 * 4. **consumer-specific effect** — what a handler does with it. Not here, and
 *    never mixed in here: normalisation is pure, so replaying it a thousand
 *    times over historical rows costs nothing and changes nothing.
 *
 * The rule this file exists to enforce: **a consumer never interprets a version
 * again.** Before it, all four inbound handlers repeated `event.version !== 1`
 * and their own partial payload checks, which meant the answer to "can CORE read
 * this event?" was spread across four methods and disagreed with the published
 * contract in at least one place (`move.job.rejected` was accepted without the
 * `rejected_at` the contract requires). Now the question has exactly one
 * answer, and it lives next to the contracts it implements.
 *
 * What this file must never do is guess. An event it cannot read is refused with
 * a reason a person can act on — never defaulted, never coerced, never dropped.
 * A guessed payload is worse than a refused one: the refusal stops, the guess
 * settles money.
 */
import { invalid } from "../errors.js";
import { isId } from "../ids.js";
import type { EventEnvelope } from "./envelope.js";
import { isValidEnvelope } from "./envelope.js";

/**
 * The inbound payload shapes, as the current code understands them.
 *
 * They live here rather than in the consuming module because they are the
 * *contract's* shapes, not the domain's: `contracts/events/*.schema.json` is
 * the published definition and this is its executable twin. A module that
 * consumes an inbound event imports the canonical type from here, so there is
 * one place to change when a contract gains a version.
 */
export interface MarketOrderCreatedPayload {
  order_id: string;
  organization_id: string;
  requested_service: string;
  /** Optional CORE money hold created by MARKET before submitting the order. */
  payment_authorization_id: string | null;
}

/**
 * A person MOVE already knows, offered to CORE so the same person is one
 * identity across the three systems (ADR 0339 I1).
 *
 * `legacy_id` is MOVE's own key and is opaque here: CORE stores it beside
 * `source_system` and never joins on it. `wasla_code` is a live `WSL-` code
 * MOVE issued — CORE validates it and records it, and deliberately does not
 * mint a replacement, because a code a person already gave to others must
 * survive the link unchanged.
 */
export interface MoveIdentityLinkedPayload {
  legacy_id: string;
  channel_type: "telegram" | "phone" | "email" | "web" | "partner_api";
  external_id: string;
  display_name: string | null;
  wasla_code: string | null;
  linked_at: string;
}

export interface NotificationRequestedPayload {
  request_id: string;
  organization_id: string;
  recipient_identity_id: string;
  channel: "telegram" | "email" | "phone";
  template_key: "order_confirmed" | "order_ready";
  data: Record<string, string | number | boolean>;
  requested_at: string;
}

export interface MoveJobAcceptedPayload {
  fulfillment_id: string;
  job_id: string;
  accepted_at: string;
}

export interface MoveJobRejectedPayload {
  fulfillment_id: string;
  reason: string;
  rejected_at: string;
}

/**
 * A rating MARKET collected, without the review it came from (ADR 0015).
 *
 * There is no text field, and there is not going to be one: review content
 * belongs to MARKET, and a copy in CORE would be a second place to moderate,
 * redact and honour a deletion request from. `review_reference` is MARKET's own
 * identifier for the review, opaque to CORE and used only as the exactly-once
 * key, so CORE can refuse a duplicate without knowing what was written.
 */
export interface MarketReviewRatedPayload {
  review_reference: string;
  organization_id: string;
  subject_type: "identity" | "organization";
  subject_id: string;
  rating: number;
  rated_at: string;
}

/** MARKET withdrawing a rating it previously reported. */
export interface MarketReviewRetractedPayload {
  review_reference: string;
  organization_id: string;
  reason: string;
  retracted_at: string;
}

/** Trust's verification vocabulary, as published in its v1 schema. */
export const TRUST_VERIFICATION_LEVELS = ["none", "contact_verified", "identity_verified", "provider_verified"] as const;
export type TrustVerificationLevel = (typeof TRUST_VERIFICATION_LEVELS)[number];

export interface TrustVerificationChangedPayload {
  /** The Trust account. Trust's own id, never a CORE identity id. */
  account_id: string;
  previous_level: TrustVerificationLevel;
  level: TrustVerificationLevel;
  cause: { case_id: string; kind: "account" | "identity" | "provider"; action: "approve" | "revoke" | "expire" };
  changed_at: string;
  /** Always false: a verification level grants nothing (owner decision). */
  grants_permissions: false;
}

export interface MoveJobCompletedPayload {
  fulfillment_id: string;
  job_id: string;
  outcome: "completed" | "failed";
  completed_at: string;
}

/**
 * MOVE PRO reporting that a payment provider captured money (W-7,
 * DEP-CORE-002). The provider is the source of truth for the money; MOVE PRO
 * relays the provider's confirmation and CORE owns the ledger.
 */
export interface MoveProviderCapturedPayload {
  payment_id: string;
  provider: ProviderName;
  provider_reference: string;
  amount_minor: number;
  currency: string;
  purpose: "driver_subscription";
  business_reference: string;
  city_id: string;
  captured_at: string;
}

/** MOVE PRO reporting a provider refund of a capture it reported earlier. */
export interface MoveProviderRefundedPayload {
  refund_id: string;
  payment_id: string;
  provider: ProviderName;
  provider_refund_reference: string;
  amount_minor: number;
  currency: string;
  reason: string;
  refunded_at: string;
}

/** The payment providers MOVE PRO integrates; the vocabulary of both schemas. */
export const PROVIDER_NAMES = ["tap", "moyasar"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/**
 * A normalised event, ready to be handed to a consumer or reasoned about by an
 * operator.
 *
 * `envelope` is kept verbatim and is what actually reaches the bus: consumers
 * subscribe to envelopes, and re-serialising a normalised copy would risk
 * changing an `event_id` or an `occurred_at` that other systems have already
 * recorded. The canonical fields alongside it are what CORE reasons *about*.
 */
export interface CanonicalEvent<P = unknown> {
  event_id: string;
  event_type: string;
  version: number;
  producer: string;
  /** The producer's claim about when the fact happened. Not a CORE clock. */
  occurred_at: string;
  /**
   * When CORE accepted the event. CORE's own clock, and therefore the only one
   * of the two that can order events from different producers — see
   * `docs/replay.md` for why replay orders by this and not by `occurred_at`.
   */
  received_at: string;
  correlation_id: string;
  causation_id: string | null;
  entity_type: string;
  entity_id: string;
  /**
   * Tenant scope, and `null` when the event does not carry one.
   *
   * `null` is a fact, not a gap to be filled. `market.order.created` names its
   * organization; the three `move.*` events name only an opaque fulfillment
   * reference, so CORE cannot know the tenant from the envelope alone. Guessing
   * it — by looking up the fulfillment and assuming the answer applies — is the
   * silent mislinking B-23 exists to prevent, so tenant-scoped replay refuses
   * these events instead of including them on a hunch.
   */
  organization_id: string | null;
  payload: P;
  envelope: EventEnvelope;
}

/** Why an event could not be normalised. Stable strings: operators grep these. */
export type NormalizationRejection =
  | "envelope_malformed"
  | "unknown_event_type"
  | "unsupported_version"
  | "payload_malformed";

export type NormalizationResult =
  | { ok: true; event: CanonicalEvent }
  | { ok: false; rejection: NormalizationRejection; detail: string };

/** Thrown by a payload normaliser; carries no value from the input. */
class PayloadError extends Error {}

function fail(detail: string): never {
  throw new PayloadError(detail);
}

function requiredString(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${field} must be a non-empty string`);
  }
  return value as string;
}

/** A string the schema bounds by length; longer is refused, never truncated. */
function boundedString(payload: Record<string, unknown>, field: string, max: number): string {
  const value = requiredString(payload, field);
  if (value.length > max) fail(`${field} must be at most ${max} characters`);
  return value;
}

/** A positive integer amount in minor units, safe to add without rounding. */
function requiredAmount(payload: Record<string, unknown>, field: string): number {
  const value = payload[field];
  if (!Number.isSafeInteger(value) || (value as number) < 1) fail(`${field} must be a positive integer`);
  return value as number;
}

function requiredCurrency(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) fail(`${field} must be a three-letter upper-case ISO 4217 code`);
  return value as string;
}

function requiredProvider(payload: Record<string, unknown>, field: string): ProviderName {
  const value = payload[field];
  if (typeof value !== "string" || !(PROVIDER_NAMES as readonly string[]).includes(value)) {
    fail(`${field} must be one of ${PROVIDER_NAMES.join(", ")}`);
  }
  return value as ProviderName;
}

function requiredId(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (!isId(value)) fail(`${field} must be a UUID`);
  return value as string;
}

/**
 * A timestamp that must be readable as an instant.
 *
 * Normalised to ISO-8601 UTC so two producers that both wrote a valid but
 * differently formatted timestamp become one comparable value. An unparseable
 * one is refused: a date CORE cannot read is not a date it may invent.
 */
function requiredInstant(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string") fail(`${field} must be a timestamp string`);
  const parsed = new Date(value as string);
  if (Number.isNaN(parsed.getTime())) fail(`${field} is not a readable timestamp`);
  return parsed.toISOString();
}

/**
 * An optional field that historical rows may simply not have.
 *
 * This is the one real backwards-compatibility rule CORE has today, and it is
 * not hypothetical: `payment_authorization_id` was added to
 * `market.order.created` v1 after the type was already in use, additively. Rows
 * accepted before that carry no such key, and the canonical form of "no hold
 * was declared" is `null`. Absent and explicitly null therefore normalise to
 * the same value — while a *present but wrong* value is still refused, because
 * a malformed reference is a different fact from an absent one.
 */
function optionalReference(payload: Record<string, unknown>, field: string): string | null {
  if (!(field in payload)) return null;
  const value = payload[field];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${field} must be a non-empty string or null`);
  }
  return value as string;
}

/**
 * Refuses fields the contract does not declare.
 *
 * Every inbound schema is `additionalProperties: false`, so this is enforcement
 * of the published contract rather than a new rule. It matters for replay: an
 * unexpected key means the row was produced by something CORE does not
 * understand, and the safe reading of "I do not understand this" is to stop,
 * not to use the parts that look familiar. The offending key names are reported;
 * their values are not, because a payload may carry a person's data.
 */
function noExtraFields(payload: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(payload).filter((key) => !allowed.includes(key));
  if (extra.length > 0) fail(`unexpected field(s): ${extra.sort().join(", ")}`);
}

type PayloadNormalizer = (payload: Record<string, unknown>) => unknown;

interface TypeRules {
  /** Version → how to read that version's payload into the canonical shape. */
  versions: Readonly<Record<number, PayloadNormalizer>>;
  /** Tenant scope, read from the canonical payload. `null` when not carried. */
  tenant: (payload: unknown) => string | null;
}

/**
 * Which inbound events CORE can read, and how.
 *
 * One entry per published type, one normaliser per version of it. Today every
 * inbound type is at version 1 and there is no second version to migrate from —
 * so this holds exactly the rules that exist, and no speculative migration
 * machinery. What it does provide is the shape a second version slots into: add
 * `2: (p) => ...` next to `1`, and both old and new rows normalise to one
 * canonical payload without a single consumer learning that a version exists.
 */
const RULES: Readonly<Record<string, TypeRules>> = {
  "market.order.created": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "order_id",
          "organization_id",
          "requested_service",
          "payment_authorization_id",
        ]);
        const canonical: MarketOrderCreatedPayload = {
          // MARKET's own reference: opaque to CORE, so only "non-empty" is
          // checkable. `organization_id` is a CORE identifier being echoed
          // back, so it gets the full check.
          order_id: requiredString(payload, "order_id"),
          organization_id: requiredId(payload, "organization_id"),
          requested_service: requiredString(payload, "requested_service"),
          payment_authorization_id: optionalReference(payload, "payment_authorization_id"),
        };
        return canonical;
      },
    },
    tenant: (payload) => (payload as MarketOrderCreatedPayload).organization_id,
  },
  "market.review.rated": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "review_reference",
          "organization_id",
          "subject_type",
          "subject_id",
          "rating",
          "rated_at",
        ]);
        const subjectType = requiredString(payload, "subject_type");
        if (subjectType !== "identity" && subjectType !== "organization") {
          // The subject of a reputation signal is a CORE entity. A rating about
          // a MARKET or MOVE entity has nowhere to go in CORE and is refused
          // rather than attributed to something CORE does not own.
          fail(`subject_type must be "identity" or "organization"`);
        }
        const rating = payload["rating"];
        if (!Number.isInteger(rating) || (rating as number) < 1 || (rating as number) > 5) {
          // Bounds are the contract's, not a domain import: this file is the
          // executable twin of the published schema, and a normaliser that
          // reached into a module would make the boundary run the wrong way.
          fail("rating must be an integer between 1 and 5");
        }
        const canonical: MarketReviewRatedPayload = {
          review_reference: requiredString(payload, "review_reference"),
          organization_id: requiredId(payload, "organization_id"),
          subject_type: subjectType,
          subject_id: requiredId(payload, "subject_id"),
          rating: rating as number,
          rated_at: requiredInstant(payload, "rated_at"),
        };
        return canonical;
      },
    },
    tenant: (payload) => (payload as MarketReviewRatedPayload).organization_id,
  },
  "market.review.retracted": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "review_reference",
          "organization_id",
          "reason",
          "retracted_at",
        ]);
        const canonical: MarketReviewRetractedPayload = {
          review_reference: requiredString(payload, "review_reference"),
          organization_id: requiredId(payload, "organization_id"),
          // Required, not optional: a withdrawal nobody can explain is a
          // withdrawal nobody can review, and the schema refuses it too.
          reason: requiredString(payload, "reason"),
          retracted_at: requiredInstant(payload, "retracted_at"),
        };
        return canonical;
      },
    },
    tenant: (payload) => (payload as MarketReviewRetractedPayload).organization_id,
  },
  "move.identity.linked": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "legacy_id",
          "channel_type",
          "external_id",
          "display_name",
          "wasla_code",
          "linked_at",
        ]);
        const channel = requiredString(payload, "channel_type");
        // The channel vocabulary is CORE's (identity_link.channel_type), so an
        // unknown channel is refused here rather than by a CHECK constraint the
        // producer only discovers on insert.
        if (!["telegram", "phone", "email", "web", "partner_api"].includes(channel)) {
          fail("channel_type is not a CORE channel");
        }
        const displayName = payload["display_name"];
        if (displayName !== undefined && displayName !== null && typeof displayName !== "string") {
          fail("display_name must be a string or null");
        }
        const canonical: MoveIdentityLinkedPayload = {
          legacy_id: requiredString(payload, "legacy_id"),
          channel_type: channel as MoveIdentityLinkedPayload["channel_type"],
          external_id: requiredString(payload, "external_id"),
          display_name: typeof displayName === "string" ? displayName : null,
          // The code is validated as a Wasla ID by the consumer, not here: the
          // check-character algorithm is a domain rule of identity, and this
          // file is the executable twin of the published contract only. An
          // absent code is a real state (a person MOVE has not issued one to).
          wasla_code: optionalReference(payload, "wasla_code"),
          linked_at: requiredInstant(payload, "linked_at"),
        };
        return canonical;
      },
    },
    // A person is not tenant-scoped: an identity that belonged to one
    // organization would make the same person a different person elsewhere.
    tenant: () => null,
  },
  "market.notification.requested": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "request_id",
          "organization_id",
          "recipient_identity_id",
          "channel",
          "template_key",
          "data",
          "requested_at",
        ]);
        const channel = requiredString(payload, "channel");
        if (channel !== "telegram" && channel !== "email" && channel !== "phone") {
          fail(`channel must be one of telegram, email, phone`);
        }
        const templateKey = requiredString(payload, "template_key");
        if (templateKey !== "order_confirmed" && templateKey !== "order_ready") {
          fail(`template_key must be one of order_confirmed, order_ready`);
        }
        const rawData = payload.data;
        if (rawData === null || typeof rawData !== "object" || Array.isArray(rawData)) {
          fail("data must be an object of scalar facts");
        }
        const data: Record<string, string | number | boolean> = {};
        for (const [key, value] of Object.entries(rawData as Record<string, unknown>)) {
          if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) fail("data keys must be lower-case identifiers");
          if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
            fail("data values must be strings, numbers or booleans");
          }
          if (typeof value === "string" && value.length > 500) fail("data string values are too long");
          data[key] = value as string | number | boolean;
        }
        const canonical: NotificationRequestedPayload = {
          request_id: requiredString(payload, "request_id"),
          organization_id: requiredId(payload, "organization_id"),
          recipient_identity_id: requiredId(payload, "recipient_identity_id"),
          channel,
          template_key: templateKey,
          data,
          requested_at: requiredInstant(payload, "requested_at"),
        };
        return canonical;
      },
    },
    tenant: (payload) => (payload as NotificationRequestedPayload).organization_id,
  },
  "move.job.accepted": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, ["fulfillment_id", "job_id", "accepted_at"]);
        const canonical: MoveJobAcceptedPayload = {
          fulfillment_id: requiredId(payload, "fulfillment_id"),
          job_id: requiredString(payload, "job_id"),
          accepted_at: requiredInstant(payload, "accepted_at"),
        };
        return canonical;
      },
    },
    tenant: () => null,
  },
  "move.job.rejected": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, ["fulfillment_id", "reason", "rejected_at"]);
        const canonical: MoveJobRejectedPayload = {
          fulfillment_id: requiredId(payload, "fulfillment_id"),
          reason: requiredString(payload, "reason"),
          rejected_at: requiredInstant(payload, "rejected_at"),
        };
        return canonical;
      },
    },
    tenant: () => null,
  },
  "move.job.completed": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, ["fulfillment_id", "job_id", "outcome", "completed_at"]);
        const outcome = requiredString(payload, "outcome");
        if (outcome !== "completed" && outcome !== "failed") {
          fail(`outcome must be "completed" or "failed"`);
        }
        const canonical: MoveJobCompletedPayload = {
          fulfillment_id: requiredId(payload, "fulfillment_id"),
          job_id: requiredString(payload, "job_id"),
          outcome,
          completed_at: requiredInstant(payload, "completed_at"),
        };
        return canonical;
      },
    },
    tenant: () => null,
  },
  "move.payment.provider_captured": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "payment_id",
          "provider",
          "provider_reference",
          "amount_minor",
          "currency",
          "purpose",
          "business_reference",
          "city_id",
          "captured_at",
        ]);
        if (payload["purpose"] !== "driver_subscription") fail(`purpose must be "driver_subscription"`);
        const canonical: MoveProviderCapturedPayload = {
          payment_id: requiredId(payload, "payment_id"),
          provider: requiredProvider(payload, "provider"),
          provider_reference: boundedString(payload, "provider_reference", 200),
          amount_minor: requiredAmount(payload, "amount_minor"),
          currency: requiredCurrency(payload, "currency"),
          purpose: "driver_subscription",
          business_reference: boundedString(payload, "business_reference", 200),
          city_id: boundedString(payload, "city_id", 100),
          captured_at: requiredInstant(payload, "captured_at"),
        };
        return canonical;
      },
    },
    // A driver subscription is not an organization's money, so there is no
    // tenant to scope it to.
    tenant: () => null,
  },
  "move.payment.provider_refunded": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, [
          "refund_id",
          "payment_id",
          "provider",
          "provider_refund_reference",
          "amount_minor",
          "currency",
          "reason",
          "refunded_at",
        ]);
        const canonical: MoveProviderRefundedPayload = {
          refund_id: requiredId(payload, "refund_id"),
          payment_id: requiredId(payload, "payment_id"),
          provider: requiredProvider(payload, "provider"),
          provider_refund_reference: boundedString(payload, "provider_refund_reference", 200),
          amount_minor: requiredAmount(payload, "amount_minor"),
          currency: requiredCurrency(payload, "currency"),
          reason: boundedString(payload, "reason", 500),
          refunded_at: requiredInstant(payload, "refunded_at"),
        };
        return canonical;
      },
    },
    tenant: () => null,
  },
  "trust.verification.changed": {
    versions: {
      1: (payload) => {
        noExtraFields(payload, ["account_id", "previous_level", "level", "cause", "changed_at", "grants_permissions"]);
        // The one field that matters most is the one most tempting to relax: a
        // level is a statement of what was verified and grants nothing anywhere.
        // Anything but the literal false is a different contract and is refused.
        if (payload["grants_permissions"] !== false) fail("grants_permissions must be false");
        const level = (field: string): TrustVerificationLevel => {
          const value = payload[field];
          if (typeof value !== "string" || !(TRUST_VERIFICATION_LEVELS as readonly string[]).includes(value)) {
            fail(`${field} must be one of ${TRUST_VERIFICATION_LEVELS.join(", ")}`);
          }
          return value as TrustVerificationLevel;
        };
        const rawCause = payload["cause"];
        if (typeof rawCause !== "object" || rawCause === null || Array.isArray(rawCause)) fail("cause must be an object");
        const cause = rawCause as Record<string, unknown>;
        const extra = Object.keys(cause).filter((key) => !["case_id", "kind", "action"].includes(key));
        if (extra.length > 0) fail(`unexpected field(s) in cause: ${extra.sort().join(", ")}`);
        const kind = cause["kind"];
        if (kind !== "account" && kind !== "identity" && kind !== "provider") fail(`cause.kind must be account, identity or provider`);
        const action = cause["action"];
        if (action !== "approve" && action !== "revoke" && action !== "expire") fail(`cause.action must be approve, revoke or expire`);
        if (!isId(cause["case_id"])) fail("cause.case_id must be a UUID");
        const canonical: TrustVerificationChangedPayload = {
          account_id: requiredId(payload, "account_id"),
          previous_level: level("previous_level"),
          level: level("level"),
          cause: {
            case_id: cause["case_id"] as string,
            kind: kind as TrustVerificationChangedPayload["cause"]["kind"],
            action: action as TrustVerificationChangedPayload["cause"]["action"],
          },
          changed_at: requiredInstant(payload, "changed_at"),
          grants_permissions: false,
        };
        return canonical;
      },
    },
    // A Trust account belongs to no CORE organization.
    tenant: () => null,
  },
};

/** The inbound types CORE has a consumer for. Derived, never a second list. */
export function normalizableEventTypes(): readonly string[] {
  return Object.keys(RULES);
}

/** The versions CORE can read for a type, for an operator-facing message. */
export function supportedVersions(eventType: string): readonly number[] {
  const rules = RULES[eventType];
  return rules ? Object.keys(rules.versions).map(Number).sort((a, b) => a - b) : [];
}

/**
 * raw + when CORE received it → canonical, or a reason it cannot be one.
 *
 * Pure and total: it never throws, never writes, never reads a clock. Replay
 * classifies thousands of historical rows with it before touching anything, and
 * a classification step that could itself fail or mutate would make dry-run
 * meaningless.
 */
export function normalize(raw: unknown, receivedAt: string): NormalizationResult {
  if (!isValidEnvelope(raw)) {
    return { ok: false, rejection: "envelope_malformed", detail: "envelope is not well-formed" };
  }
  const envelope = raw as EventEnvelope;
  const rules = RULES[envelope.event_type];
  if (!rules) {
    return {
      ok: false,
      rejection: "unknown_event_type",
      detail: `no consumer for event type ${envelope.event_type}`,
    };
  }
  const normalizer = rules.versions[envelope.version];
  if (!normalizer) {
    // Explicit, and it names what CORE *can* read. A version CORE does not know
    // is the one case where guessing is most tempting and most dangerous: the
    // fields it recognises may mean something different in the version it does
    // not.
    return {
      ok: false,
      rejection: "unsupported_version",
      detail:
        `${envelope.event_type} version ${envelope.version} is not supported ` +
        `(supported: ${supportedVersions(envelope.event_type).join(", ")})`,
    };
  }
  if (typeof envelope.payload !== "object" || envelope.payload === null || Array.isArray(envelope.payload)) {
    return { ok: false, rejection: "payload_malformed", detail: "payload must be an object" };
  }
  let payload: unknown;
  try {
    payload = normalizer(envelope.payload as Record<string, unknown>);
  } catch (error) {
    if (error instanceof PayloadError) {
      return { ok: false, rejection: "payload_malformed", detail: error.message };
    }
    throw error;
  }
  const occurredAt = new Date(envelope.occurred_at);
  if (Number.isNaN(occurredAt.getTime())) {
    return { ok: false, rejection: "envelope_malformed", detail: "occurred_at is not a readable timestamp" };
  }
  return {
    ok: true,
    event: {
      event_id: envelope.event_id,
      event_type: envelope.event_type,
      version: envelope.version,
      producer: envelope.producer,
      occurred_at: occurredAt.toISOString(),
      received_at: receivedAt,
      correlation_id: envelope.correlation_id,
      causation_id: envelope.causation_id,
      entity_type: envelope.entity_type,
      entity_id: envelope.entity_id,
      organization_id: rules.tenant(payload),
      payload,
      envelope,
    },
  };
}

/**
 * The ingress form: normalise or refuse the request.
 *
 * Ingress used to record any structurally valid envelope and let the payload be
 * discovered as unreadable four failed attempts later, by which time the
 * producer had long been told the event was accepted and the row was `dead`.
 * Validating at the edge means a producer learns immediately, from the response
 * to the request it can still fix.
 */
export function normalizeOrThrow(raw: unknown, receivedAt: string): CanonicalEvent {
  const result = normalize(raw, receivedAt);
  if (result.ok) return result.event;
  throw invalid(result.detail, { rejection: result.rejection });
}

/**
 * The consumer form: the canonical payload of an event already on the bus.
 *
 * A handler states the type it subscribed to and gets a payload it can trust.
 * The version check that used to sit in every handler is this call, so there is
 * one implementation of "can CORE read this" instead of four that drift.
 */
export function canonicalPayload<P>(event: EventEnvelope, expectedType: string): P {
  if (event.event_type !== expectedType) {
    throw invalid(`expected ${expectedType}, received ${event.event_type}`);
  }
  // `received_at` is irrelevant to a payload read, and a handler does not know
  // it; the envelope's own timestamp keeps the value well-formed without
  // pretending to be a receipt time.
  const result = normalize(event, event.occurred_at);
  if (!result.ok) throw invalid(result.detail, { rejection: result.rejection });
  return result.event.payload as P;
}
