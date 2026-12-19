/**
 * The schema's `CHECK` constraints, restated once, for the reference backend.
 *
 * Every port has two implementations and the suite runs against both. That is
 * only evidence if a row Postgres refuses is also refused in memory — otherwise
 * a green reference-store run certifies a bug instead of catching it, which is
 * the failure B-12 names. The uniqueness cycle closed that for uniqueness. This
 * file closes it for the 100 `CHECK` constraints the schema declares.
 *
 * Restated **once**, in a table, rather than sprinkled through the stores:
 * twenty-odd closed vocabularies written out at each write site would be twenty
 * copies of one truth, and the copies would drift. A store calls `assertRow`
 * and gets every rule for its table.
 *
 * The rules are not derived from the live schema, because the point of the
 * reference backend is to run with no database. They are kept honest three ways
 * instead: `tests/check-parity.test.ts` probes each rule against both backends,
 * the same file fails when the schema declares a `CHECK` no case covers, and the
 * vocabularies here are asserted equal to the domain unions in both directions
 * at typecheck time, so drift is a compile error rather than a silent gap.
 */

import { assertColumns } from "./column-shapes.js";
import { assertReferences, registryFor } from "./reference-keys.js";
import { assertTransition } from "./transition-rules.js";

/** A row as its table sees it. Dotted paths reach into a nested record. */
export type Row = Readonly<Record<string, unknown>>;

export interface CheckRule {
  /** The constraint name in the schema. Quoted verbatim in the refusal. */
  readonly constraint: string;
  /**
   * The columns the rule reads, as paths.
   *
   * Declared so `assertRow` can refuse a row that lacks one instead of reading
   * `undefined` and silently passing: a column renamed in the domain would
   * otherwise disable its rule with nothing failing.
   */
  readonly fields: readonly string[];
  readonly holds: (row: Row) => boolean;
}

