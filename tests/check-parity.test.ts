/**
 * Every `CHECK` constraint in the schema, probed against both backends (B-12).
 *
 * The uniqueness cycle closed the same gap for uniqueness rules and left this
 * one open: the schema declares a hundred `CHECK` constraints, and until this
 * cycle the reference store restated thirty-one of them. The other sixty-nine
 * were enforced by Postgres alone, so a dual-backend test could store a status
 * no reader understands, a currency that is not a currency, a claim token with
 * no claim, or a delivered notification with no delivery time — and pass. A
 * green in-memory run then certified rows production would have refused, which
 * is exactly the defect B-12 names.
 *
 * Each case takes a row the live schema accepts, breaks **one** field, and
 * asserts two things on both backends:
 *
 *   1. **The write is refused.** Acceptance by either backend fails the case.
 *   2. **The refusal names the constraint.** Not merely "invalid": the schema's
 *      own name, so a reference-store stack trace and a production stack trace
 *      read the same, and a store cannot pass by refusing the row for an
 *      unrelated reason.
 *
 * Where breaking one field unavoidably breaks a second constraint that reads it
 * — an unknown `fulfillment.status` also falsifies the coupling between status
 * and settlement state — the case lists that constraint in `alsoViolates` and
 * either name is accepted. Postgres does not promise which of two violated
 * constraints it reports, so demanding one would be asserting an implementation
 * detail rather than the rule.
 *
 * Twelve constraints are recorded as unprobeable rather than probed, each with
 * the reason: no port lets a caller name the value, so no test can construct the
 * violating row through the ports the application uses. They are listed in
 * `UNPROBEABLE`, the coverage gate counts them, and the ones whose columns exist
 * in the reference rows are still declared in `ROW_RULES` — enforced on every
 * internal transition even though a caller cannot reach them.
 *
 * The gate on the file is `covers every check constraint the live schema
 * declares`: it reads `pg_constraint` and fails when a `CHECK` has neither a
 * case nor a recorded reason. A migration adding one cannot ship without
 * measuring parity for it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FixedClock } from "../src/platform/clock.js";
import { makeEvent } from "../src/platform/eventing/envelope.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { ruledConstraints } from "../src/platform/persistence/row-rules.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import {
  auditEntry,
  authorization,
  circle,
  circleMember,
  consentEntry,
  endorsement,
  relationship,
  city,
  country,
  district,
  geographyImport,
  governorate,
  delivery,
  eventSubscription,
  fulfillment,
  identity,
  publicHandle,
  LATER,
  notification,
  NOW,
  period,
  plan,
  refuse,
  region,
  seedEvent,
  seedGeography,
  seedOrganization,
  seedPrincipal,
  seedRecipient,
  seedSubscription,
  serviceArea,
  signal,
  subscription,
  transaction,
  wallet,
  accountLink,
  reviewCase,
  type Verdict,
  financeAccount,
  financeJournal,
  postJournal,
  seedBooks,
  financeDocument,
  financeProviderEvent,
  insertDocument,
  insertProviderEvent,
} from "./support/rows.js";

const url = process.env.DATABASE_URL;

const TABLES = `finance_provider_event, finance_document, finance_journal_line, finance_journal, finance_account, reputation_signal, notification, notification_recipient, membership,
  session, principal, account_link_review_case, account_link, identity_link, identity_public_handle, identity, fulfillment, ledger_entry,
  ledger_transaction, payment_authorization, wallet, usage_record,
  subscription_period, subscription, plan_grant, plan, event_delivery,
  event_subscription, inbound_event, organization, outbox, inbox,
  idempotency_key, audit_entry, service_area, city, region,
  trust_endorsement, trust_consent_log, trust_circle_member, trust_circle, trust_relationship`;

/**
 * A row with one field replaced by a value its TypeScript type forbids.
 *
 * The cast is the point rather than a shortcut. A status or currency arriving in
 * an HTTP body or an external event payload is a `string` at runtime whatever
 * the domain type says, so these rows are reachable in production and the
 * database is what refuses them. Writing the probe without a cast would only
 * prove the compiler works.
 */
function broken<T>(row: T, changes: Record<string, unknown>): T {
  return { ...row, ...changes } as T;
}

interface CheckCase {
  /** The constraint name in the schema. */
  readonly constraint: string;
  /** What accepting this row would mean. */
  readonly what: string;
  /**
   * Constraints the same row unavoidably violates because they read the field
   * this case breaks. Either name counts as naming the rule.
   */
  readonly alsoViolates?: readonly string[];
  probe(store: Persistence): Promise<Verdict>;
}

/** A `CHECK` no port lets a caller violate, with the reason it cannot be probed. */
interface Unprobeable {
  readonly constraint: string;
  readonly why: string;
  /** Whether `ROW_RULES` still restates it for the store's own transitions. */
  readonly declared: boolean;
}

const UNPROBEABLE: readonly Unprobeable[] = [
  {
    constraint: "finance_journal_previous_hash_check",
    why: "the BEFORE INSERT trigger finance_journal_chain refuses every previous_hash that is not the zero hash (genesis) or the predecessor's stored hash, and Postgres runs BEFORE row triggers ahead of CHECK constraints, so a malformed value is always refused by the trigger first and never reaches this CHECK; the chain refusal itself is probed in tests/trigger-parity.test.ts",
    declared: true,
  },
  {
    constraint: "idempotency_key_state_ck",
    why: "the state is the store's own: `claim` writes 'claimed' and `complete` writes 'completed', and no caller supplies one — the same reason the outbox and inbound-event status checks are here",
    declared: true,
  },
  {
    constraint: "idempotency_key_state_record_ck",
    why: "no port call can ask for the rows it forbids. A completed row with no status is unreachable because `complete` takes the status as an argument and stamps completed_at itself; a claimed row carrying an answer is unreachable because `claim` writes the three answer columns as null in the same statement that creates the row. It is declared all the same, because the nullability milestone 33 had to add to response_status is only safe while this holds",
    declared: true,
  },
  {
    constraint: "outbox_status_check",
    why: "`append` takes an envelope, never a status: the store sets 'pending' and only its own transitions change it",
    declared: true,
  },
  {
    constraint: "outbox_claim_check",
    why: "claims are stamped by `claimDue` and cleared by acknowledgement; no caller supplies claimed_at",
    declared: true,
  },
  {
    constraint: "outbox_claim_token_check",
    why: "the fencing token is minted by `claimDue`; no caller supplies one",
    declared: true,
  },
  {
    constraint: "outbox_reclaims_check",
    why: "the reclaim count is incremented by recovery alone; no caller supplies it",
    declared: true,
  },
  {
    constraint: "inbound_event_status_check",
    why: "`accept` takes an envelope; the status is the store's, set to 'pending' and moved only by acknowledgement",
    declared: true,
  },
  {
    constraint: "inbound_event_claim_check",
    why: "claims are stamped by `claimDue`; no caller supplies claimed_at",
    declared: true,
  },
  {
    constraint: "inbound_event_claim_token_check",
    why: "the fencing token is minted by `claimDue`; no caller supplies one",
    declared: true,
  },
  {
    constraint: "inbound_event_reclaims_check",
    why: "the reclaim count is incremented by recovery alone; no caller supplies it",
    declared: true,
  },
  {
    constraint: "inbound_event_processed_at_check",
    why: "processed_at is a Postgres column with no field in the reference record: the reference store answers 'processed' from the status it holds, so there is no second value that can disagree with it",
    declared: false,
  },
  {
    constraint: "rate_limit_counter_hits_ck",
    // Rewritten in milestone 19. The old reason was "there is no row and no
    // caller-supplied count"; the first half stopped being true when the
    // reference limiter started writing rows, so the exemption is now the
    // narrower claim that survives: the count is still not caller-supplied. It
    // is `declared: true` now, so the rule runs on the store's own writes and
    // the gate below checks it is restated in `ROW_RULES`.
    why: "hits is incremented by the limiter from zero and reaches no caller's hand; the rule is declared and runs on the store's own row, but no caller can express a negative count to probe it with",
    declared: true,
  },
];

