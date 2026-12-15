/**
 * Row fixtures shared by the parity suites.
 *
 * `tests/uniqueness-parity.test.ts` probes every uniqueness rule and
 * `tests/check-parity.test.ts` probes every `CHECK`; both need the same valid
 * rows, and a valid row is exactly the thing that must not be written twice.
 * Two copies would drift, and a drifted fixture in a parity suite reports
 * parity that was never measured, so the factories live here once.
 *
 * Every factory returns a row the live schema accepts as-is. A check case takes
 * one and breaks one field, so anything that has to be true for the row to be
 * stored at all belongs here rather than in a case.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { publicHandleFromBytes } from "../../src/modules/identity-access/public-handle.js";
import { makeEvent } from "../../src/platform/eventing/envelope.js";
import type { Persistence } from "../../src/platform/persistence/backends.js";
import { NO_SCOPE } from "../../src/platform/persistence/transaction.js";
import type { AccountLinkReviewCase } from "../../src/modules/identity-access/account-link-review.js";
import { journalHash } from "../../src/modules/books/chain.js";
import type { FinanceDocument, FinanceProviderEvent } from "../../src/modules/books/documents.js";
import type {
  FinanceAccount,
  FinanceBook,
  FinanceJournal,
  FinanceJournalLine,
  PostedJournal,
} from "../../src/modules/books/domain.js";

/** What a probed write did. `accepted` is always a parity failure. */
export type Verdict =
  | { readonly refused: false }
  | { readonly refused: true; readonly kind: "error"; readonly detail: string }
  | { readonly refused: true; readonly kind: "outcome"; readonly detail: string };