function at(row: Row, path: string): unknown {
  if (!path.includes(".")) return row[path];
  let current: unknown = row;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function has(row: Row, path: string): boolean {
  if (!path.includes(".")) return path in row;
  const parts = path.split(".");
  let current: unknown = row;
  for (const part of parts.slice(0, -1)) {
    if (typeof current !== "object" || current === null) return false;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "object" && current !== null && parts.at(-1)! in current;
}

const isNull = (value: unknown): boolean => value === null || value === undefined;

/** `column = ANY (ARRAY[...])` — a closed vocabulary. */
function vocabulary(field: string, allowed: readonly string[], constraint: string): CheckRule {
  return {
    constraint,
    fields: [field],
    holds: (row) => allowed.includes(String(at(row, field))),
  };
}

/** `column ~ '...'` — a format the database refuses to store anything else in. */
function format(field: string, pattern: RegExp, constraint: string): CheckRule {
  return {
    constraint,
    fields: [field],
    holds: (row) => {
      const value = at(row, field);
      return isNull(value) || pattern.test(String(value));
    },
  };
}

/** `column <> ''` — null is allowed where the column is nullable. */
function notEmpty(field: string, constraint: string): CheckRule {
  return {
    constraint,
    fields: [field],
    holds: (row) => {
      const value = at(row, field);
      return isNull(value) || String(value) !== "";
    },
  };
}

/**
 * `length(trim(column)) > 0` — stricter than `<> ''`, and a different rule.
 *
 * A separate helper rather than a flag on `notEmpty` because the schema writes
 * both forms and means both: `principal.service_name <> ''` accepts a space,
 * `length(trim(plan_grant.feature_key)) > 0` does not. One helper covering both
 * would have to pick, and picking would make one of the two restatements wrong.
 */
function present(field: string, constraint: string): CheckRule {
  return {
    constraint,
    fields: [field],
    holds: (row) => {
      const value = at(row, field);
      return isNull(value) || String(value).trim().length > 0;
    },
  };
}

function numeric(
  field: string,
  constraint: string,
  ok: (value: number) => boolean,
  nullable = false,
): CheckRule {
  return {
    constraint,
    fields: [field],
    holds: (row) => {
      const value = at(row, field);
      if (isNull(value)) return nullable;
      return typeof value === "number" && Number.isFinite(value) && ok(value);
    },
  };
}

function rule(
  constraint: string,
  fields: readonly string[],
  holds: (row: Row) => boolean,
): CheckRule {
  return { constraint, fields, holds };
}

/**
 * Closed vocabularies, once each.
 *
 * These are the runtime half of a union that TypeScript only enforces at compile
 * time. A status arriving in an HTTP body or an external event payload is a
 * `string` until something checks it, and until this file existed nothing did on
 * the reference backend.
 */
export const VOCABULARIES = {
  actor_type: ["principal", "system", "service"],
  geo_status: ["active", "inactive"],
  import_outcome: ["applied", "unchanged", "refused"],
  identity_status: ["active", "suspended", "merged"],
  organization_status: ["active", "suspended"],
  channel_type: ["telegram", "phone", "email", "web", "partner_api"],
  notification_channel: ["telegram", "email", "phone"],
  notification_status: ["pending", "processing", "accepted", "delivered", "failed"],
  outbox_status: ["pending", "published", "dead"],
  inbound_status: ["pending", "processed", "dead"],
  delivery_status: ["pending", "delivered", "dead"],
  wallet_owner_type: ["identity", "organization"],
  wallet_status: ["active", "frozen", "closed"],
  authorization_status: ["authorized", "captured", "partially_captured", "voided"],
  ledger_kind: ["credit", "capture", "refund", "provider_capture", "provider_refund"],
  fulfillment_status: ["coordinating", "dispatched", "completed", "failed", "cancelled"],
  settlement_state: ["none", "held", "captured", "partially_captured", "released", "unsettled"],
  plan_status: ["draft", "active", "retired"],
  billing_interval: ["day", "week", "month", "year"],
  subscription_owner_type: ["identity", "organization"],
  subscription_status: ["active", "past_due", "cancelled", "expired"],
  period_status: ["pending", "settled", "uncollectible", "voided"],
  reputation_kind: [
    "service_rating",
    "completion",
    "cancellation",
    "dispute",
    "compliment",
    "complaint",
  ],
  reputation_subject_type: ["identity", "organization"],
  account_system: ["wasla-market", "wasla-move", "wasla-trust"],
  account_link_basis: ["telegram", "phone", "email"],
  account_link_status: ["active", "unlinked"],
  finance_book: ["market", "move_pro", "trust"],
  finance_account_kind: [
    "collected",
    "payable",
    "pending",
    "fees",
    "tax",
    "commission",
    "subscription_revenue",
    "refunds",
    "discounts",
    "disputes",
    "clearing",
    "provider_payable",
  ],
  finance_journal_kind: ["posting", "reversal"],
  finance_document_kind: [
    "invoice",
    "payment",
    "refund",
    "dispute_opened",
    "dispute_won",
    "dispute_lost",
    "settlement",
    "payout",
  ],
  payment_provider: ["tap", "moyasar"],
  finance_provider_event_outcome: ["applied", "ignored"],
} as const satisfies Record<string, readonly string[]>;

/**
 * The rate limiter's two closed vocabularies.
 *
 * Kept here rather than in `VOCABULARIES` above because that table's entries are
 * each tied to a domain union by a compile-time equality assertion, and these
 * two unions live in `platform/http`, which this file must not import from to
 * stay within ADR 0017's layering. Exported instead, and held to the schema by
 * `tests/runtime-table-parity.test.ts`, which reads the two `CHECK` expressions
 * out of `pg_constraint` and compares their vocabularies with these arrays —
 * so drift in either direction fails rather than silently widening what the
 * reference limiter accepts.
 */
export const RATE_LIMIT_VOCABULARIES = {
  subject_kind: ["credential", "network"],
  rate_class: ["ingress_events", "write", "read", "unmatched"],
} as const satisfies Record<string, readonly string[]>;

const CURRENCY = /^[A-Z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;
/** The code columns of migration 0029, character for character. */
const SOURCE_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
/** IANA `Area/Location`; a fixed offset such as `UTC+3` is not a zone. */
const TIME_ZONE = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CALENDAR_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
/** `identity_public_handle_wasla_code_check`, character for character. */
const PUBLIC_HANDLE_SHAPE = /^WSL-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]$/;

/**
 * Every rule, by table, named exactly as the schema names it.
 *
 * Constraints already restated inside a store — the money ceilings, the
 * subscription timestamp couplings, the reputation shape rules — are not
 * repeated here; `tests/check-parity.test.ts` probes those in place, so both
 * paths are measured and neither is duplicated.
 */
/**
 * `btrim(column) <> ''` — Postgres' `btrim` with no characters removes spaces
 * only, so a tab or a newline is content to it. Restated exactly rather than
 * with `String.prototype.trim`, which would refuse what the database stores.
 */
const blankForBtrim = (value: unknown): boolean => String(value).replace(/^ +| +$/g, "") === "";

function btrimPresent(field: string, constraint: string, nullable: boolean): CheckRule {
  return rule(constraint, [field], (row) => {
    const value = at(row, field);
    if (isNull(value)) return nullable;
    return !blankForBtrim(value);
  });
}

/** A `bigint` column judged as a `bigint`: `numeric` reads only JavaScript numbers. */
function int8(field: string, constraint: string, ok: (value: bigint) => boolean): CheckRule {
  return rule(constraint, [field], (row) => {
    const value = at(row, field);
    return typeof value === "bigint" && ok(value);
  });
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const FINANCE_ACCOUNT_CODE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

export const ROW_RULES = {
  audit_entry: [vocabulary("actor_type", VOCABULARIES.actor_type, "audit_entry_actor_type_check")],
  country: [
    format("country_code", COUNTRY, "country_country_code_check"),
    format("default_currency", CURRENCY, "country_default_currency_check"),
    vocabulary("status", VOCABULARIES.geo_status, "country_status_check"),
    // Migration 0029: bilingual names, locale and zone. A present value is real.
    present("name_en", "country_name_en_check"),
    format("default_locale", LOCALE, "country_default_locale_check"),
    format("default_timezone", TIME_ZONE, "country_default_timezone_check"),
  ],
  region: [
    vocabulary("status", VOCABULARIES.geo_status, "region_status_check"),
    present("name_en", "region_name_en_check"),
  ],
  city: [
    present("name_en", "city_name_en_check"),
    format("city_code", SOURCE_CODE, "city_code_check"),
    present("coordinate_source", "city_coordinate_source_check"),
    numeric("latitude", "city_latitude_check", (v) => v >= -90 && v <= 90),
    numeric("longitude", "city_longitude_check", (v) => v >= -180 && v <= 180),
    vocabulary("status", VOCABULARIES.geo_status, "city_status_check"),
  ],
  service_area: [
    numeric("centre_latitude", "service_area_centre_latitude_check", (v) => v >= -90 && v <= 90),
    numeric("centre_longitude", "service_area_centre_longitude_check", (v) => v >= -180 && v <= 180),
    // 500km, so an area cannot silently mean a country.
    numeric("radius_metres", "service_area_radius_metres_check", (v) => v > 0 && v <= 500_000),
    vocabulary("status", VOCABULARIES.geo_status, "service_area_status_check"),
    present("name_en", "service_area_name_en_check"),
  ],
  district: [
    format("code", SOURCE_CODE, "district_code_check"),
    present("name", "district_name_check"),
    present("name_en", "district_name_en_check"),
    vocabulary("status", VOCABULARIES.geo_status, "district_status_check"),
    // Migration 0031: no point, or a whole one from a named source.
    rule("district_coordinates_check", ["latitude", "longitude", "coordinate_source"], (row) => {
      const latitude = at(row, "latitude");
      const longitude = at(row, "longitude");
      const source = at(row, "coordinate_source");
      if (isNull(latitude) && isNull(longitude) && isNull(source)) return true;
      if (isNull(latitude) || isNull(longitude) || isNull(source)) return false;
      if (typeof latitude !== "number" || typeof longitude !== "number") return false;
      return (
        latitude >= -90 && latitude <= 90 &&
        longitude >= -180 && longitude <= 180 &&
        !(latitude === 0 && longitude === 0) &&
        !blankForBtrim(source)
      );
    }),
  ],
  governorate: [
    format("code", SOURCE_CODE, "governorate_code_check"),
    present("name", "governorate_name_check"),
    present("name_en", "governorate_name_en_check"),
    vocabulary("status", VOCABULARIES.geo_status, "governorate_status_check"),
  ],
  // The provenance ledger (migration 0029): every import attempt, named.
  geography_import: [
    present("dataset", "geography_import_dataset_check"),
    present("dataset_version", "geography_import_dataset_version_check"),
    present("source", "geography_import_source_check"),
    present("source_edition", "geography_import_source_edition_check"),
    format("retrieved_on", CALENDAR_DATE, "geography_import_retrieved_on_check"),
    format("content_sha256", SHA256, "geography_import_content_sha256_check"),
    vocabulary("outcome", VOCABULARIES.import_outcome, "geography_import_outcome_check"),
  ],
  identity: [
    vocabulary("status", VOCABULARIES.identity_status, "identity_status_check"),
    // A merged identity without a survivor is a dead end: reads that follow the
    // merge chain would stop at a row that says "not me" and names no one else.
    rule(
      "identity_merged_requires_canonical",
      ["status", "canonical_identity_id"],
      (row) => at(row, "status") !== "merged" || !isNull(at(row, "canonical_identity_id")),
    ),
  ],
  identity_link: [
    vocabulary("channel_type", VOCABULARIES.channel_type, "identity_link_channel_type_check"),
  ],
  // Migration 0026 (ADR 0027). `account_link_unlinked_presence` couples the
  // status to its timestamp, so an "unlinked" link always says when.
  account_link: [
    vocabulary("system", VOCABULARIES.account_system, "account_link_system_check"),
    present("account_id", "account_link_account_id_check"),
    vocabulary("basis_channel_type", VOCABULARIES.account_link_basis, "account_link_basis_channel_check"),
    present("basis_external_id", "account_link_basis_external_id_check"),
    vocabulary("status", VOCABULARIES.account_link_status, "account_link_status_check"),
    {
      constraint: "account_link_unlinked_presence",
      fields: ["status", "unlinked_at"],
      holds: (row) => (at(row, "status") === "unlinked") === !isNull(at(row, "unlinked_at")),
    },
  ],
  account_link_review_case: [
    vocabulary("system", VOCABULARIES.account_system, "account_link_review_system_check"),
    present("account_id", "account_link_review_account_check"),
    vocabulary(
      "conflict_kind",
      ["account_linked_elsewhere", "identity_linked_elsewhere", "verified_channel_inactive"],
      "account_link_review_conflict_check",
    ),
    vocabulary("channel_type", VOCABULARIES.account_link_basis, "account_link_review_channel_check"),
    present("channel_external_id", "account_link_review_external_check"),
    vocabulary(
      "status",
      ["open", "in_review", "awaiting_information", "resolved_upheld", "resolved_dismissed", "reopened"],
      "account_link_review_status_check",
    ),
    {
      constraint: "account_link_review_decision_check",
      fields: ["decision"],
      holds: (row) => {
        const value = at(row, "decision");
        return isNull(value) || value === "upheld" || value === "dismissed";
      },
    },
    {
      constraint: "account_link_review_resolved_presence",
      fields: ["status", "resolved_at", "decision", "resolved_by_principal_id"],
      holds: (row) => {
        const resolved = at(row, "status") === "resolved_upheld" || at(row, "status") === "resolved_dismissed";
        // One-way: a reopened case keeps the decision it appeals.
        if (!resolved) return true;
        return (
          !isNull(at(row, "resolved_at")) && !isNull(at(row, "decision")) && !isNull(at(row, "resolved_by_principal_id"))
        );
      },
    },
    {
      constraint: "account_link_review_decision_matches_status",
      fields: ["status", "decision"],
      holds: (row) => {
        const status = at(row, "status");
        const decision = at(row, "decision");
        if (status === "resolved_upheld") return decision === "upheld";
        if (status === "resolved_dismissed") return decision === "dismissed";
        return true;
      },
    },
    {
      constraint: "account_link_review_assignment_check",
      fields: ["status", "assigned_reviewer_principal_id"],
      holds: (row) => {
        const status = at(row, "status");
        if (status !== "in_review" && status !== "awaiting_information") return true;
        return !isNull(at(row, "assigned_reviewer_principal_id"));
      },
    },
  ],
  identity_public_handle: [
    // The stored shape of a Wasla ID. The check character is the domain's to
    // verify (`public-handle.ts`); the schema constrains the shape only, and
    // so does this rule, so the two backends refuse the same rows.
    format("wasla_code", PUBLIC_HANDLE_SHAPE, "identity_public_handle_wasla_code_check"),
    numeric("qr_token_version", "identity_public_handle_qr_token_version_check", (v) => v >= 1),
  ],
  principal: [notEmpty("service_name", "principal_service_name_check")],
  membership: [
    rule(
      "membership_roles_check",
      ["roles"],
      (row) => Array.isArray(at(row, "roles")) && (at(row, "roles") as unknown[]).length >= 1,
    ),
    // Migration 0036 (B-42): a version starts at 1, and an expiry is after the grant.
    numeric("version", "membership_version_check", (v) => v >= 1),
    rule("membership_expires_after_created_check", ["expires_at", "created_at"], (row) => {
      const expires = at(row, "expires_at");
      if (isNull(expires)) return true;
      return Date.parse(String(expires)) > Date.parse(String(at(row, "created_at")));
    }),
  ],
  organization: [
    vocabulary("status", VOCABULARIES.organization_status, "organization_status_check"),
  ],
  wallet: [
    format("currency", CURRENCY, "wallet_currency_check"),
    vocabulary("owner_type", VOCABULARIES.wallet_owner_type, "wallet_owner_type_check"),
    vocabulary("status", VOCABULARIES.wallet_status, "wallet_status_check"),
  ],
  payment_authorization: [
    // A hold for nothing is not consent to anything.
    numeric("amount_minor", "payment_authorization_amount_minor_check", (v) => v > 0),
    format("currency", CURRENCY, "payment_authorization_currency_check"),
    vocabulary("status", VOCABULARIES.authorization_status, "payment_authorization_status_check"),
  ],
  ledger_transaction: [vocabulary("kind", VOCABULARIES.ledger_kind, "ledger_transaction_kind_check")],
  ledger_entry: [
    // A zero entry is not a movement; it is a row that makes a balanced
    // transaction look like it did something.
    numeric("amount_minor", "ledger_entry_amount_minor_check", (v) => v !== 0),
    format("currency", CURRENCY, "ledger_entry_currency_check"),
  ],
  fulfillment: [
    vocabulary("status", VOCABULARIES.fulfillment_status, "fulfillment_status_check"),
    vocabulary(
      "settlement_state",
      VOCABULARIES.settlement_state,
      "fulfillment_settlement_state_check",
    ),
    // Coordination status and money state are one fact told twice, so the schema
    // pins the pairs that can coexist: work still being arranged cannot have
    // money already taken, and finished work cannot still be holding it.
    rule(
      "fulfillment_settlement_alignment_check",
      ["status", "settlement_state"],
      (row) => {
        const status = String(at(row, "status"));
        const settlement = String(at(row, "settlement_state"));
        const allowed: Record<string, readonly string[]> = {
          coordinating: ["none", "held"],
          dispatched: ["none", "held"],
          completed: ["none", "captured", "partially_captured", "unsettled"],
          failed: ["none", "released", "partially_captured", "unsettled"],
          cancelled: ["none", "released", "partially_captured", "unsettled"],
        };
        return (allowed[status] ?? []).includes(settlement);
      },
    ),
    rule(
      "fulfillment_execution_after_cancellation_check",
      ["executed_after_cancellation_at", "executed_after_cancellation_job_reference"],
      (row) =>
        isNull(at(row, "executed_after_cancellation_at")) ===
        isNull(at(row, "executed_after_cancellation_job_reference")),
    ),
    rule(
      "fulfillment_execution_after_cancellation_status_check",
      ["executed_after_cancellation_at", "status"],
      (row) =>
        isNull(at(row, "executed_after_cancellation_at")) || at(row, "status") === "cancelled",
    ),
  ],
  outbox: [
    vocabulary("status", VOCABULARIES.outbox_status, "outbox_status_check"),
    numeric("event.version", "outbox_version_check", (v) => v >= 1),
    numeric("reclaims", "outbox_reclaims_check", (v) => v >= 0),
    // A claim is only meaningful on work still to do, and a fencing token
    // without a claim would authorise an acknowledgement nobody is holding.
    rule(
      "outbox_claim_check",
      ["claimed_at", "status"],
      (row) => isNull(at(row, "claimed_at")) || at(row, "status") === "pending",
    ),
    rule(
      "outbox_claim_token_check",
      ["claim_token", "claimed_at"],
      (row) => isNull(at(row, "claim_token")) || !isNull(at(row, "claimed_at")),
    ),
  ],
  inbound_event: [
    vocabulary("status", VOCABULARIES.inbound_status, "inbound_event_status_check"),
    numeric("event.version", "inbound_event_version_check", (v) => v >= 1),
    numeric("reclaims", "inbound_event_reclaims_check", (v) => v >= 0),
    rule(
      "inbound_event_claim_check",
      ["claimed_at", "status"],
      (row) => isNull(at(row, "claimed_at")) || at(row, "status") === "pending",
    ),
    rule(
      "inbound_event_claim_token_check",
      ["claim_token", "claimed_at"],
      (row) => isNull(at(row, "claim_token")) || !isNull(at(row, "claimed_at")),
    ),
  ],
  event_subscription: [
    notEmpty("endpoint_url", "event_subscription_endpoint_url_check"),
    notEmpty("signing_secret", "event_subscription_signing_secret_check"),
  ],
  event_delivery: [
    vocabulary("status", VOCABULARIES.delivery_status, "event_delivery_status_check"),
    numeric("reclaims", "event_delivery_reclaims_check", (v) => v >= 0),
    rule(
      "event_delivery_claim_check",
      ["claimed_at", "status"],
      (row) => isNull(at(row, "claimed_at")) || at(row, "status") === "pending",
    ),
    rule(
      "event_delivery_claim_token_check",
      ["claim_token", "claimed_at"],
      (row) => isNull(at(row, "claim_token")) || !isNull(at(row, "claimed_at")),
    ),
    // Delivered means a timestamp, and a timestamp means delivered. An
    // equivalence, not an implication, so neither half can drift alone.
    rule(
      "event_delivery_delivered_at_check",
      ["status", "delivered_at"],
      (row) => (at(row, "status") === "delivered") === !isNull(at(row, "delivered_at")),
    ),
  ],
  notification_recipient: [
    vocabulary("channel", VOCABULARIES.notification_channel, "notification_recipient_channel_check"),
    // CORE notifies about CORE's events. A subscription to someone else's
    // event type would never match anything and would misreport why.
    rule("notification_recipient_event_type_check", ["event_type"], (row) =>
      String(at(row, "event_type")).startsWith("core."),
    ),
  ],
  notification: [
    vocabulary("channel", VOCABULARIES.notification_channel, "notification_channel_check"),
    vocabulary("status", VOCABULARIES.notification_status, "notification_status_check"),
    notEmpty("address", "notification_address_check"),
    notEmpty("body", "notification_body_check"),
    // Only a failed message may lack an address: everything else was, or is
    // about to be, sent somewhere.
    rule(
      "notification_address_when_failed_check",
      ["address", "status"],
      (row) => !isNull(at(row, "address")) || at(row, "status") === "failed",
    ),
    rule(
      "notification_claim_check",
      ["status", "claim_token"],
      (row) => (at(row, "status") === "processing") === !isNull(at(row, "claim_token")),
    ),
    rule("notification_accepted_check", ["status", "accepted_at"], (row) => {
      const accepted = at(row, "status") === "accepted" || at(row, "status") === "delivered";
      return accepted === !isNull(at(row, "accepted_at"));
    }),
    rule(
      "notification_delivered_check",
      ["status", "delivered_at"],
      (row) => (at(row, "status") === "delivered") === !isNull(at(row, "delivered_at")),
    ),
    rule(
      "notification_failed_check",
      ["status", "failed_at"],
      (row) => (at(row, "status") === "failed") === !isNull(at(row, "failed_at")),
    ),
  ],
  plan: [
    vocabulary("status", VOCABULARIES.plan_status, "plan_status_check"),
    vocabulary("billing_interval", VOCABULARIES.billing_interval, "plan_interval_check"),
  ],
  subscription: [
    vocabulary("owner_type", VOCABULARIES.subscription_owner_type, "subscription_owner_type_check"),
    vocabulary("status", VOCABULARIES.subscription_status, "subscription_status_check"),
  ],
  subscription_period: [
    vocabulary("status", VOCABULARIES.period_status, "subscription_period_status_check"),
  ],
  plan_grant: [
    present("feature_key", "plan_grant_feature_key_present"),
    numeric("limit_value", "plan_grant_limit_non_negative", (v) => v >= 0, true),
  ],
  usage_record: [
    present("feature_key", "usage_record_feature_key_present"),
    // Zero usage is not usage; a row saying nothing happened still bills as a
    // row that did.
    numeric("quantity", "usage_record_quantity_positive", (v) => v > 0),
    present("usage_reference", "usage_record_reference_present"),
  ],
  /**
   * No `CHECK` in the schema, and an entry here anyway.
   *
   * `ROW_RULES` is the set of tables a reference store writes through `putRow`,
   * and `putRow` is now also where foreign keys are enforced. `session` has one
   * — `session_principal_id_fkey` — so it has to be writable through this path;
   * an empty rule list is the honest way to say the table has no `CHECK` rather
   * than that nobody looked.
   */
  session: [],
  /**
   * No `CHECK` constraints — the table is a claim ledger whose only rule is its
   * primary key. It is here so `putRow` will accept it at all, which is what
   * brings the column gate (and with it the `uuid` on `event_id`) to a table
   * five parity cycles never reached. See `tests/runtime-table-parity.test.ts`.
   */
  inbox: [],
  /**
   * Three rules, and the first is the one that keeps a refusal out of the table.
   *
   * The router records an answer only after a `2xx`, because a caller whose
   * request was refused for being invalid has to be able to correct it and
   * send it again under the same key. That is a rule in code, and code is
   * where it would be lost: `idempotency_key_response_status_ck` is what makes
   * a recorded refusal impossible on both backends instead of unlikely on one.
   * Milestone 33 made it `NULL`-tolerant, because the row now exists before the
   * answer does — and added the third rule so that the tolerance cannot be
   * mistaken for permission to record an answer without a status.
   */
  idempotency_key: [
    numeric(
      "response_status",
      "idempotency_key_response_status_ck",
      (v) => v >= 200 && v < 300,
      // Nullable: a claimed row has done no work yet, so it has no status. What
      // stops that from being a hole is `idempotency_key_state_record_ck`
      // below, which ties the absence to exactly one state.
      true,
    ),
    vocabulary("state", ["claimed", "completed"], "idempotency_key_state_ck"),
    /**
     * A row is either a claim with no answer or an answer with no claim left to
     * make, and never anything in between.
     *
     * This is the rule that makes the nullability above honest. Without it a
     * `completed` row with no status would satisfy every other constraint on
     * the table, and a retry would be answered with an HTTP status of
     * `undefined` — a defect that would surface as a broken response rather
     * than as a refused write, in whichever caller retried first.
     */
    rule(
      "idempotency_key_state_record_ck",
      ["state", "response_status", "response_body", "completed_at"],
      (row) => {
        const state = at(row, "state");
        const status = at(row, "response_status");
        const body = at(row, "response_body");
        const completedAt = at(row, "completed_at");
        if (state === "claimed") {
          return isNull(status) && isNull(body) && isNull(completedAt);
        }
        if (state === "completed") return !isNull(status) && !isNull(completedAt);
        // An unknown state is `idempotency_key_state_ck`'s refusal to raise, not
        // this one's: two constraints quoting the same bad value would make the
        // reference backend report a different name than Postgres does, which
        // is what `tests/check-parity.test.ts` measures.
        return true;
      },
    ),
  ],
  rate_limit_counter: [
    vocabulary(
      "subject_kind",
      RATE_LIMIT_VOCABULARIES.subject_kind,
      "rate_limit_counter_subject_kind_ck",
    ),
    vocabulary("rate_class", RATE_LIMIT_VOCABULARIES.rate_class, "rate_limit_counter_rate_class_ck"),
    numeric("hits", "rate_limit_counter_hits_ck", (v) => v >= 0),
  ],
  reputation_signal: [
    vocabulary("signal_kind", VOCABULARIES.reputation_kind, "reputation_signal_kind_check"),
    vocabulary(
      "subject_type",
      VOCABULARIES.reputation_subject_type,
      "reputation_signal_subject_type_check",
    ),
  ],
  // ---- trust network (migration 0023) ------------------------------------
  trust_relationship: [
    vocabulary(
      "state",
      ["saved", "restricted", "blocked"],
      "trust_relationship_state_ck",
    ),
    rule(
      "trust_relationship_distinct_ck",
      ["owner_identity_id", "counterpart_identity_id"],
      (row) => at(row, "owner_identity_id") !== at(row, "counterpart_identity_id"),
    ),
  ],
  trust_circle: [
    rule("trust_circle_type_ck", ["circle_type"], (row) => at(row, "circle_type") === "personal_group"),
    rule("trust_circle_name_ck", ["name"], (row) => {
      const name = String(at(row, "name")).trim();
      // `length(btrim(name)) between 1 and 40` counts characters, not bytes and
      // not UTF-16 units: an Arabic circle name costs one per letter, which is
      // what the owner typing it would count too.
      const characters = Array.from(name).length;
      return characters >= 1 && characters <= 40;
    }),
  ],
  trust_circle_member: [
    vocabulary(
      "status",
      ["invited", "active"],
      "trust_circle_member_status_ck",
    ),
    vocabulary(
      "notification_policy",
      ["all", "important", "none"],
      "trust_circle_member_policy_ck",
    ),
    rule(
      "trust_circle_member_invitation_ck",
      ["status", "expires_at", "joined_at"],
      (row) => {
        const status = String(at(row, "status"));
        const expires = at(row, "expires_at");
        const joined = at(row, "joined_at");
        if (status === "invited") return !isNull(expires) && isNull(joined);
        if (status === "active") return isNull(expires) && !isNull(joined);
        // An unknown status is the vocabulary rule's refusal, not this one's:
        // two constraints quoting the same bad value would make the reference
        // backend name a different one than Postgres does.
        return true;
      },
    ),
    rule(
      "trust_circle_member_note_ck",
      ["note"],
      (row) => {
        const note = at(row, "note");
        return isNull(note) || Array.from(String(note)).length <= 140;
      },
    ),
  ],
  trust_consent_log: [
    rule("trust_consent_log_action_ck", ["action"], (row) => String(at(row, "action")).trim() !== ""),
  ],
  trust_endorsement: [
    rule(
      "trust_endorsement_distinct_ck",
      ["endorser_identity_id", "subject_identity_id"],
      (row) => at(row, "endorser_identity_id") !== at(row, "subject_identity_id"),
    ),
    rule(
      "trust_endorsement_answer_ck",
      ["subject_consented_at", "subject_revoked_at"],
      (row) => isNull(at(row, "subject_consented_at")) || isNull(at(row, "subject_revoked_at")),
    ),
  ],
  // ---- finance books (migration 0030, ADR 0029) ---------------------------
  finance_account: [
    vocabulary("book", VOCABULARIES.finance_book, "finance_account_book_check"),
    vocabulary("kind", VOCABULARIES.finance_account_kind, "finance_account_kind_check"),
    format("code", FINANCE_ACCOUNT_CODE, "finance_account_code_check"),
    format("currency", CURRENCY, "finance_account_currency_check"),
  ],
  finance_journal: [
    vocabulary("book", VOCABULARIES.finance_book, "finance_journal_book_check"),
    format("currency", CURRENCY, "finance_journal_currency_check"),
    vocabulary("kind", VOCABULARIES.finance_journal_kind, "finance_journal_kind_check"),
    rule("finance_journal_idempotency_key_check", ["idempotency_key"], (row) => {
      const key = String(at(row, "idempotency_key"));
      // `length` counts characters, not UTF-16 units.
      return !blankForBtrim(key) && Array.from(key).length <= 200;
    }),
    format("request_sha256", SHA256_HEX, "finance_journal_request_sha256_check"),
    btrimPresent("source_reference", "finance_journal_source_reference_check", false),
    btrimPresent("settlement_reference", "finance_journal_settlement_reference_check", true),
    btrimPresent("reason", "finance_journal_reason_check", true),
    numeric("line_count", "finance_journal_line_count_check", (v) => Number.isInteger(v) && v >= 2),
    int8("sequence", "finance_journal_sequence_check", (v) => v >= 1n),
    format("previous_hash", SHA256_HEX, "finance_journal_previous_hash_check"),
    format("hash", SHA256_HEX, "finance_journal_hash_check"),
    rule(
      "finance_journal_reversal_shape_check",
      ["kind", "reverses_journal_id", "reason"],
      (row) => {
        const reversal = at(row, "kind") === "reversal";
        return reversal === !isNull(at(row, "reverses_journal_id")) && reversal === !isNull(at(row, "reason"));
      },
    ),
    rule(
      "finance_journal_genesis_check",
      ["sequence", "previous_journal_id"],
      (row) => (at(row, "sequence") === 1n) === isNull(at(row, "previous_journal_id")),
    ),
  ],
  // ---- finance documents (migration 0032, ADR 0029) -----------------------
  finance_document: [
    vocabulary("book", VOCABULARIES.finance_book, "finance_document_book_check"),
    vocabulary("kind", VOCABULARIES.finance_document_kind, "finance_document_kind_check"),
    format("currency", CURRENCY, "finance_document_currency_check"),
    int8("amount_minor", "finance_document_amount_minor_check", (v) => v > 0n),
    rule("finance_document_idempotency_key_check", ["idempotency_key"], (row) => {
      const key = String(at(row, "idempotency_key"));
      return !blankForBtrim(key) && Array.from(key).length <= 200;
    }),
    format("request_sha256", SHA256_HEX, "finance_document_request_sha256_check"),
    btrimPresent("source_reference", "finance_document_source_reference_check", false),
    rule("finance_document_unwound_minor_check", ["unwound_minor"], (row) => {
      const value = at(row, "unwound_minor");
      return isNull(value) || (typeof value === "bigint" && value > 0n);
    }),
    rule(
      "finance_document_provider_check",
      ["provider"],
      (row) => isNull(at(row, "provider")) || VOCABULARIES.payment_provider.includes(String(at(row, "provider")) as never),
    ),
    btrimPresent("provider_reference", "finance_document_provider_reference_check", true),
    rule("finance_document_detail_check", ["detail"], (row) => {
      const value = at(row, "detail");
      return typeof value === "object" && value !== null && !Array.isArray(value);
    }),
    rule("finance_document_related_check", ["kind", "related_document_id"], (row) => {
      const kind = String(at(row, "kind"));
      const related = !isNull(at(row, "related_document_id"));
      if (["refund", "dispute_opened", "dispute_won", "dispute_lost"].includes(kind)) return related;
      if (kind === "payment") return true;
      return !related;
    }),
    rule("finance_document_unwind_check", ["kind", "follows_document_id", "unwound_minor"], (row) => {
      const unwind = ["refund", "dispute_lost"].includes(String(at(row, "kind")));
      const follows = !isNull(at(row, "follows_document_id"));
      return unwind === follows && follows === !isNull(at(row, "unwound_minor"));
    }),
    rule(
      "finance_document_resolution_check",
      ["kind", "resolves_document_id"],
      (row) =>
        ["dispute_won", "dispute_lost"].includes(String(at(row, "kind"))) === !isNull(at(row, "resolves_document_id")),
    ),
    rule(
      "finance_document_journal_check",
      ["kind", "journal_id"],
      (row) => (at(row, "kind") === "invoice") === isNull(at(row, "journal_id")),
    ),
    rule(
      "finance_document_provider_pair_check",
      ["provider", "provider_reference"],
      (row) => isNull(at(row, "provider")) === isNull(at(row, "provider_reference")),
    ),
  ],
  finance_provider_event: [
    vocabulary("book", VOCABULARIES.finance_book, "finance_provider_event_book_check"),
    vocabulary("provider", VOCABULARIES.payment_provider, "finance_provider_event_provider_check"),
    rule("finance_provider_event_provider_event_id_check", ["provider_event_id"], (row) => {
      const id = String(at(row, "provider_event_id"));
      return !blankForBtrim(id) && Array.from(id).length <= 200;
    }),
    format("payload_sha256", SHA256_HEX, "finance_provider_event_payload_sha256_check"),
    btrimPresent("provider_reference", "finance_provider_event_provider_reference_check", true),
    btrimPresent("verified_status", "finance_provider_event_verified_status_check", true),
    vocabulary("outcome", VOCABULARIES.finance_provider_event_outcome, "finance_provider_event_outcome_check"),
  ],
  finance_journal_line: [
    numeric("line_no", "finance_journal_line_line_no_check", (v) => Number.isInteger(v) && v >= 1),
    int8("amount_minor", "finance_journal_line_amount_minor_check", (v) => v !== 0n),
  ],
} as const satisfies Record<string, readonly CheckRule[]>;

export type RuledTable = keyof typeof ROW_RULES;

/** Every constraint this file enforces, for the coverage check in the tests. */
export function ruledConstraints(): readonly string[] {
  return Object.values(ROW_RULES as Record<string, readonly CheckRule[]>).flatMap((rules) =>
    rules.map((r) => r.constraint),
  );
}

/**
 * Refuses a row the database would refuse, quoting the rule that refuses it.
 *
 * Synchronous by construction: a reference store runs on one thread, so a check
 * and the write it guards are atomic only while no `await` separates them. Call
 * it immediately before the write.
 */
export function assertRow(table: RuledTable, row: Row): void {
  for (const check of ROW_RULES[table] as readonly CheckRule[]) {
    for (const field of check.fields) {
      if (!has(row, field)) {
        // Not a constraint violation: the rule cannot be evaluated at all. Loud
        // on purpose, because the alternative is a rule that reads `undefined`,
        // passes, and enforces nothing after a column is renamed.
        throw new Error(
          `row rule "${check.constraint}" reads "${field}", which relation "${table}" no longer has`,
        );
      }
    }
    if (!check.holds(row)) {
      throw new Error(
        `new row for relation "${table}" violates check constraint "${check.constraint}"`,
      );
    }
  }
}

/**
 * Writes a row into a reference-store map, refusing what the database refuses.
 *
 * The stores keep rows in `Map`s, and a `Map.set` accepts anything. Routing
 * every write through here is what makes the rules above unavoidable rather
 * than advisory: a new transition added to a store cannot forget to check,
 * because the only way it stores a row is this function.
 */
export function putRow<T>(table: RuledTable, map: Map<string, T>, key: string, row: T): void {
  // The column before the value in it: Postgres raises a not-null or a type
  // error before it evaluates a `CHECK` on the same column, so a refusal
  // ordered the other way would quote a constraint name for a row the database
  // would have rejected before reaching it.
  assertColumns(table, row as unknown as Record<string, unknown>);
  assertRow(table, row as unknown as Row);
  // Foreign keys read another table, so they need the bundle the map belongs to
  // rather than the row alone. Looked up from the map instead of passed in, so
  // that adding referential enforcement changed no call site: every existing
  // write got it, including the ones written before this cycle existed.
  assertReferences(table, row as unknown as Row, registryFor(map));
  // Triggers judge the transition, so they need the row this one replaces as
  // well as the row itself, and they run after the immediate families above:
  // Postgres refuses a missing parent or a failed CHECK before a `BEFORE`
  // trigger's body ever runs, and a refusal ordered the other way would quote
  // the wrong constraint for the same write.
  assertTransition(
    table,
    map.get(key) as unknown as Row | undefined,
    row as unknown as Row,
    registryFor(map),
  );
  map.set(key, row);
}