const CASES: readonly CheckCase[] = [
  // ---- finance books (migration 0030) ------------------------------------
  ...(
    [
      ["finance_account_book_check", "an account in a book ADR 0029 does not define", { book: "ledger" }],
      ["finance_account_kind_check", "an account of a kind no report can classify", { kind: "cash" }],
      ["finance_account_code_check", "an account code that is not a stable lower-case key", { code: "Market Fees" }],
      ["finance_account_currency_check", "an account in a currency that is not ISO 4217", { currency: "sar" }],
    ] as const
  ).map(([constraint, what, change]): CheckCase => ({
    constraint,
    what,
    async probe(store) {
      return refuse(() => store.books.insertAccount(broken(financeAccount(), change), NO_SCOPE));
    },
  })),
  ...(
    [
      ["finance_journal_book_check", "a journal in a book ADR 0029 does not define", { book: "ledger" }, []],
      ["finance_journal_currency_check", "a journal in a currency that is not ISO 4217", { currency: "sar" }, []],
      ["finance_journal_kind_check", "a journal that is neither a posting nor a reversal", { kind: "edit" }, []],
      ["finance_journal_idempotency_key_check", "a journal no retry can be matched to", { idempotency_key: " " }, []],
      ["finance_journal_request_sha256_check", "a request digest that is not a SHA-256", { request_sha256: "XYZ" }, []],
      ["finance_journal_source_reference_check", "money moved for no stated reason", { source_reference: " " }, []],
      ["finance_journal_settlement_reference_check", "a settlement reference that names nothing", { settlement_reference: " " }, []],
      ["finance_journal_reason_check", "a blank reason", { reason: " " }, ["finance_journal_reversal_shape_check"]],
      ["finance_journal_line_count_check", "a journal of one line, which cannot balance", { line_count: 1 }, []],
      ["finance_journal_sequence_check", "a journal before the start of its book", { sequence: 0n }, ["finance_journal_genesis_check"]],
      ["finance_journal_hash_check", "a journal whose digest is not a SHA-256", { hash: "XYZ" }, []],
      [
        "finance_journal_reversal_shape_check",
        "a reversal that names no journal it reverses",
        { kind: "reversal", reverses_journal_id: null, reason: "parity" },
        [],
      ],
      [
        "finance_journal_genesis_check",
        "a journal past the start of its book that chains to nothing",
        { sequence: 2n },
        [],
      ],
    ] as const
  ).map(([constraint, what, change, also]): CheckCase => ({
    constraint,
    what,
    alsoViolates: also,
    async probe(store) {
      const accounts = await seedBooks(store);
      const posted = await financeJournal(store, accounts);
      return refuse(() => postJournal(store, { ...posted, journal: broken(posted.journal, change) }));
    },
  })),
  {
    constraint: "finance_journal_line_line_no_check",
    what: "a line numbered before the first",
    async probe(store) {
      const accounts = await seedBooks(store);
      const posted = await financeJournal(store, accounts, {}, undefined, { line_no: 0 });
      return refuse(() => postJournal(store, posted));
    },
  },
  {
    constraint: "finance_journal_line_amount_minor_check",
    what: "a line that moves nothing",
    async probe(store) {
      const accounts = await seedBooks(store);
      const posted = await financeJournal(store, accounts, {}, [
        [accounts[0].account_id, 0n],
        [accounts[1].account_id, 0n],
      ]);
      return refuse(() => postJournal(store, posted));
    },
  },
  // ---- finance documents (migration 0032) --------------------------------
  // Every probe starts from a valid invoice row. A related, followed, resolved
  // or journal id that names nothing is fine here: the CHECK is evaluated
  // before the foreign key, and the agreement trigger only judges rows it finds.
  ...(
    [
      ["finance_document_book_check", "a document in a book ADR 0029 does not define", { book: "ledger" }, []],
      ["finance_document_kind_check", "a document of a kind no report can classify", { kind: "edit" }, ["finance_document_journal_check"]],
      ["finance_document_currency_check", "a document in a currency that is not ISO 4217", { currency: "sar" }, []],
      ["finance_document_amount_minor_check", "a document for nothing", { amount_minor: 0n }, []],
      ["finance_document_idempotency_key_check", "a document no retry can be matched to", { idempotency_key: " " }, []],
      ["finance_document_request_sha256_check", "a request digest that is not a SHA-256", { request_sha256: "XYZ" }, []],
      ["finance_document_source_reference_check", "a document for no stated reason", { source_reference: " " }, []],
      ["finance_document_unwound_minor_check", "an unwind total of nothing", { unwound_minor: 0n }, ["finance_document_unwind_check"]],
      ["finance_document_provider_check", "a provider CORE has no adapter for", { provider: "stripe", provider_reference: "x" }, []],
      ["finance_document_provider_reference_check", "a provider reference that names nothing", { provider: "tap", provider_reference: " " }, []],
      ["finance_document_detail_check", "detail that is not an object", { detail: [] }, []],
      ["finance_document_related_check", "an invoice that relates to another document", { related_document_id: randomUUID() }, []],
      ["finance_document_unwind_check", "an invoice in a payment's unwind chain", { follows_document_id: randomUUID(), unwound_minor: 100n }, []],
      ["finance_document_resolution_check", "an invoice that resolves a dispute", { resolves_document_id: randomUUID() }, []],
      ["finance_document_journal_check", "an invoice that moved money", { journal_id: randomUUID() }, []],
      ["finance_document_provider_pair_check", "a provider without the object it names", { provider: "tap", provider_reference: null }, []],
    ] as const
  ).map(([constraint, what, change, also]): CheckCase => ({
    constraint,
    what,
    alsoViolates: also,
    async probe(store) {
      return refuse(() => insertDocument(store, broken(financeDocument(), change)));
    },
  })),
  ...(
    [
      ["finance_provider_event_book_check", "an event for a book ADR 0029 does not define", { book: "ledger" }],
      ["finance_provider_event_provider_check", "an event from a provider CORE has no adapter for", { provider: "stripe" }],
      ["finance_provider_event_provider_event_id_check", "an event no redelivery can be matched to", { provider_event_id: " " }],
      ["finance_provider_event_payload_sha256_check", "a payload digest that is not a SHA-256", { payload_sha256: "XYZ" }],
      ["finance_provider_event_provider_reference_check", "a provider reference that names nothing", { provider_reference: " " }],
      ["finance_provider_event_verified_status_check", "a blank verified status", { verified_status: " " }],
      ["finance_provider_event_outcome_check", "an outcome that is neither applied nor ignored", { outcome: "maybe" }],
    ] as const
  ).map(([constraint, what, change]): CheckCase => ({
    constraint,
    what,
    async probe(store) {
      return refuse(() => insertProviderEvent(store, broken(financeProviderEvent(), change)));
    },
  })),
  // ---- audit -------------------------------------------------------------
  {
    constraint: "audit_entry_actor_type_check",
    what: "an audit trail whose actor is a kind no reviewer can interpret",
    async probe(store) {
      return refuse(() => store.audit.record(broken(auditEntry(), { actor_type: "ghost" }), NO_SCOPE));
    },
  },

  // ---- rate limiting -----------------------------------------------------
  // Both of these were recorded as unprobeable until milestone 19, on the
  // grounds that the reference limiter kept a map key rather than a row. It
  // keeps a row now, so the claim is testable and is tested: these two run on
  // both backends like every other case in this file.
  {
    constraint: "rate_limit_counter_subject_kind_ck",
    what: "a rate-limit window for a subject kind no policy can price",
    async probe(store) {
      return refuse(() =>
        store.rateLimit.hit(
          { subject_kind: "ghost" as never, subject_hash: "h", rate_class: "read" },
          new Date("2026-01-01T00:00:00.000Z"),
        ),
      );
    },
  },
  {
    constraint: "rate_limit_counter_rate_class_ck",
    what: "a rate-limit window counted against a class no route belongs to",
    async probe(store) {
      return refuse(() =>
        store.rateLimit.hit(
          { subject_kind: "network", subject_hash: "h", rate_class: "ghost" as never },
          new Date("2026-01-01T00:00:00.000Z"),
        ),
      );
    },
  },

  // ---- retry records -----------------------------------------------------
  // Milestone 32. The rule the router relies on is "a refusal is never
  // recorded", and the router is where it is implemented; this case is what
  // makes it a property of the schema instead. Probed through the port a
  // caller's request actually reaches, because that is the path a future
  // change would break: the store is asked to record a `400`, which is what
  // recording a refusal looks like from here.
  {
    constraint: "idempotency_key_response_status_ck",
    what: "a recorded refusal, which would answer a caller's corrected request with the old rejection",
    async probe(store) {
      // Two calls since milestone 33, because the row is now claimed before it
      // is completed: the claim is legitimate and the completion is what the
      // constraint has to refuse. Probed through the port a caller's request
      // actually reaches, because that is the path a future change would break.
      const lookup = {
        caller: "check-parity",
        key: "check-parity-refusal",
        method: "POST",
        scope: "/v1/organizations",
      };
      const claimed = await store.retry.claim({
        ...lookup,
        request_fingerprint: "f".repeat(64),
      });
      if (claimed.outcome !== "claimed") {
        throw new Error(`the probe could not claim: ${claimed.outcome}`);
      }
      return refuse(() =>
        store.retry.complete({
          ...lookup,
          claim_token: claimed.claim_token,
          response_status: 400,
          response_body: { error: { code: "invalid_request" } },
        }),
      );
    },
  },

  // ---- geography ---------------------------------------------------------
  {
    constraint: "country_country_code_check",
    what: "a country code that is not an ISO alpha-2 code, so joins on it silently miss",
    async probe(store) {
      return refuse(() =>
        store.geography.upsertCountry(broken(country(), { country_code: "sa" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "country_default_currency_check",
    what: "a default currency no money column would match",
    async probe(store) {
      return refuse(() =>
        store.geography.upsertCountry(broken(country(), { default_currency: "sar" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "country_status_check",
    what: "a country in a state nothing knows how to read",
    async probe(store) {
      return refuse(() =>
        store.geography.upsertCountry(broken(country(), { status: "provisional" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "country_name_en_check",
    what: "an English name that is only whitespace, which a bilingual consumer would show as blank",
    async probe(store) {
      return refuse(() =>
        store.geography.insertCountry(broken(country(), { name_en: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "country_default_locale_check",
    what: "a locale tag no BCP 47 parser accepts",
    async probe(store) {
      return refuse(() =>
        store.geography.insertCountry(broken(country(), { default_locale: "ar_SA" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "country_default_timezone_check",
    what: "a fixed offset where an IANA zone is required, which breaks across DST rules",
    async probe(store) {
      return refuse(() =>
        store.geography.insertCountry(broken(country(), { default_timezone: "UTC+3" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "region_name_en_check",
    what: "a region English name that is only whitespace",
    async probe(store) {
      await store.geography.upsertCountry(country(), NO_SCOPE);
      return refuse(() =>
        store.geography.insertRegion(broken(region(), { name_en: "  " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "city_name_en_check",
    what: "a city English name that is only whitespace",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertCity(broken(city(regionId), { name_en: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "city_code_check",
    what: "a source city code with a space, which no lookup by code would match",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertCity(broken(city(regionId), { city_code: "bad code" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "city_coordinate_source_check",
    what: "coordinates attributed to a blank source, which is no provenance at all",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertCity(broken(city(regionId), { coordinate_source: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "service_area_name_en_check",
    what: "a service area English name that is only whitespace",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertServiceArea(broken(serviceArea(cityId), { name_en: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "district_code_check",
    what: "a district code no lookup by code would match",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertDistrict(broken(district(cityId), { code: "bad code" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "district_name_check",
    what: "a district with no name",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertDistrict(broken(district(cityId), { name: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "district_name_en_check",
    what: "a district English name that is only whitespace",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertDistrict(broken(district(cityId), { name_en: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "district_status_check",
    what: "a district in a state nothing knows how to read",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertDistrict(broken(district(cityId), { status: "planned" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "district_coordinates_check",
    what: "a district point with a latitude and no longitude or source",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertDistrict(broken(district(cityId), { latitude: 21.5 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "governorate_code_check",
    what: "a governorate code no lookup by code would match",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertGovernorate(broken(governorate(regionId), { code: "bad code" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "governorate_name_check",
    what: "a governorate with no name",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertGovernorate(broken(governorate(regionId), { name: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "governorate_name_en_check",
    what: "a governorate English name that is only whitespace",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertGovernorate(broken(governorate(regionId), { name_en: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "governorate_status_check",
    what: "a governorate in a state nothing knows how to read",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertGovernorate(broken(governorate(regionId), { status: "planned" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_dataset_check",
    what: "an import of no named dataset",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { dataset: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_dataset_version_check",
    what: "an import of no version, so two snapshots cannot be told apart",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { dataset_version: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_source_check",
    what: "an import with no source, which is no provenance",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { source: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_source_edition_check",
    what: "an import with no source edition",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { source_edition: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_retrieved_on_check",
    what: "a retrieval date that is not a calendar date",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { retrieved_on: "13/12/2026" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_content_sha256_check",
    what: "a content hash that is not a sha256, so the snapshot cannot be re-identified",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { content_sha256: "abc" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "geography_import_outcome_check",
    what: "an import outcome nothing knows how to read",
    async probe(store) {
      return refuse(() =>
        store.geography.insertImport(broken(geographyImport(), { outcome: "maybe" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "region_status_check",
    what: "a region in a state nothing knows how to read",
    async probe(store) {
      await store.geography.upsertCountry(country(), NO_SCOPE);
      return refuse(() =>
        store.geography.insertRegion(broken(region(), { status: "provisional" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "city_latitude_check",
    what: "a latitude off the planet, which every distance calculation would still use",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertCity(broken(city(regionId), { latitude: 91 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "city_longitude_check",
    what: "a longitude off the planet",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertCity(broken(city(regionId), { longitude: -181 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "city_status_check",
    what: "a city in a state nothing knows how to read",
    async probe(store) {
      const { regionId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertCity(broken(city(regionId), { status: "planned" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "service_area_centre_latitude_check",
    what: "a service area centred off the planet",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertServiceArea(
          broken(serviceArea(cityId), { centre_latitude: -91 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "service_area_centre_longitude_check",
    what: "a service area centred off the planet",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertServiceArea(
          broken(serviceArea(cityId), { centre_longitude: 181 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "service_area_radius_metres_check",
    what: "a 'local' area with a thousand-kilometre radius, or none at all",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertServiceArea(
          broken(serviceArea(cityId), { radius_metres: 1_000_000 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "service_area_status_check",
    what: "a service area in a state nothing knows how to read",
    async probe(store) {
      const { cityId } = await seedGeography(store);
      return refuse(() =>
        store.geography.insertServiceArea(
          broken(serviceArea(cityId), { status: "draft" }),
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- identity and access ----------------------------------------------
  {
    constraint: "identity_status_check",
    what: "an identity in a state no authorisation decision can evaluate",
    async probe(store) {
      return refuse(() =>
        store.identity.insertIdentity(
          broken(identity(randomUUID()), { status: "archived" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "identity_merged_requires_canonical",
    what: "an identity merged into nobody: every read that follows the chain dead-ends",
    async probe(store) {
      return refuse(() =>
        store.identity.insertIdentity(
          broken(identity(randomUUID()), { status: "merged", canonical_identity_id: null }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "identity_public_handle_wasla_code_check",
    what: "a Wasla ID no reader can print or parse, stored as though it were one",
    async probe(store) {
      const identityId = randomUUID();
      await store.identity.insertIdentity(identity(identityId), NO_SCOPE);
      return refuse(() =>
        store.identity.insertPublicHandle(
          // Lower case and a letter Crockford Base32 excludes: both shapes the
          // input normaliser accepts and the stored form must never contain.
          broken(publicHandle(identityId), { wasla_code: "WSL-04hm-ASW9-U" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "identity_public_handle_qr_token_version_check",
    what: "a QR token version below the first, so rotation could reissue a revoked token",
    async probe(store) {
      const identityId = randomUUID();
      await store.identity.insertIdentity(identity(identityId), NO_SCOPE);
      return refuse(() =>
        store.identity.insertPublicHandle(
          broken(publicHandle(identityId), { qr_token_version: 0 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "account_link_system_check",
    what: "a link for a product CORE does not link for, which no credential could ever read back",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertAccountLink(broken(accountLink(identityId), { system: "wasla-tools" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_system_check",
    what: "a review case for a product CORE links for nobody, which no reviewer could ever act on",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(broken(reviewCase(identityId), { system: "wasla-tools" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_account_check",
    what: "a review case about a blank product account, which names nobody",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(broken(reviewCase(identityId), { account_id: "  " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_conflict_check",
    what: "a review case for a conflict kind CORE cannot describe, which no reviewer knows how to decide",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(broken(reviewCase(identityId), { conflict_kind: "unknown" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_channel_check",
    what: "a review case resting on a channel no product can verify",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(broken(reviewCase(identityId), { channel_type: "web" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_external_check",
    what: "a review case whose channel identifier is blank, so its evidence names nothing",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(
          broken(reviewCase(identityId), { channel_external_id: " " }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "account_link_review_status_check",
    what: "a review case in a state the lifecycle does not name, which no queue could show",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(broken(reviewCase(identityId), { status: "closed" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_decision_check",
    what: "a review case recording a decision that is neither upheld nor dismissed",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(broken(reviewCase(identityId), { decision: "maybe" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_review_decision_matches_status",
    what: "a dismissed case that records the opposite finding, so the status and the decision disagree",
    async probe(store) {
      const { identityId, principalId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(
          broken(reviewCase(identityId), {
            status: "resolved_dismissed",
            decision: "upheld",
            resolved_at: NOW,
            resolved_by_principal_id: principalId,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "account_link_review_resolved_presence",
    what: "a resolved case with no resolution time, so nobody can tell when the finding was made",
    async probe(store) {
      const { identityId, principalId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(
          broken(reviewCase(identityId), {
            status: "resolved_upheld",
            decision: "upheld",
            resolved_at: null,
            resolved_by_principal_id: principalId,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "account_link_review_assignment_check",
    what: "a case under review with no reviewer answerable for it",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertReviewCase(
          broken(reviewCase(identityId), { status: "in_review", assigned_reviewer_principal_id: null }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "account_link_account_id_check",
    what: "a link to a blank product account, which names nobody",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertAccountLink(broken(accountLink(identityId), { account_id: "  " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_basis_channel_check",
    what: "a link resting on a channel no product can verify, which is a link on similar data",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertAccountLink(broken(accountLink(identityId), { basis_channel_type: "web" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_basis_external_id_check",
    what: "a link resting on a blank channel identifier",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertAccountLink(broken(accountLink(identityId), { basis_external_id: " " }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_status_check",
    what: "a link in a state neither active nor ended, which the uniqueness rules would not see",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertAccountLink(broken(accountLink(identityId), { status: "merged" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "account_link_unlinked_presence",
    what: "an ended link that does not say when it ended",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertAccountLink(broken(accountLink(identityId), { status: "unlinked", unlinked_at: null }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "identity_link_channel_type_check",
    what: "a channel account on a channel CORE cannot deliver to",
    async probe(store) {
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertLink(
          broken(
            {
              identity_link_id: randomUUID(),
              identity_id: identityId,
              channel_type: "telegram" as const,
              external_id: `tg-${randomUUID()}`,
              verified_at: NOW,
              created_at: NOW,
              erasure_requested_at: null,
            },
            { channel_type: "carrier_pigeon" },
          ),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "principal_service_name_check",
    what: "a service principal named by the empty string, which no policy can match",
    async probe(store) {
      const identityId = randomUUID();
      await store.identity.insertIdentity(identity(identityId), NO_SCOPE);
      return refuse(() =>
        store.identity.insertPrincipal(
          {
            principal_id: randomUUID(),
            identity_id: identityId,
            created_at: NOW,
            service_name: "",
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "membership_roles_check",
    what: "a membership granting nothing, which reads as belonging without permission",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { principalId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertMembership(
          {
            membership_id: randomUUID(),
            principal_id: principalId,
            organization_id: organizationId,
            roles: [],
            created_at: NOW,
            version: 1,
            expires_at: null,
            revoked_at: null,
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "membership_version_check",
    what: "a membership at version 0, which no session minted against it could tell from a fresh one (B-42)",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { principalId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertMembership(
          {
            membership_id: randomUUID(),
            principal_id: principalId,
            organization_id: organizationId,
            roles: ["org_admin"],
            created_at: NOW,
            version: 0,
            expires_at: null,
            revoked_at: null,
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "membership_expires_after_created_check",
    what: "a membership that expired before it was granted (B-42)",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { principalId } = await seedPrincipal(store);
      return refuse(() =>
        store.identity.insertMembership(
          {
            membership_id: randomUUID(),
            principal_id: principalId,
            organization_id: organizationId,
            roles: ["org_admin"],
            created_at: NOW,
            version: 1,
            expires_at: "2000-01-01T00:00:00.000Z",
            revoked_at: null,
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "organization_status_check",
    what: "an organization in a state nothing knows how to read",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      void organizationId;
      return refuse(() =>
        store.organization.insert(
          broken(
            {
              organization_id: randomUUID(),
              name: "Parity",
              status: "active" as const,
              country_code: "SA",
              created_at: NOW,
              updated_at: NOW,
              source_system: "parity",
              legacy_id: null,
            },
            { status: "dormant" },
          ),
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- money -------------------------------------------------------------
  {
    constraint: "wallet_currency_check",
    what: "a wallet in a currency no amount column can be compared against",
    async probe(store) {
      return refuse(() =>
        store.money.insertWallet(broken(wallet(), { currency: "sar" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "wallet_owner_type_check",
    what: "a wallet owned by a kind of thing CORE does not model",
    async probe(store) {
      return refuse(() =>
        store.money.insertWallet(broken(wallet(), { owner_type: "household" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "wallet_status_check",
    what: "a wallet in a state no spending decision can evaluate",
    async probe(store) {
      return refuse(() =>
        store.money.insertWallet(broken(wallet(), { status: "dormant" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "payment_authorization_amount_minor_check",
    what: "a hold for nothing, which is not consent to charge anything",
    alsoViolates: ["payment_authorization_status_amounts"],
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), { amount_minor: 0 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "payment_authorization_currency_check",
    what: "a hold in a currency the ledger cannot balance against",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), { currency: "sar" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "payment_authorization_status_check",
    what: "a hold in a state no settlement path handles",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), { status: "expired" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "payment_authorization_capture_ceiling",
    what: "a capture larger than the hold that authorised it",
    alsoViolates: ["payment_authorization_status_amounts"],
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), { captured_minor: 2_000 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "payment_authorization_refund_ceiling",
    what: "a refund of money that was never captured",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), { refunded_minor: 500 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "payment_authorization_status_amounts",
    what: "a hold marked fully captured while its captured amount says otherwise",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), { status: "captured", captured_minor: 400 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "payment_authorization_void_reason_required",
    what: "money released with no recorded reason, so no review can tell why",
    alsoViolates: ["payment_authorization_status_amounts"],
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.money.insertAuthorization(
          broken(authorization(walletId), {
            status: "voided",
            captured_minor: 0,
            voided_at: NOW,
            void_reason: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "ledger_transaction_kind_check",
    what: "a ledger movement of a kind no report accounts for",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const authorizationId = randomUUID();
      await store.money.insertAuthorization(authorization(walletId, authorizationId), NO_SCOPE);
      return refuse(() =>
        store.boundary.run(async (scope) => {
          const base = transaction(walletId);
          // `authorization_id` is set so the presence rule still holds and only
          // the kind is wrong: it is the kind under test, not the coupling.
          await store.money.insertTransaction(
            broken(base, { kind: "adjustment", authorization_id: authorizationId }),
            scope,
          );
        }),
      );
    },
  },
  {
    constraint: "ledger_transaction_authorization_presence",
    what: "a capture that names no hold, so nothing ties the movement to consent",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.boundary.run(async (scope) => {
          await store.money.insertTransaction(
            broken(transaction(walletId), { kind: "capture", authorization_id: null }),
            scope,
          );
        }),
      );
    },
  },
  {
    constraint: "ledger_transaction_provider_payment_presence",
    what: "a provider capture that names no provider payment, so its refunds have no ceiling",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.boundary.run(async (scope) => {
          // `authorization_id` stays null, which provider kinds require, so
          // only the missing payment id is wrong.
          await store.money.insertTransaction(
            broken(transaction(walletId), { kind: "provider_capture", provider_payment_id: null }),
            scope,
          );
        }),
      );
    },
  },
  {
    constraint: "ledger_entry_amount_minor_check",
    what: "a zero entry, which makes a balanced transaction look like it moved money",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.boundary.run(async (scope) => {
          const base = transaction(walletId);
          await store.money.insertTransaction(
            broken(base, {
              entries: [broken(base.entries[0]!, { amount_minor: 0 }), base.entries[1]],
            }),
            scope,
          );
        }),
      );
    },
  },
  {
    constraint: "ledger_entry_currency_check",
    what: "an entry in a currency the balance rule cannot group",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      return refuse(() =>
        store.boundary.run(async (scope) => {
          const base = transaction(walletId);
          // Both legs, so the transaction still balances and the only fault is
          // the currency itself.
          await store.money.insertTransaction(
            broken(base, {
              entries: base.entries.map((entry) => broken(entry, { currency: "sar" })),
            }),
            scope,
          );
        }),
      );
    },
  },

  // ---- fulfillment -------------------------------------------------------
  {
    constraint: "fulfillment_status_check",
    what: "coordination in a state no reconciliation read recognises",
    alsoViolates: ["fulfillment_settlement_alignment_check"],
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.fulfillment.insert(
          broken(fulfillment(organizationId, `order-${randomUUID()}`, null), {
            status: "paused",
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "fulfillment_settlement_state_check",
    what: "a settlement state no money reconciliation can act on",
    alsoViolates: ["fulfillment_settlement_alignment_check"],
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.fulfillment.insert(
          broken(fulfillment(organizationId, `order-${randomUUID()}`, null), {
            settlement_state: "pending",
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "fulfillment_settlement_alignment_check",
    what: "work still coordinating while its money is already captured",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.fulfillment.insert(
          broken(fulfillment(organizationId, `order-${randomUUID()}`, null), {
            status: "coordinating",
            settlement_state: "captured",
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "fulfillment_execution_after_cancellation_check",
    what: "a recorded execution-after-cancellation naming no job, or a job with no time",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.fulfillment.insert(
          broken(fulfillment(organizationId, `order-${randomUUID()}`, null), {
            status: "cancelled",
            executed_after_cancellation_at: NOW,
            executed_after_cancellation_job_reference: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "fulfillment_execution_after_cancellation_status_check",
    what: "an execution after a cancellation on work that was never cancelled",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.fulfillment.insert(
          broken(fulfillment(organizationId, `order-${randomUUID()}`, null), {
            executed_after_cancellation_at: NOW,
            executed_after_cancellation_job_reference: `job-${randomUUID()}`,
          }),
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- eventing ----------------------------------------------------------
  {
    constraint: "outbox_version_check",
    what: "an event at version zero, which no consumer contract describes",
    async probe(store) {
      const event = makeEvent({
        event_type: "core.fulfillment.completed",
        version: 1,
        producer: "core",
        occurred_at: new Date(NOW),
        correlation_id: "corr-parity",
        entity_type: "fulfillment",
        entity_id: randomUUID(),
        payload: {},
      });
      return refuse(() => store.outbox.append(broken(event, { version: 0 }), NO_SCOPE));
    },
  },
  {
    constraint: "inbound_event_version_check",
    what: "an accepted external event at version zero, which no handler contract describes",
    async probe(store) {
      const event = makeEvent({
        event_type: "market.order.placed",
        version: 1,
        producer: "market",
        occurred_at: new Date(NOW),
        correlation_id: "corr-parity",
        entity_type: "order",
        entity_id: randomUUID(),
        payload: {},
      });
      return refuse(() => store.inbound.accept(broken(event, { version: 0 }), NO_SCOPE));
    },
  },
  {
    constraint: "event_subscription_endpoint_url_check",
    what: "a subscriber with no endpoint, whose deliveries can only fail",
    async probe(store) {
      return refuse(() =>
        store.delivery.insertSubscription(
          broken(eventSubscription("partner", "core.fulfillment.completed"), {
            endpoint_url: "",
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "event_subscription_signing_secret_check",
    what: "a subscription with an empty secret, so its signatures prove nothing",
    async probe(store) {
      return refuse(() =>
        store.delivery.insertSubscription(
          broken(eventSubscription("partner", "core.fulfillment.completed"), {
            signing_secret: "",
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "event_delivery_status_check",
    what: "a delivery in a state the worker loop cannot classify",
    async probe(store) {
      const eventId = await seedEvent(store);
      const theSubscription = eventSubscription("partner", "core.fulfillment.completed");
      await store.delivery.insertSubscription(theSubscription, NO_SCOPE);
      return refuse(() =>
        store.delivery.queue(
          broken(delivery(eventId, theSubscription.subscription_id), { status: "retrying" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "event_delivery_reclaims_check",
    what: "a negative reclaim count, which the reclaim budget would read as headroom",
    async probe(store) {
      const eventId = await seedEvent(store);
      const theSubscription = eventSubscription("partner", "core.fulfillment.completed");
      await store.delivery.insertSubscription(theSubscription, NO_SCOPE);
      return refuse(() =>
        store.delivery.queue(
          broken(delivery(eventId, theSubscription.subscription_id), { reclaims: -1 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "event_delivery_claim_check",
    what: "a claim on work already finished, which a lease sweep would then reclaim",
    async probe(store) {
      const eventId = await seedEvent(store);
      const theSubscription = eventSubscription("partner", "core.fulfillment.completed");
      await store.delivery.insertSubscription(theSubscription, NO_SCOPE);
      return refuse(() =>
        store.delivery.queue(
          broken(delivery(eventId, theSubscription.subscription_id), {
            status: "dead",
            claimed_at: NOW,
            claim_token: randomUUID(),
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "event_delivery_claim_token_check",
    what: "a fencing token with no claim behind it, which would authorise an acknowledgement nobody holds",
    async probe(store) {
      const eventId = await seedEvent(store);
      const theSubscription = eventSubscription("partner", "core.fulfillment.completed");
      await store.delivery.insertSubscription(theSubscription, NO_SCOPE);
      return refuse(() =>
        store.delivery.queue(
          broken(delivery(eventId, theSubscription.subscription_id), {
            claim_token: randomUUID(),
            claimed_at: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "event_delivery_delivered_at_check",
    what: "a delivery reported delivered with no time it happened",
    async probe(store) {
      const eventId = await seedEvent(store);
      const theSubscription = eventSubscription("partner", "core.fulfillment.completed");
      await store.delivery.insertSubscription(theSubscription, NO_SCOPE);
      return refuse(() =>
        store.delivery.queue(
          broken(delivery(eventId, theSubscription.subscription_id), {
            status: "delivered",
            delivered_at: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- notification ------------------------------------------------------
  {
    constraint: "notification_recipient_channel_check",
    what: "a subscription on a channel CORE cannot send through",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.notification.insertRecipient(
          broken(
            {
              recipient_id: randomUUID(),
              organization_id: organizationId,
              event_type: "core.fulfillment.completed",
              identity_id: identityId,
              channel: "telegram" as const,
              active: true,
              created_at: NOW,
            },
            { channel: "fax" },
          ),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_recipient_event_type_check",
    what: "a subscription to an event CORE never emits, which can only ever be silent",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      return refuse(() =>
        store.notification.insertRecipient(
          {
            recipient_id: randomUUID(),
            organization_id: organizationId,
            event_type: "market.order.placed",
            identity_id: identityId,
            channel: "telegram",
            active: true,
            created_at: NOW,
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_channel_check",
    what: "a queued message on a channel with no sender",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), { channel: "fax" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_status_check",
    what: "a message in a state the sender loop cannot classify",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), { status: "sending" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_address_check",
    what: "an address that is the empty string, which is not the same as having none",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), { address: "" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_body_check",
    what: "an empty message, which is a delivery that tells the reader nothing",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), { body: "" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_address_when_failed_check",
    what: "a pending message with nowhere to send it, which will fail only when it is tried",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), { address: null }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_claim_check",
    what: "a message being processed with no claim token, so two senders could both hold it",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), {
            status: "processing",
            claim_token: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_accepted_check",
    what: "a message the provider accepted with no time it was accepted",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), {
            status: "accepted",
            accepted_at: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_delivered_check",
    what: "a message reported delivered with no time it arrived",
    alsoViolates: ["notification_accepted_check"],
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), {
            status: "delivered",
            accepted_at: NOW,
            delivered_at: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "notification_failed_check",
    what: "a failure with no time it failed, which no retry policy can age",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      const { identityId } = await seedPrincipal(store);
      const recipientId = await seedRecipient(store, organizationId, identityId);
      return refuse(() =>
        store.notification.queue(
          broken(notification(recipientId, organizationId), {
            status: "failed",
            failed_at: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- subscription ------------------------------------------------------
  {
    constraint: "plan_status_check",
    what: "a plan in a state no billing run can interpret",
    alsoViolates: ["plan_status_timestamps"],
    async probe(store) {
      return refuse(() =>
        store.subscription.insertPlan(broken(plan(), { status: "paused" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "plan_interval_check",
    what: "a billing interval no schedule can advance",
    async probe(store) {
      return refuse(() =>
        store.subscription.insertPlan(broken(plan(), { billing_interval: "fortnight" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "plan_interval_count_positive",
    what: "an interval count of zero, which is a period that never ends",
    async probe(store) {
      return refuse(() =>
        store.subscription.insertPlan(broken(plan(), { interval_count: 0 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "plan_amount_non_negative",
    what: "a plan that pays the subscriber",
    async probe(store) {
      return refuse(() =>
        store.subscription.insertPlan(broken(plan(), { amount_minor: -1 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "plan_currency_format",
    what: "a plan priced in something no wallet can match",
    async probe(store) {
      return refuse(() =>
        store.subscription.insertPlan(broken(plan(), { currency: "sar" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "plan_status_timestamps",
    what: "an active plan with no activation time, so no audit can say when billing began",
    async probe(store) {
      return refuse(() =>
        store.subscription.insertPlan(broken(plan(), { activated_at: null }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "plan_grant_feature_key_present",
    what: "an entitlement to a feature named by whitespace, which no check can match",
    async probe(store) {
      // A draft plan: grants on an active plan are refused for a different and
      // legitimate reason — usage has already been measured against them — and
      // that refusal would not measure this rule.
      const thePlan = broken(plan(), { status: "draft", activated_at: null });
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertGrant(
          { plan_id: thePlan.plan_id, feature_key: "   ", limit_value: 10 },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "plan_grant_limit_non_negative",
    what: "a negative allowance, which reads as an entitlement already overdrawn",
    async probe(store) {
      // A draft plan: grants on an active plan are refused for a different and
      // legitimate reason — usage has already been measured against them — and
      // that refusal would not measure this rule.
      const thePlan = broken(plan(), { status: "draft", activated_at: null });
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertGrant(
          { plan_id: thePlan.plan_id, feature_key: "moves", limit_value: -1 },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_owner_type_check",
    what: "a subscription owned by a kind of thing CORE does not model",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const thePlan = plan();
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertSubscription(
          broken(subscription(thePlan.plan_id, walletId), { owner_type: "household" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_status_check",
    what: "a subscription in a state no billing run can interpret",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const thePlan = plan();
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertSubscription(
          broken(subscription(thePlan.plan_id, walletId), { status: "paused" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_cancel_fields",
    what: "an active subscription carrying a cancellation time",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const thePlan = plan();
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertSubscription(
          broken(subscription(thePlan.plan_id, walletId), { cancelled_at: NOW }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_cancel_reason_required",
    what: "a cancellation with no reason, so no review can tell why billing stopped",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const thePlan = plan();
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertSubscription(
          broken(subscription(thePlan.plan_id, walletId), {
            status: "cancelled",
            cancelled_at: NOW,
            cancel_reason: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_ended_fields",
    what: "a live subscription that has already ended",
    async probe(store) {
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const thePlan = plan();
      await store.subscription.insertPlan(thePlan, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertSubscription(
          broken(subscription(thePlan.plan_id, walletId), { ended_at: LATER }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_period_status_check",
    what: "a billing period in a state no collection run can interpret",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(
          broken(period(subscriptionId), { status: "collecting" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_period_sequence_positive",
    what: "a period numbered zero, so ordering by sequence no longer means anything",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(period(subscriptionId, { sequence: 0 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "subscription_period_ordered",
    what: "a period that ends before it starts, which no coverage read can answer with",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(
          period(subscriptionId, { starts_at: LATER, ends_at: NOW }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_period_amount_non_negative",
    what: "a period that owes the subscriber money",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(period(subscriptionId, { amount_minor: -1 }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "subscription_period_currency_format",
    what: "a period priced in something no wallet can match",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(
          broken(period(subscriptionId), { currency: "sar" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_period_authorization_only_when_settled",
    what: "a pending period already pointing at a hold, so the hold has two owners",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      const walletId = randomUUID();
      await store.money.insertWallet(wallet(walletId), NO_SCOPE);
      const theAuthorization = authorization(walletId);
      await store.money.insertAuthorization(theAuthorization, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertPeriod(
          period(subscriptionId, { authorization_id: theAuthorization.authorization_id }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_period_settlement_fields",
    what: "a settled period with no settlement time, so no audit can say when it was collected",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(
          period(subscriptionId, { status: "settled", settled_at: null }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "subscription_period_uncollectible_reason",
    what: "a period written off with no reason recorded",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      return refuse(() =>
        store.subscription.insertPeriod(
          broken(period(subscriptionId, { status: "uncollectible" }), {
            uncollectible_reason: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "usage_record_quantity_positive",
    what: "a usage record of nothing, which still counts as a record against an allowance",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      const thePeriod = period(subscriptionId);
      await store.subscription.insertPeriod(thePeriod, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertUsage(
          {
            usage_id: randomUUID(),
            period_id: thePeriod.period_id,
            feature_key: "moves",
            quantity: 0,
            usage_reference: `use-${randomUUID()}`,
            recorded_at: NOW,
            correlation_id: "corr-parity",
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "usage_record_feature_key_present",
    what: "usage against a feature named by whitespace, which no allowance can match",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      const thePeriod = period(subscriptionId);
      await store.subscription.insertPeriod(thePeriod, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertUsage(
          {
            usage_id: randomUUID(),
            period_id: thePeriod.period_id,
            feature_key: "   ",
            quantity: 1,
            usage_reference: `use-${randomUUID()}`,
            recorded_at: NOW,
            correlation_id: "corr-parity",
          },
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "usage_record_reference_present",
    what: "usage with a blank reference, which is what makes recording it once possible",
    async probe(store) {
      const subscriptionId = await seedSubscription(store);
      const thePeriod = period(subscriptionId);
      await store.subscription.insertPeriod(thePeriod, NO_SCOPE);
      return refuse(() =>
        store.subscription.insertUsage(
          {
            usage_id: randomUUID(),
            period_id: thePeriod.period_id,
            feature_key: "moves",
            quantity: 1,
            usage_reference: "   ",
            recorded_at: NOW,
            correlation_id: "corr-parity",
          },
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- reputation --------------------------------------------------------
  {
    constraint: "reputation_signal_kind_check",
    what: "a signal of a kind no aggregate knows how to weigh",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(
          broken(signal(organizationId, `ref-${randomUUID()}`), {
            signal_kind: "applause",
            rating_value: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "reputation_signal_subject_type_check",
    what: "a signal about a kind of subject CORE does not model",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(
          broken(signal(organizationId, `ref-${randomUUID()}`), { subject_type: "spaceship" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "reputation_signal_rating_shape",
    what: "a rating outside the scale it is averaged on",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(
          broken(signal(organizationId, `ref-${randomUUID()}`), { rating_value: 9 }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "reputation_signal_retraction_fields",
    what: "a retraction with no reason, which removes a signal and explains nothing",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(
          broken(signal(organizationId, `ref-${randomUUID()}`), {
            retracted_at: NOW,
            retraction_reason: null,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "reputation_signal_source_system_present",
    what: "a signal from nowhere, which no audit can trace back",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(
          broken(signal(organizationId, `ref-${randomUUID()}`), { source_system: "   " }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "reputation_signal_source_reference_present",
    what: "a signal with a blank source reference, which is what makes it recordable once",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(signal(organizationId, "   "), NO_SCOPE),
      );
    },
  },
  {
    constraint: "reputation_signal_correlation_present",
    what: "a signal with no correlation id, so the trail it belongs to cannot be reassembled",
    async probe(store) {
      const organizationId = await seedOrganization(store);
      return refuse(() =>
        store.reputation.insertIfAbsent(
          broken(signal(organizationId, `ref-${randomUUID()}`), { correlation_id: "   " }),
          NO_SCOPE,
        ),
      );
    },
  },

  // ---- the trust graph ---------------------------------------------------
  // Migration 0023. Every rule is enforced by both stores through `ROW_RULES`,
  // and each case is probed through the port a command actually reaches, so a
  // future edit to the write path — not just to the rule — fails here.
  {
    constraint: "trust_relationship_state_ck",
    what: "a relationship in a state no reader can interpret",
    async probe(store) {
      const [a, b] = await Promise.all([seedPrincipal(store), seedPrincipal(store)]);
      return refuse(() =>
        store.trust.putRelationship(
          broken(relationship(a.identityId, b.identityId), { state: "ghost" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "trust_relationship_distinct_ck",
    what: "a person relating to themselves, which the block cascade would recurse into",
    async probe(store) {
      const a = await seedPrincipal(store);
      return refuse(() =>
        store.trust.putRelationship(relationship(a.identityId, a.identityId), NO_SCOPE),
      );
    },
  },
  {
    constraint: "trust_circle_type_ck",
    what: "a circle type the module does not implement",
    async probe(store) {
      const owner = await seedPrincipal(store);
      return refuse(() =>
        store.trust.insertCircle(broken(circle(owner.identityId), { circle_type: "ghost" }), NO_SCOPE),
      );
    },
  },
  {
    constraint: "trust_circle_name_ck",
    what: "a circle whose name is only whitespace, so its card has no label",
    async probe(store) {
      const owner = await seedPrincipal(store);
      return refuse(() => store.trust.insertCircle(circle(owner.identityId, "   "), NO_SCOPE));
    },
  },
  {
    constraint: "trust_circle_member_status_ck",
    what: "a membership in a status no seat count knows how to price",
    // An unknown status also falsifies the status/timestamp coupling, and
    // Postgres reports whichever violated constraint it reaches first.
    alsoViolates: ["trust_circle_member_invitation_ck"],
    async probe(store) {
      const owner = await seedPrincipal(store);
      const member = await seedPrincipal(store);
      const created = circle(owner.identityId);
      await store.trust.insertCircle(created, NO_SCOPE);
      return refuse(() =>
        store.trust.putMember(
          broken(circleMember(created.circle_id, member.identityId), { status: "ghost" }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "trust_circle_member_policy_ck",
    what: "a notification policy no delivery path reads",
    async probe(store) {
      const owner = await seedPrincipal(store);
      const member = await seedPrincipal(store);
      const created = circle(owner.identityId);
      await store.trust.insertCircle(created, NO_SCOPE);
      return refuse(() =>
        store.trust.putMember(
          broken(circleMember(created.circle_id, member.identityId), {
            notification_policy: "ghost",
          }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "trust_circle_member_invitation_ck",
    what: "an invitation with no expiry, which would hold a seat forever",
    async probe(store) {
      const owner = await seedPrincipal(store);
      const member = await seedPrincipal(store);
      const created = circle(owner.identityId);
      await store.trust.insertCircle(created, NO_SCOPE);
      return refuse(() =>
        store.trust.putMember(
          broken(circleMember(created.circle_id, member.identityId), { expires_at: null }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "trust_circle_member_note_ck",
    what: "an invitation note longer than the limit the command validates",
    async probe(store) {
      const owner = await seedPrincipal(store);
      const member = await seedPrincipal(store);
      const created = circle(owner.identityId);
      await store.trust.insertCircle(created, NO_SCOPE);
      return refuse(() =>
        store.trust.putMember(
          broken(circleMember(created.circle_id, member.identityId), { note: "n".repeat(141) }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "trust_consent_log_action_ck",
    what: "a consent line whose action is blank, so the trail records no decision",
    async probe(store) {
      const actor = await seedPrincipal(store);
      return refuse(() =>
        store.trust.appendConsent(
          broken(consentEntry(actor.identityId, null, null), { action: "   " }),
          NO_SCOPE,
        ),
      );
    },
  },
  {
    constraint: "trust_endorsement_distinct_ck",
    what: "a person endorsing themselves, which would be one consent posing as two",
    async probe(store) {
      const a = await seedPrincipal(store);
      return refuse(() =>
        store.trust.putEndorsement(endorsement(a.identityId, a.identityId), NO_SCOPE),
      );
    },
  },
  {
    constraint: "trust_endorsement_answer_ck",
    what: "an endorsement both accepted and hidden, so which one is current is a timestamp race",
    async probe(store) {
      const [endorser, subject] = await Promise.all([seedPrincipal(store), seedPrincipal(store)]);
      return refuse(() =>
        store.trust.putEndorsement(
          broken(endorsement(endorser.identityId, subject.identityId), {
            subject_consented_at: NOW,
            subject_revoked_at: LATER,
          }),
          NO_SCOPE,
        ),
      );
    },
  },
] as const;

interface Backend {
  readonly name: string;
  open(clock: FixedClock): Promise<{ store: Persistence; close(): Promise<void> }>;
  truncate(): Promise<void>;
  /**
   * A new reference store per case: a `Map` has nothing to truncate, and rows
   * left behind by an earlier case could refuse a later write for the wrong
   * reason.
   */
  fresh?(clock: FixedClock): Persistence;
  /** Only the Postgres backend can enumerate the live schema. */
  constraints?(): Promise<readonly string[]>;
}

const backends: Backend[] = [
  {
    name: "in-memory",
    async open(clock) {
      return { store: memoryPersistence(clock), async close() {} };
    },
    async truncate() {},
    fresh(clock) {
      return memoryPersistence(clock);
    },
  },
];

if (url) {
  backends.push({
    name: "postgres",
    async open(clock) {
      const { Pool } = await import("pg");
      const pool = new Pool({ connectionString: url, max: 4 });
      return {
        store: postgresPersistence(pool as never, clock),
        async close() {
          await pool.end();
        },
      };
    },
    async truncate() {
      const { Pool } = await import("pg");
      const pool = new Pool({ connectionString: url, max: 1 });
      try {
        await pool.query(`truncate ${TABLES} restart identity cascade`);
      } finally {
        await pool.end();
      }
    },
    async constraints() {
      const { Pool } = await import("pg");
      const pool = new Pool({ connectionString: url, max: 1 });
      try {
        const declared = await pool.query<{ name: string }>(
          `select conname as name from pg_constraint
            where connamespace = 'public'::regnamespace and contype = 'c'`,
        );
        return declared.rows.map((row) => row.name);
      } finally {
        await pool.end();
      }
    },
  });
}

for (const backend of backends) {
  describe(`check parity on '${backend.name}'`, () => {
    let store: Persistence;
    let close: () => Promise<void>;

    beforeAll(async () => {
      const opened = await backend.open(new FixedClock());
      store = opened.store;
      close = opened.close;
    });
    afterAll(async () => {
      await close();
    });
    beforeEach(async () => {
      await backend.truncate();
      const replacement = backend.fresh?.(new FixedClock());
      if (replacement) store = replacement;
    });

    for (const checkCase of CASES) {
      it(`refuses a row that would violate ${checkCase.constraint}: ${checkCase.what}`, async () => {
        const verdict = await checkCase.probe(store);
        expect(
          verdict.refused,
          `${backend.name} accepted a row violating ${checkCase.constraint}`,
        ).toBe(true);
        if (!verdict.refused) return;
        const named = [checkCase.constraint, ...(checkCase.alsoViolates ?? [])].some((name) =>
          verdict.detail.includes(name),
        );
        expect(
          named,
          `${backend.name} refused the row but did not name ${checkCase.constraint}: ${verdict.detail}`,
        ).toBe(true);
      });
    }
  });
}

/**
 * The gate on this file.
 *
 * Asked of the live schema rather than of the migration text, for the same
 * reason the uniqueness gate is: an inline `CHECK` gets a generated name, and
 * only the database knows what it is actually enforcing.
 */
describe.skipIf(!url)("check parity coverage", () => {
  it("covers every check constraint the live schema declares", async () => {
    const postgres = backends.find((backend) => backend.name === "postgres");
    const declared = new Set((await postgres?.constraints?.()) ?? []);
    const probed = new Set(CASES.map((checkCase) => checkCase.constraint));
    const excused = new Set(UNPROBEABLE.map((entry) => entry.constraint));
    const uncovered = [...declared]
      .filter((name) => !probed.has(name) && !excused.has(name))
      .sort();
    const stale = [...probed, ...excused].filter((name) => !declared.has(name)).sort();
    expect(
      uncovered,
      "a migration added a check constraint with neither a parity case nor a recorded reason it cannot be probed; the reference backend is free to accept what Postgres refuses until one exists",
    ).toEqual([]);
    expect(stale, "a case or exemption names a constraint the schema no longer declares").toEqual(
      [],
    );
  });

  it("restates every unprobeable constraint whose columns the reference rows carry", async () => {
    const ruled = new Set(ruledConstraints());
    // An exemption says no caller can reach the rule, not that the store may
    // ignore it: where the columns exist in the reference row the rule is still
    // declared and still runs on the store's own transitions.
    const missing = UNPROBEABLE.filter((entry) => entry.declared && !ruled.has(entry.constraint));
    expect(missing.map((entry) => entry.constraint)).toEqual([]);
    const unexplained = UNPROBEABLE.filter((entry) => entry.why.trim().length === 0);
    expect(unexplained).toEqual([]);
  });
});