export async function refuse(write: () => Promise<unknown>): Promise<Verdict> {
  try {
    await write();
    return { refused: false };
  } catch (error) {
    return {
      refused: true,
      kind: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export const NOW = "2026-01-01T00:00:00.000Z";
export const LATER = "2026-02-01T00:00:00.000Z";

/**
 * A valid public handle for `identityId`. The code is drawn fresh each call so
 * two fixtures never collide by accident; a case that wants a collision copies
 * one fixture's code into the other on purpose.
 */
export function publicHandle(identityId: string) {
  return {
    identity_id: identityId,
    wasla_code: publicHandleFromBytes(randomBytes(5)),
    qr_token_version: 1,
    qr_rotated_at: null,
    created_at: NOW,
  };
}

/** An active account link (migration 0026, ADR 0027) for an existing identity. */
export function accountLink(identityId: string, overrides: Record<string, unknown> = {}) {
  return {
    account_link_id: randomUUID(),
    identity_id: identityId,
    system: "wasla-market" as const,
    account_id: `acct-${randomUUID()}`,
    basis_channel_type: "telegram" as const,
    basis_external_id: `tg-${randomUUID()}`,
    basis_verified_at: NOW,
    status: "active" as const,
    linked_at: NOW,
    unlinked_at: null as string | null,
    ...overrides,
  };
}

/** A valid open review case, so a probe only has to break the field it names. */
export function reviewCase(
  existingIdentityId: string,
  overrides: Record<string, unknown> = {},
): AccountLinkReviewCase {
  return {
    review_case_id: randomUUID(),
    system: "wasla-market" as const,
    account_id: `review-${randomUUID()}`,
    conflict_kind: "account_linked_elsewhere" as const,
    existing_account_link_id: null as string | null,
    existing_identity_id: existingIdentityId,
    claimed_identity_id: null as string | null,
    channel_type: "telegram" as const,
    channel_external_id: `tg-review-${randomUUID()}`,
    status: "open" as const,
    assigned_reviewer_principal_id: null as string | null,
    evidence: {} as Record<string, unknown>,
    opened_at: NOW,
    updated_at: NOW,
    resolved_at: null as string | null,
    resolved_by_principal_id: null as string | null,
    decision: null as string | null,
    decision_reason: null as string | null,
    ...overrides,
  } as AccountLinkReviewCase;
}

export function identity(id: string, legacy: string | null = null) {
  return {
    identity_id: id,
    status: "active" as const,
    canonical_identity_id: null,
    display_name: "Parity",
    created_at: NOW,
    updated_at: NOW,
    source_system: "parity",
    legacy_id: legacy,
  };
}

export function organization(id: string, legacy: string | null = null) {
  return {
    organization_id: id,
    name: `Parity ${id.slice(0, 8)}`,
    status: "active" as const,
    country_code: "SA",
    created_at: NOW,
    updated_at: NOW,
    source_system: "parity",
    legacy_id: legacy,
  };
}

/**
 * The tenant a child row names.
 *
 * Five tables reference `organization`, and until the foreign-key parity cycle
 * the reference backend accepted all five with no tenant row present — so the
 * fixtures that used a fixed tenant id never created one. Postgres refused
 * every one of those writes, which is why this helper exists rather than the
 * rule being relaxed.
 */
export async function seedTenant(store: Persistence, organizationId: string): Promise<void> {
  await store.organization.insert(organization(organizationId), NO_SCOPE);
}

export async function seedCountry(store: Persistence): Promise<void> {
  await store.geography.upsertCountry(
    country(),
    NO_SCOPE,
  );
}

/** An identity with a principal on it, which most identity-side rules need. */
export async function seedPrincipal(
  store: Persistence,
): Promise<{ identityId: string; principalId: string }> {
  const identityId = randomUUID();
  const principalId = randomUUID();
  await store.identity.insertIdentity(identity(identityId), NO_SCOPE);
  await store.identity.insertPrincipal(
    { principal_id: principalId, identity_id: identityId, created_at: NOW, service_name: null },
    NO_SCOPE,
  );
  return { identityId, principalId };
}

export async function seedWallet(store: Persistence): Promise<string> {
  const walletId = randomUUID();
  await store.money.insertWallet(
    {
      wallet_id: walletId,
      owner_type: "organization",
      owner_id: randomUUID(),
      currency: "SAR",
      status: "active",
      created_at: NOW,
    },
    NO_SCOPE,
  );
  return walletId;
}

export async function seedAuthorization(
  store: Persistence,
  walletId: string,
  reference: string,
  amount = 1_000,
): Promise<string> {
  const authorizationId = randomUUID();
  await store.money.insertAuthorization(
    {
      authorization_id: authorizationId,
      wallet_id: walletId,
      amount_minor: amount,
      captured_minor: 0,
      refunded_minor: 0,
      currency: "SAR",
      status: "authorized",
      business_reference: reference,
      created_at: NOW,
      expires_at: LATER,
      captured_at: null,
      voided_at: null,
      void_reason: null,
    },
    NO_SCOPE,
  );
  return authorizationId;
}

/**
 * An event row in the outbox.
 *
 * Both queue tables carry a foreign key to `outbox(event_id)`, which is the
 * schema saying a delivery cannot exist for an event CORE never published. The
 * memory store does not enforce it, so a fixture inventing an event id passes
 * there and fails on Postgres — a difference this file exists to notice rather
 * than work around.
 */
export async function seedEvent(store: Persistence): Promise<string> {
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
  await store.outbox.append(event, NO_SCOPE);
  return event.event_id;
}

/**
 * A hold whose captured amount the ledger actually accounts for.
 *
 * Written in three steps because `payment_authorization_ledger_agrees` refuses
 * an authorization claiming a capture the ledger cannot show: insert the hold
 * empty, record the movement, then raise the aggregate. Doing it in one insert
 * is what the trigger is there to stop.
 */
export async function seedCapturedAuthorization(
  store: Persistence,
  walletId: string,
  amount = 1_000,
): Promise<string> {
  const reference = `hold:${randomUUID()}`;
  const authorizationId = await seedAuthorization(store, walletId, reference, amount);
  const transactionId = randomUUID();
  // One transaction, because the ledger balance rule is checked at COMMIT and
  // the header, its entries and the raised aggregate have to reach it together.
  await store.boundary.run(async (scope) => {
    await store.money.insertTransaction(
      {
        transaction_id: transactionId,
        kind: "capture",
        business_reference: `capture:${authorizationId}`,
        authorization_id: authorizationId,
        provider_payment_id: null,
        occurred_at: NOW,
        entries: [
          {
            entry_id: randomUUID(),
            transaction_id: transactionId,
            account_reference: `wallet:${walletId}`,
            amount_minor: -amount,
            currency: "SAR",
          },
          {
            entry_id: randomUUID(),
            transaction_id: transactionId,
            account_reference: "clearing:captured",
            amount_minor: amount,
            currency: "SAR",
          },
        ],
      },
      scope,
    );
    const held = await store.money.getAuthorization(authorizationId);
    if (!held) throw new Error("seed failed: authorization vanished");
    await store.money.updateAuthorization(
      { ...held, captured_minor: amount, status: "captured", captured_at: NOW },
      scope,
    );
  });
  return authorizationId;
}

export async function seedPlan(store: Persistence, code: string): Promise<string> {
  const planId = randomUUID();
  await store.subscription.insertPlan(
    {
      plan_id: planId,
      code,
      name: "Parity plan",
      currency: "SAR",
      amount_minor: 1_000,
      billing_interval: "month",
      interval_count: 1,
      status: "active",
      created_at: NOW,
      activated_at: NOW,
      retired_at: null,
    },
    NO_SCOPE,
  );
  return planId;
}

export async function seedSubscription(store: Persistence): Promise<string> {
  const walletId = await seedWallet(store);
  const planId = await seedPlan(store, `parity-${randomUUID().slice(0, 8)}`);
  const subscriptionId = randomUUID();
  await store.subscription.insertSubscription(
    {
      subscription_id: subscriptionId,
      owner_type: "organization",
      owner_id: randomUUID(),
      plan_id: planId,
      wallet_id: walletId,
      status: "active",
      created_at: NOW,
      cancelled_at: null,
      cancel_reason: null,
      ended_at: null,
    },
    NO_SCOPE,
  );
  return subscriptionId;
}

export function period(
  subscriptionId: string,
  overrides: Partial<{
    period_id: string;
    sequence: number;
    starts_at: string;
    ends_at: string;
    status: "pending" | "settled" | "uncollectible" | "voided";
    authorization_id: string | null;
    settled_at: string | null;
    amount_minor: number;
  }> = {},
) {
  return {
    period_id: overrides.period_id ?? randomUUID(),
    subscription_id: subscriptionId,
    sequence: overrides.sequence ?? 1,
    starts_at: overrides.starts_at ?? NOW,
    ends_at: overrides.ends_at ?? LATER,
    currency: "SAR",
    amount_minor: overrides.amount_minor ?? 1_000,
    status: overrides.status ?? "pending",
    authorization_id: overrides.authorization_id ?? null,
    created_at: NOW,
    settled_at: overrides.settled_at ?? null,
    uncollectible_reason: null,
  };
}

export async function seedRecipient(store: Persistence, organizationId: string, identityId: string) {
  const recipientId = randomUUID();
  await store.notification.insertRecipient(
    {
      recipient_id: recipientId,
      organization_id: organizationId,
      event_type: "core.fulfillment.completed",
      identity_id: identityId,
      channel: "telegram",
      active: true,
      created_at: NOW,
    },
    NO_SCOPE,
  );
  return recipientId;
}

export function notification(
  recipientId: string,
  organizationId: string,
  overrides: Partial<{ event_id: string; idempotency_key: string }> = {},
) {
  return {
    notification_id: randomUUID(),
    event_id: overrides.event_id ?? randomUUID(),
    recipient_id: recipientId,
    organization_id: organizationId,
    channel: "telegram" as const,
    address: "12345",
    template: "fulfillment_completed" as const,
    subject: null,
    body: "parity",
    data: {},
    idempotency_key: overrides.idempotency_key ?? `parity-${randomUUID()}`,
    status: "pending" as const,
    attempts: 0,
    last_error: null,
    provider_message_id: null,
    claim_token: null,
    claimed_at: null,
    next_attempt_at: NOW,
    created_at: NOW,
    accepted_at: null,
    delivered_at: null,
    failed_at: null,
  };
}

export function fulfillment(
  organizationId: string,
  orderReference: string,
  jobReference: string | null,
) {
  return {
    fulfillment_id: randomUUID(),
    organization_id: organizationId,
    market_order_reference: orderReference,
    move_job_reference: jobReference,
    payment_authorization_id: null,
    status: "coordinating" as const,
    settlement_state: "none" as const,
    created_at: NOW,
    completed_at: null,
    closure_reason: null,
    executed_after_cancellation_at: null,
    executed_after_cancellation_job_reference: null,
  };
}

export function eventSubscription(subscriber: string, eventType: string) {
  return {
    subscription_id: randomUUID(),
    subscriber,
    event_type: eventType,
    endpoint_url: "https://example.invalid/hook",
    signing_secret: "parity-secret-parity-secret",
    active: true,
    created_at: NOW,
  };
}

export function delivery(eventId: string, subscriptionId: string) {
  return {
    delivery_id: randomUUID(),
    event_id: eventId,
    subscription_id: subscriptionId,
    status: "pending" as const,
    attempts: 0,
    last_error: null,
    last_status: null,
    next_attempt_at: NOW,
    created_at: NOW,
    delivered_at: null,
    claimed_at: null,
    reclaims: 0,
    claim_token: null,
  };
}

export function signal(organizationId: string, sourceReference: string) {
  return {
    reputation_signal_id: randomUUID(),
    organization_id: organizationId,
    subject_type: "identity" as const,
    subject_id: randomUUID(),
    signal_kind: "service_rating" as const,
    rating_value: 5,
    source_system: "market",
    source_reference: sourceReference,
    occurred_at: NOW,
    recorded_at: NOW,
    correlation_id: "corr-parity",
    retracted_at: null,
    retraction_reason: null,
  };
}


export function wallet(id: string = randomUUID()) {
  return {
    wallet_id: id,
    owner_type: "organization" as const,
    owner_id: randomUUID(),
    currency: "SAR",
    status: "active" as const,
    created_at: NOW,
  };
}

export function authorization(walletId: string, id: string = randomUUID()) {
  return {
    authorization_id: id,
    wallet_id: walletId,
    amount_minor: 1_000,
    captured_minor: 0,
    refunded_minor: 0,
    currency: "SAR",
    status: "authorized" as const,
    business_reference: `hold:${id}`,
    created_at: NOW,
    expires_at: LATER,
    captured_at: null,
    voided_at: null,
    void_reason: null,
  };
}

export function country(code = "SA") {
  return {
    country_code: code,
    name: "Saudi Arabia",
    name_en: null as string | null,
    default_currency: "SAR",
    default_locale: null as string | null,
    default_timezone: null as string | null,
    status: "active" as const,
    source_import_id: null as string | null,
  };
}

export function region(id: string = randomUUID()) {
  return {
    region_id: id,
    country_code: "SA",
    code: `R-${id.slice(0, 8)}`,
    name: "Makkah",
    name_en: null as string | null,
    status: "active" as const,
    source_import_id: null as string | null,
  };
}

export function city(regionId: string, id: string = randomUUID()) {
  return {
    city_id: id,
    region_id: regionId,
    governorate_id: null as string | null,
    country_code: "SA",
    name: "Jeddah",
    name_en: null as string | null,
    city_code: null as string | null,
    legacy_codes: [] as readonly string[],
    latitude: 21.4858,
    longitude: 39.1925,
    coordinate_source: null as string | null,
    status: "active" as const,
    source_import_id: null as string | null,
  };
}

/** A district of a city. Fictional test values. */
export function district(cityId: string, id: string = randomUUID()) {
  return {
    district_id: id,
    city_id: cityId,
    country_code: "SA",
    code: `TEST-D-${id.slice(0, 8)}`,
    name: "حي الاختبار",
    name_en: null as string | null,
    latitude: null as number | null,
    longitude: null as number | null,
    coordinate_source: null as string | null,
    status: "active" as const,
    source_import_id: null as string | null,
  };
}

/** A governorate of a region. Fictional test values. */
export function governorate(regionId: string, id: string = randomUUID()) {
  return {
    governorate_id: id,
    region_id: regionId,
    country_code: "SA",
    code: `TEST-G-${id.slice(0, 8)}`,
    name: "محافظة الاختبار",
    name_en: null as string | null,
    status: "active" as const,
    source_import_id: null as string | null,
  };
}

/** A recorded import attempt. Fictional test provenance. */
export function geographyImport(id: string = randomUUID()) {
  return {
    import_id: id,
    dataset: "test.dataset",
    dataset_version: "test.1",
    source: "WASLA test fixture (fictional)",
    source_edition: "test-edition",
    source_url: null as string | null,
    licence: null as string | null,
    retrieved_on: "2026-12-13",
    content_sha256: "0".repeat(64),
    test_only: true,
    outcome: "applied" as const,
    report: {} as Record<string, unknown>,
    correlation_id: "corr-parity",
    imported_at: "2026-12-13T00:00:00.000Z",
  };
}

export function serviceArea(cityId: string, id: string = randomUUID()) {
  return {
    service_area_id: id,
    city_id: cityId,
    country_code: "SA",
    name: "North Jeddah",
    name_en: null as string | null,
    centre_latitude: 21.6,
    centre_longitude: 39.2,
    radius_metres: 15_000,
    status: "active" as const,
  };
}

export function plan(id: string = randomUUID()) {
  return {
    plan_id: id,
    code: `parity-${id.slice(0, 8)}`,
    name: "Parity plan",
    currency: "SAR",
    amount_minor: 1_000,
    billing_interval: "month" as const,
    interval_count: 1,
    status: "active" as const,
    created_at: NOW,
    activated_at: NOW,
    retired_at: null,
  };
}

export function subscription(planId: string, walletId: string, id: string = randomUUID()) {
  return {
    subscription_id: id,
    owner_type: "organization" as const,
    owner_id: randomUUID(),
    plan_id: planId,
    wallet_id: walletId,
    status: "active" as const,
    created_at: NOW,
    cancelled_at: null,
    cancel_reason: null,
    ended_at: null,
  };
}

export function transaction(walletId: string, id: string = randomUUID()) {
  return {
    transaction_id: id,
    kind: "credit" as const,
    business_reference: `credit:${id}`,
    authorization_id: null,
    provider_payment_id: null,
    occurred_at: NOW,
    entries: [
      {
        entry_id: randomUUID(),
        transaction_id: id,
        account_reference: `wallet:${walletId}`,
        amount_minor: 1_000,
        currency: "SAR",
      },
      {
        entry_id: randomUUID(),
        transaction_id: id,
        account_reference: "clearing:topup",
        amount_minor: -1_000,
        currency: "SAR",
      },
    ],
  };
}

export function auditEntry() {
  return {
    actor_type: "system" as const,
    actor_id: null,
    action: "parity.probe",
    entity_type: "fulfillment",
    entity_id: randomUUID(),
    correlation_id: "corr-parity",
    metadata: {},
  };
}

/** A country, a region under it and a city in that region — the geography chain. */
export async function seedGeography(
  store: Persistence,
): Promise<{ regionId: string; cityId: string }> {
  await seedCountry(store);
  const theRegion = region();
  await store.geography.insertRegion(theRegion, NO_SCOPE);
  const theCity = city(theRegion.region_id);
  await store.geography.insertCity(theCity, NO_SCOPE);
  return { regionId: theRegion.region_id, cityId: theCity.city_id };
}

/** An organization with a country behind it, which its foreign key requires. */
export async function seedOrganization(store: Persistence): Promise<string> {
  await seedCountry(store);
  const id = randomUUID();
  await store.organization.insert(organization(id), NO_SCOPE);
  return id;
}

/* ------------------------------------------------------------------ *
 * The trust graph
 * ------------------------------------------------------------------ */

/**
 * One person's decision about another: saved, restricted or blocked.
 *
 * The reverse direction is a separate row, so a fixture never implies one.
 */
export function relationship(ownerId: string, counterpartId: string) {
  return {
    owner_identity_id: ownerId,
    counterpart_identity_id: counterpartId,
    state: "saved" as const,
    created_at: NOW,
    updated_at: NOW,
  };
}

/** A circle owned by `ownerId`, named so it passes `trust_circle_name_ck`. */
export function circle(ownerId: string, name = "Parity circle") {
  return {
    circle_id: randomUUID(),
    owner_identity_id: ownerId,
    name,
    circle_type: "personal_group" as const,
    created_at: NOW,
  };
}

/**
 * A live invitation, the shape that occupies a seat without being a member.
 *
 * `putMember` refuses an active member with no join time and an invitation with
 * no expiry, so the two fields move together here rather than per case.
 */
export function circleMember(circleId: string, memberId: string) {
  return {
    circle_id: circleId,
    member_identity_id: memberId,
    status: "invited" as const,
    invited_by_identity_id: null,
    note: null,
    hidden_from_member: false,
    invited_at: NOW,
    expires_at: LATER,
    joined_at: null,
    notification_policy: "all" as const,
  };
}

/** One line of the append-only consent log. */
export function consentEntry(actorId: string, circleId: string | null, subjectId: string | null) {
  return {
    consent_id: randomUUID(),
    circle_id: circleId,
    actor_identity_id: actorId,
    subject_identity_id: subjectId,
    action: "invite.sent",
    created_at: NOW,
  };
}

/** An endorsement with only the endorser's consent so far: the pending shape. */
export function endorsement(endorserId: string, subjectId: string) {
  return {
    endorser_identity_id: endorserId,
    subject_identity_id: subjectId,
    endorser_consented_at: NOW,
    subject_consented_at: null,
    endorser_revoked_at: null,
    subject_revoked_at: null,
    updated_at: NOW,
  };
}

// ---- finance books (migration 0030) ---------------------------------------

/** A valid account row in `book`; the code is fresh each call so fixtures never collide. */
export function financeAccount(book: FinanceBook = "market", overrides: Partial<FinanceAccount> = {}): FinanceAccount {
  return {
    account_id: randomUUID(),
    book,
    kind: "clearing",
    code: `parity:${randomUUID()}`,
    currency: "SAR",
    opened_at: NOW,
    ...overrides,
  };
}

/** Two accounts in `book`, stored, for a journal to post between. */
export async function seedBooks(store: Persistence, book: FinanceBook = "market"): Promise<[FinanceAccount, FinanceAccount]> {
  const debit = financeAccount(book);
  const credit = financeAccount(book, { kind: "fees" });
  await store.books.insertAccount(debit, NO_SCOPE);
  await store.books.insertAccount(credit, NO_SCOPE);
  return [debit, credit];
}

/**
 * A journal the live schema accepts as the next one in `book`: balanced, in
 * the book and currency of its accounts, chained to the current head, hashed.
 * `overrides` break one field; `lines` replaces the default pair.
 */
export async function financeJournal(
  store: Persistence,
  accounts: readonly [FinanceAccount, FinanceAccount],
  overrides: Partial<FinanceJournal> = {},
  lines?: ReadonlyArray<readonly [string, bigint]>,
  lineOverrides: Partial<FinanceJournalLine> = {},
): Promise<PostedJournal> {
  const book = overrides.book ?? accounts[0].book;
  const head = await store.books.headOf(book);
  const journalId = overrides.journal_id ?? randomUUID();
  const pairs = lines ?? [
    [accounts[0].account_id, 100n],
    [accounts[1].account_id, -100n],
  ];
  const built: FinanceJournalLine[] = pairs.map(([account, amount], index) => ({
    line_id: randomUUID(),
    journal_id: journalId,
    line_no: index + 1,
    account_id: account,
    amount_minor: amount,
    ...(index === 0 ? lineOverrides : {}),
  }));
  const unhashed: Omit<FinanceJournal, "hash"> = {
    journal_id: journalId,
    book,
    currency: accounts[0].currency,
    kind: "posting",
    idempotency_key: `parity:${randomUUID()}`,
    request_sha256: "a".repeat(64),
    source_reference: "parity",
    settlement_reference: null,
    reverses_journal_id: null,
    reason: null,
    line_count: built.length,
    sequence: head ? head.sequence + 1n : 1n,
    previous_journal_id: head?.journal_id ?? null,
    previous_hash: head?.hash ?? "0".repeat(64),
    posted_at: NOW,
    ...overrides,
  };
  return { journal: { ...unhashed, hash: overrides.hash ?? journalHash(unhashed, built) }, lines: built };
}

/** Writes a journal the only way the port allows: inside a transaction. */
export function postJournal(store: Persistence, posted: PostedJournal): Promise<void> {
  return store.boundary.run((scope) => store.books.insertJournal(posted.journal, posted.lines, scope));
}

// ---- finance documents (migration 0032) -----------------------------------

/** A valid invoice row in `book`: no journal, no relations. `overrides` make it anything else. */
export function financeDocument(overrides: Partial<FinanceDocument> = {}): FinanceDocument {
  return {
    document_id: randomUUID(),
    book: "market",
    kind: "invoice",
    currency: "SAR",
    amount_minor: 1_000n,
    idempotency_key: `parity:${randomUUID()}`,
    request_sha256: "b".repeat(64),
    source_reference: "parity",
    related_document_id: null,
    follows_document_id: null,
    unwound_minor: null,
    resolves_document_id: null,
    journal_id: null,
    provider: null,
    provider_reference: null,
    detail: {},
    recorded_at: NOW,
    ...overrides,
  };
}

/** A valid provider-event row: an ignored event naming no document. */
export function financeProviderEvent(overrides: Partial<FinanceProviderEvent> = {}): FinanceProviderEvent {
  return {
    event_id: randomUUID(),
    book: "market",
    provider: "tap",
    provider_event_id: `evt:${randomUUID()}`,
    payload_sha256: "c".repeat(64),
    provider_reference: null,
    verified_status: null,
    outcome: "ignored",
    document_id: null,
    received_at: NOW,
    ...overrides,
  };
}

export function insertDocument(store: Persistence, document: FinanceDocument): Promise<void> {
  return store.boundary.run((scope) => store.books.insertDocument(document, scope));
}

export function insertProviderEvent(store: Persistence, event: FinanceProviderEvent): Promise<void> {
  return store.boundary.run((scope) => store.books.insertProviderEvent(event, scope));
}

export interface SeededPayment {
  readonly invoice: FinanceDocument;
  readonly payment: FinanceDocument;
  /** Posts one more balanced journal in the payment's book and returns its id. */
  journal(): Promise<string>;
}

/** An invoice and a 1000-minor payment of it, each the way 0032 accepts them. */
export async function seedPayment(store: Persistence, book: FinanceBook = "market", provider: FinanceDocument["provider"] = null): Promise<SeededPayment> {
  const accounts = await seedBooks(store, book);
  const journal = async (): Promise<string> => {
    const posted = await financeJournal(store, accounts);
    await postJournal(store, posted);
    return posted.journal.journal_id;
  };
  const invoice = financeDocument({ book });
  await insertDocument(store, invoice);
  const payment = financeDocument({
    book,
    kind: "payment",
    related_document_id: invoice.document_id,
    journal_id: await journal(),
    provider,
    provider_reference: provider === null ? null : `chg_${randomUUID()}`,
  });
  await insertDocument(store, payment);
  return { invoice, payment, journal };
}
