/**
 * One run of the whole HTTP surface, kept as data.
 *
 * The response gate needs a **real** answer from every operation the contract
 * publishes, because the question it asks — does what CORE returns satisfy what
 * the contract says it returns — cannot be answered from a fixture written to
 * match the contract. So this drives the routes the way a client would: over
 * `router.handle`, with a bearer token, in the order the state requires, each
 * response kept under the contract's own label for the operation.
 *
 * Two rules this file follows, both learned from the parity cycles:
 *
 *  - **Every route is driven, not a chosen subset.** The gate asserts that the
 *    set of labels here equals the set of operations in the contract, so a route
 *    added later cannot quietly go unchecked, and a route removed from here
 *    cannot quietly stop being measured.
 *  - **Every call is kept as the request that produced it**, not only as the
 *    answer it got: milestone 32's retry gate re-issues each write route's own
 *    request a second time, byte-identically, and asks whether anything was
 *    created twice. A gate that re-built those requests from a list of its own
 *    would be measuring a list, and would go stale the moment a route changed
 *    what it accepts.
 *  - **State comes from CORE's own routes wherever a route can make it.** Rows
 *    are seeded through the stores only where no HTTP route creates them at all:
 *    a fulfillment is created by ingesting a market order, a reputation signal by
 *    ingesting a review, and a delivery by the outbound worker. Seeding what a
 *    route could have created would let the gate pass against a response CORE
 *    never actually produces.
 */
import { createCoreApp, type CoreApp } from "../../src/app.js";
import { FixedClock } from "../../src/platform/clock.js";
import { memoryPersistence, type Persistence } from "../../src/platform/persistence/backends.js";
import { makeEvent } from "../../src/platform/eventing/envelope.js";
import { seedCountry } from "./rows.js";

/** Exactly what was sent, so it can be sent again unchanged. */
export interface Request {
  readonly method: string;
  /** The router's template, `:name` style; `contractPath` converts it. */
  readonly template: string;
  readonly url: string;
  readonly body?: unknown;
  readonly headers: Record<string, string>;
}

export interface Answer {
  readonly label: string;
  readonly request: Request;
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
}

export interface Scenario {
  readonly core: CoreApp;
  readonly store: Persistence;
  /** Every operation's answer, by `"METHOD /contract/path"`. */
  readonly answers: ReadonlyMap<string, Answer>;
  readonly token: string;
}

const START = new Date("2026-06-01T00:00:00.000Z");
const CORR = "response-gate";

/** The contract writes templates as `{name}`; the router registers `:name`. */
export function contractPath(template: string): string {
  return template
    .split("/")
    .map((segment) => (segment.startsWith(":") ? `{${segment.slice(1)}}` : segment))
    .join("/");
}

export async function runScenario(): Promise<Scenario> {
  const clock = new FixedClock(START);
  const store = memoryPersistence(clock);
  const core = createCoreApp({ clock, persistence: store, rateLimit: false });
  const answers = new Map<string, Answer>();

  // ── a tenant, an administrator and a session, so the routes can be called ──
  await seedCountry(store);
  const registered = await core.identity.registerIdentity({
    channel_type: "web",
    external_id: "response-gate-admin",
    correlation_id: CORR,
  });
  const principalId = registered.principal.principal_id;
  const organization = await core.organization.create({
    name: "Response Gate Org",
    country_code: "SA",
    correlation_id: CORR,
  });
  const organizationId = organization.organization_id;
  await core.identity.grantMembership({
    principal_id: principalId,
    organization_id: organizationId,
    roles: ["platform_admin"],
    correlation_id: CORR,
  });
  const session = await core.identity.issueSession({
    principal_id: principalId,
    channel_type: "web",
    correlation_id: CORR,
  });
  const token = session.token;

  // Milestone 32: a `keyed` write route refuses a request that carries no
  // `Idempotency-Key`, so every non-GET call in this scenario sends one, and a
  // distinct one. Sent on all of them rather than only on the five keyed routes
  // for two reasons: this file would otherwise hold a second copy of which
  // routes are keyed, which is the duplicate source of truth the declaration
  // exists to remove; and sending a key to a route that does not read one is
  // exactly what a real client does, so the scenario measures that too. A
  // counter rather than a random string, because the gate re-sends these
  // requests and a random key would make the second run a different request.
  let keysIssued = 0;
  const retryKey = (method: string): Record<string, string> =>
    method === "GET" ? {} : { "idempotency-key": `retry-gate-${++keysIssued}` };

  const call = async (
    method: string,
    template: string,
    url: string,
    body?: unknown,
    anonymous = false,
  ): Promise<Answer> => {
    const headers = {
      ...(anonymous ? {} : { authorization: `Bearer ${token}` }),
      ...retryKey(method),
    };
    const response = await core.router.handle({
      method,
      url,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    const answer: Answer = {
      label: `${method} ${contractPath(template)}`,
      request: { method, template, url, ...(body === undefined ? {} : { body }), headers },
      status: response.status,
      body: response.body,
      headers: response.headers as Record<string, string> | undefined,
    };
    answers.set(answer.label, answer);
    return answer;
  };

  const bodyOf = <T>(answer: Answer): T => answer.body as T;

  // ── probes and metrics: unauthenticated by design ──
  await call("GET", "/health", "/health", undefined, true);
  await call("GET", "/ready", "/ready", undefined, true);
  await call("GET", "/metrics", "/metrics", undefined, true);

  // ── identity and access ──
  // Registered through its Telegram link, which `registerIdentity` marks
  // verified: the notification recipient below is refused without one, and a
  // recipient CORE cannot reach is exactly what that refusal is for.
  const identity = await call("POST", "/v1/identities", "/v1/identities", {
    channel_type: "telegram",
    external_id: "response-gate-subject",
    display_name: "Subject",
    source_system: "market",
  }, true);
  const subjectPrincipal = bodyOf<{ principal_id: string; identity_id: string }>(identity);

  // With the administrator's credential, not anonymously: since milestone 31
  // issuing a session requires `session.issue`, which `platform_admin` holds and
  // an unauthenticated caller does not. Driven anonymously this now answers
  // `401`, and the response gate would be checking the refusal's schema instead
  // of the issued session's.
  const issued = await call("POST", "/v1/sessions", "/v1/sessions", {
    principal_id: subjectPrincipal.principal_id,
    channel_type: "telegram",
  });
  const issuedSession = bodyOf<{ session_id: string }>(issued);

  await call("GET", "/v1/sessions/current", "/v1/sessions/current");
  // The identity a product reads back before linking a resource to it.
  await call("GET", "/v1/identities/:identity_id", `/v1/identities/${subjectPrincipal.identity_id}`);
  // Somebody else's session, which needs `identity.write` — also the
  // administrator's. A caller ending its own session would leave every later
  // call in this scenario holding a revoked token.
  await call("POST", "/v1/sessions/revoke", "/v1/sessions/revoke", {
    session_id: issuedSession.session_id,
  });
  await call("POST", "/v1/access/check", "/v1/access/check", {
    permission: "organization.read",
    organization_id: organizationId,
  });
  await call("POST", "/v1/tools/access/check", "/v1/tools/access/check", {
    permission: "tools.execute",
    organization_id: organizationId,
  });
  await call("POST", "/v1/memberships", "/v1/memberships", {
    principal_id: subjectPrincipal.principal_id,
    organization_id: organizationId,
    roles: ["org_member"],
  });

  // ── organizations ──
  const created = await call("POST", "/v1/organizations", "/v1/organizations", {
    name: "Second Org",
    country_code: "SA",
  });
  await call(
    "GET",
    "/v1/organizations/:organization_id",
    `/v1/organizations/${organizationId}`,
  );

  // ── money ──
  const wallet = await call("POST", "/v1/wallets", "/v1/wallets", {
    owner_type: "organization",
    owner_id: organizationId,
    currency: "SAR",
  });
  const walletId = bodyOf<{ wallet_id: string }>(wallet).wallet_id;
  await core.money.credit({
    wallet_id: walletId,
    amount_minor: 100_000,
    business_reference: "response-gate-funding",
    correlation_id: CORR,
  });
  await call("GET", "/v1/wallets/:wallet_id/balance", `/v1/wallets/${walletId}/balance`);

  const authorize = async (reference: string): Promise<string> => {
    const held = await call("POST", "/v1/payment-authorizations", "/v1/payment-authorizations", {
      wallet_id: walletId,
      amount_minor: 5_000,
      business_reference: reference,
    });
    return bodyOf<{ authorization_id: string }>(held).authorization_id;
  };

  const toCapture = await authorize("response-gate-capture");
  await call(
    "POST",
    "/v1/payment-authorizations/:authorization_id/capture",
    `/v1/payment-authorizations/${toCapture}/capture`,
    { amount_minor: 2_000, capture_reference: "response-gate-capture-1" },
  );
  await call(
    "POST",
    "/v1/payment-authorizations/:authorization_id/refund",
    `/v1/payment-authorizations/${toCapture}/refund`,
    { refund_reference: "response-gate-refund-1", reason: "customer_cancelled", amount_minor: 1_000 },
  );
  const toVoid = await authorize("response-gate-void");
  await call(
    "POST",
    "/v1/payment-authorizations/:authorization_id/void",
    `/v1/payment-authorizations/${toVoid}/void`,
    { reason: "expired_hold" },
  );

  // ── geography ──
  await call("POST", "/v1/geography/countries", "/v1/geography/countries", {
    country_code: "QA",
    name: "Qatar",
    default_currency: "QAR",
  });
  await call("GET", "/v1/geography/countries", "/v1/geography/countries");
  const region = await call("POST", "/v1/geography/regions", "/v1/geography/regions", {
    country_code: "SA",
    code: "MK",
    name: "Mecca Region",
  });
  const regionId = bodyOf<{ region_id: string }>(region).region_id;
  await call(
    "GET",
    "/v1/geography/countries/:country_code/regions",
    "/v1/geography/countries/SA/regions",
  );
  const city = await call("POST", "/v1/geography/cities", "/v1/geography/cities", {
    region_id: regionId,
    name: "Jeddah",
    latitude: 21.5,
    longitude: 39.2,
  });
  const cityId = bodyOf<{ city_id: string }>(city).city_id;
  await call("GET", "/v1/geography/regions/:region_id/cities", `/v1/geography/regions/${regionId}/cities`);
  await call("POST", "/v1/geography/service-areas", "/v1/geography/service-areas", {
    city_id: cityId,
    name: "Central",
    radius_metres: 20_000,
    centre_latitude: 21.5,
    centre_longitude: 39.2,
  });
  await call(
    "GET",
    "/v1/geography/service-areas/resolve",
    "/v1/geography/service-areas/resolve?latitude=21.5&longitude=39.2",
  );

  // ── plans and subscriptions ──
  const plan = await call("POST", "/v1/plans", "/v1/plans", {
    code: "response-gate-plan",
    name: "Response Gate Plan",
    currency: "SAR",
    amount_minor: 1_000,
    billing_interval: "month",
    interval_count: 1,
    grants: [{ feature_key: "deliveries", limit_value: 100 }],
  });
  const planId = bodyOf<{ plan_id: string }>(plan).plan_id;
  await call("POST", "/v1/plans/:plan_id/activate", `/v1/plans/${planId}/activate`);
  await call("GET", "/v1/plans", "/v1/plans");
  await call("GET", "/v1/plans/:plan_id", `/v1/plans/${planId}`);

  const retiring = await call("POST", "/v1/plans", "/v1/plans", {
    code: "response-gate-plan-retired",
    name: "Retired Plan",
    currency: "SAR",
    amount_minor: 1_000,
    billing_interval: "month",
    grants: [{ feature_key: "deliveries", limit_value: null }],
  });
  const retiringId = bodyOf<{ plan_id: string }>(retiring).plan_id;
  await call("POST", "/v1/plans/:plan_id/activate", `/v1/plans/${retiringId}/activate`);
  await call("POST", "/v1/plans/:plan_id/retire", `/v1/plans/${retiringId}/retire`);

  const subscription = await call("POST", "/v1/subscriptions", "/v1/subscriptions", {
    owner_type: "organization",
    owner_id: organizationId,
    plan_id: planId,
    wallet_id: walletId,
  });
  const subscribed = bodyOf<{ subscription_id: string; period?: { period_id: string } }>(subscription);
  const subscriptionId = subscribed.subscription_id;
  await call("POST", "/v1/subscriptions/:subscription_id/usage", `/v1/subscriptions/${subscriptionId}/usage`, {
    feature_key: "deliveries",
    quantity: 1,
    usage_reference: "response-gate-usage-1",
  });
  await call("GET", "/v1/subscriptions/:subscription_id", `/v1/subscriptions/${subscriptionId}`);

  const periods = await store.subscription.listPeriods(subscriptionId);
  const periodId = periods[periods.length - 1]!.period_id;
  await call(
    "POST",
    "/v1/subscription-periods/:period_id/collect",
    `/v1/subscription-periods/${periodId}/collect`,
  );
  await call("POST", "/v1/subscriptions/:subscription_id/cancel", `/v1/subscriptions/${subscriptionId}/cancel`, {
    reason: "customer_request",
  });

  // ── eventing ──
  // A market service token: `POST /v1/events` refuses a caller asserting another
  // system's events, so the administrator cannot post a `market.*` fact.
  const market = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: "wasla-market-credential",
    display_name: "wasla-market",
    service_name: "wasla-market",
    correlation_id: CORR,
  });
  await core.identity.grantMembership({
    principal_id: market.principal.principal_id,
    organization_id: organizationId,
    roles: ["service"],
    correlation_id: CORR,
  });
  const marketSession = await core.identity.issueSession({
    principal_id: market.principal.principal_id,
    channel_type: "partner_api",
    correlation_id: CORR,
  });

  const post = async (template: string, url: string, body: unknown, bearer: string) => {
    const headers = { authorization: `Bearer ${bearer}`, ...retryKey("POST") };
    const response = await core.router.handle({
      method: "POST",
      url,
      headers,
      body,
    });
    const answer: Answer = {
      label: `POST ${contractPath(template)}`,
      request: { method: "POST", template, url, body, headers },
      status: response.status,
      body: response.body,
      headers: response.headers as Record<string, string> | undefined,
    };
    answers.set(answer.label, answer);
    return answer;
  };

  // ── account links (ADR 0027): a product's own service credential ──
  const asMarket = async (method: string, template: string, url: string, body?: unknown) => {
    const headers = { authorization: `Bearer ${marketSession.token}`, ...retryKey(method) };
    const response = await core.router.handle({ method, url, headers, ...(body === undefined ? {} : { body }) });
    const answer: Answer = {
      label: `${method} ${contractPath(template)}`,
      request: { method, template, url, ...(body === undefined ? {} : { body }), headers },
      status: response.status,
      body: response.body,
      headers: response.headers as Record<string, string> | undefined,
    };
    answers.set(answer.label, answer);
    return answer;
  };
  // Two accounts: one linked and unlinked, one linked and left active. The
  // order matters to the files that re-send what was recorded: the last
  // recorded link is the one still standing, so a re-send is a true retry and
  // not a re-link after an unlink (which correctly creates a new row).
  await asMarket("POST", "/v1/account-links", "/v1/account-links", {
    account_id: "response-gate-former-account",
    channel_type: "telegram",
    external_id: "response-gate-former-subject",
    verified_at: START.toISOString(),
  });
  await asMarket("POST", "/v1/account-links/unlink", "/v1/account-links/unlink", {
    account_id: "response-gate-former-account",
    reason: "response gate",
  });
  // ADR 0035: the product then erases the person behind the former account,
  // so the unlinked row's raw basis becomes a marker. Idempotent, so a file
  // that re-sends this request gets the same 200 with zero counts.
  await asMarket("POST", "/v1/account-links/erase", "/v1/account-links/erase", {
    account_id: "response-gate-former-account",
    reason: "response gate",
  });
  await asMarket("POST", "/v1/account-links", "/v1/account-links", {
    account_id: "response-gate-account",
    channel_type: "telegram",
    external_id: "response-gate-subject",
    verified_at: START.toISOString(),
  });
  await asMarket(
    "GET",
    "/v1/account-links/:account_id",
    "/v1/account-links/response-gate-account",
  );

  // ── MOVE's legacy erase path (ADR 0035): MOVE's own service credential ──
  const move = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: "wasla-move-credential",
    display_name: "wasla-move",
    service_name: "wasla-move",
    correlation_id: CORR,
  });
  await core.identity.grantMembership({
    principal_id: move.principal.principal_id,
    organization_id: organizationId,
    roles: ["service"],
    correlation_id: CORR,
  });
  const moveSession = await core.identity.issueSession({
    principal_id: move.principal.principal_id,
    channel_type: "partner_api",
    correlation_id: CORR,
  });
  await core.identity.registerIdentity({
    channel_type: "telegram",
    external_id: "response-gate-move-subject",
    source_system: "wasla-move",
    legacy_id: "response-gate-move-user",
    correlation_id: CORR,
  });
  {
    const url = "/v1/legacy-identities/erase";
    const body = { legacy_id: "response-gate-move-user", reason: "response gate" };
    const headers = { authorization: `Bearer ${moveSession.token}`, ...retryKey("POST") };
    const response = await core.router.handle({ method: "POST", url, headers, body });
    answers.set(`POST ${url}`, {
      label: `POST ${url}`,
      request: { method: "POST", template: url, url, body, headers },
      status: response.status,
      body: response.body,
      headers: response.headers as Record<string, string> | undefined,
    });
  }

  // ── account-link review (ADR 0031) ──
  // A conflict is made against the account linked above, on a different
  // verified channel, so the case is real. The refused call is not recorded:
  // the contract's successful `POST /v1/account-links` answer above is the one
  // the response gate must keep checking.
  const conflict = await core.router.handle({
    method: "POST",
    url: "/v1/account-links",
    headers: { authorization: `Bearer ${marketSession.token}` },
    body: {
      account_id: "response-gate-account",
      channel_type: "telegram",
      external_id: "response-gate-other-subject",
      verified_at: START.toISOString(),
    },
  });
  const reviewCaseId = (conflict.body as { details?: { review_case_id?: string } }).details?.review_case_id;
  if (!reviewCaseId) throw new Error("the response-gate scenario could not open a review case");
  await call("GET", "/v1/account-link-review-cases", "/v1/account-link-review-cases");
  await call(
    "GET",
    "/v1/account-link-review-cases/:review_case_id",
    `/v1/account-link-review-cases/${reviewCaseId}`,
  );
  await call(
    "POST",
    "/v1/account-link-review-cases/:review_case_id/assign",
    `/v1/account-link-review-cases/${reviewCaseId}/assign`,
    { reviewer_principal_id: principalId },
  );
  await call(
    "POST",
    "/v1/account-link-review-cases/:review_case_id/information-request",
    `/v1/account-link-review-cases/${reviewCaseId}/information-request`,
    { reason: "response gate asks for proof" },
  );
  await call(
    "POST",
    "/v1/account-link-review-cases/:review_case_id/information-response",
    `/v1/account-link-review-cases/${reviewCaseId}/information-response`,
    { reason: "response gate records the proof" },
  );
  await call(
    "POST",
    "/v1/account-link-review-cases/:review_case_id/decision",
    `/v1/account-link-review-cases/${reviewCaseId}/decision`,
    { decision: "dismissed", reason: "response gate decides" },
  );
  await call(
    "POST",
    "/v1/account-link-review-cases/:review_case_id/appeal",
    `/v1/account-link-review-cases/${reviewCaseId}/appeal`,
    { reason: "response gate appeals" },
  );

  const orderReference = "response-gate-order";
  await post(
    "/v1/events",
    "/v1/events",
    makeEvent({
      event_type: "market.order.created",
      version: 1,
      producer: "wasla-market",
      occurred_at: START,
      correlation_id: CORR,
      entity_type: "order",
      entity_id: orderReference,
      payload: {
        organization_id: organizationId,
        order_id: orderReference,
        requested_service: "delivery",
      },
    }),
    marketSession.token,
  );

  const subscriptionAnswer = await call(
    "POST",
    "/v1/event-subscriptions",
    "/v1/event-subscriptions",
    {
      subscriber: "move",
      event_type: "core.money.credited",
      endpoint_url: "https://move.wasla.internal/hooks/core",
      signing_secret: "a-secret-long-enough-to-sign-with",
    },
  );
  const deliverySubscriptionId = bodyOf<{ subscription_id: string }>(subscriptionAnswer).subscription_id;
  await call("GET", "/v1/event-subscriptions", "/v1/event-subscriptions");
  await call(
    "POST",
    "/v1/event-subscriptions/:subscription_id/deactivate",
    `/v1/event-subscriptions/${deliverySubscriptionId}/deactivate`,
  );
  await call(
    "POST",
    "/v1/event-subscriptions/:subscription_id/activate",
    `/v1/event-subscriptions/${deliverySubscriptionId}/activate`,
  );

  // A queued delivery, produced by CORE's own relay rather than seeded: a credit
  // publishes `core.money.credited`, which the subscription above matches, and
  // the publisher queues the delivery the listing then answers with.
  await core.money.credit({
    wallet_id: walletId,
    amount_minor: 1_000,
    business_reference: "response-gate-funding-2",
    correlation_id: CORR,
  });
  await core.publisher.drainOnce();
  await call("GET", "/v1/event-deliveries/undelivered", "/v1/event-deliveries/undelivered");

  // ── fulfillment: the market order became one when the dispatcher ran ──
  await core.dispatcher.drainOnce();
  const fulfillment = await core.fulfillment.findByOrderReference(orderReference);
  if (fulfillment === undefined) throw new Error("the market order created no fulfillment");
  const fulfillmentId = fulfillment.fulfillment_id;
  await call("GET", "/v1/fulfillments/:fulfillment_id", `/v1/fulfillments/${fulfillmentId}`);
  await call("POST", "/v1/fulfillments/:fulfillment_id/cancel", `/v1/fulfillments/${fulfillmentId}/cancel`, {
    reason: "customer_cancelled",
  });
  // Two more fulfillments, so the three reconciliation reads answer with real
  // rows instead of an empty page. An empty `items` array satisfies any item
  // schema, so a gate measured against one would document nothing:
  //
  //  - `decision` is cancelled after part of its hold was captured, which is
  //    exactly `financial_disposition: decision_required` (blocker B-20): it
  //    appears in the pending-decision queue and, because a fulfillment that is
  //    not finished with money is not consistent, in the defect queue too.
  //  - `stale` stays open while its hold is voided underneath it, which is the
  //    cross-module contradiction the stale-hold read exists to find.
  const decisionAuth = await authorize("response-gate-decision");
  const staleAuth = await authorize("response-gate-stale");
  const secondOrder = "response-gate-order-decision";
  const thirdOrder = "response-gate-order-stale";
  for (const [reference, authorizationId] of [
    [secondOrder, decisionAuth],
    [thirdOrder, staleAuth],
  ] as const) {
    await post(
      "/v1/events",
      "/v1/events",
      makeEvent({
        event_type: "market.order.created",
        version: 1,
        producer: "wasla-market",
        occurred_at: START,
        correlation_id: CORR,
        entity_type: "order",
        entity_id: reference,
        payload: {
          organization_id: organizationId,
          order_id: reference,
          requested_service: "delivery",
          payment_authorization_id: authorizationId,
        },
      }),
      marketSession.token,
    );
  }
  await core.dispatcher.drainOnce();
  const decisionFulfillment = await core.fulfillment.findByOrderReference(secondOrder);
  const staleFulfillment = await core.fulfillment.findByOrderReference(thirdOrder);
  if (decisionFulfillment === undefined || staleFulfillment === undefined) {
    throw new Error("a funded market order created no fulfillment");
  }
  await call(
    "POST",
    "/v1/payment-authorizations/:authorization_id/capture",
    `/v1/payment-authorizations/${decisionAuth}/capture`,
    { amount_minor: 2_000, capture_reference: "response-gate-capture-2" },
  );
  await call(
    "POST",
    "/v1/fulfillments/:fulfillment_id/cancel",
    `/v1/fulfillments/${decisionFulfillment.fulfillment_id}/cancel`,
    { reason: "customer_cancelled" },
  );
  await call(
    "POST",
    "/v1/payment-authorizations/:authorization_id/void",
    `/v1/payment-authorizations/${staleAuth}/void`,
    { reason: "expired_hold" },
  );
  await call(
    "GET",
    "/v1/fulfillments/reconciliation/inconsistent",
    `/v1/fulfillments/reconciliation/inconsistent?organization_id=${organizationId}`,
  );
  await call(
    "GET",
    "/v1/fulfillments/reconciliation/pending-financial-decision",
    `/v1/fulfillments/reconciliation/pending-financial-decision?organization_id=${organizationId}`,
  );
  await call(
    "GET",
    "/v1/fulfillments/reconciliation/stale-holds",
    `/v1/fulfillments/reconciliation/stale-holds?organization_id=${organizationId}`,
  );

  // ── reputation: signals arrive as events, so one is ingested and dispatched ──
  await post(
    "/v1/events",
    "/v1/events",
    makeEvent({
      event_type: "market.review.rated",
      version: 1,
      producer: "wasla-market",
      occurred_at: START,
      correlation_id: CORR,
      entity_type: "review",
      entity_id: "response-gate-review-1",
      payload: {
        review_reference: "response-gate-review-1",
        organization_id: organizationId,
        subject_type: "identity",
        subject_id: subjectPrincipal.identity_id,
        rating: 5,
        rated_at: START.toISOString(),
      },
    }),
    marketSession.token,
  );
  await core.dispatcher.drainOnce();
  await call(
    "GET",
    "/v1/reputation/:subject_type/:subject_id",
    `/v1/reputation/identity/${subjectPrincipal.identity_id}?organization_id=${organizationId}`,
  );
  await call(
    "GET",
    "/v1/reputation/:subject_type/:subject_id/signals",
    `/v1/reputation/identity/${subjectPrincipal.identity_id}/signals?organization_id=${organizationId}`,
  );

  // ── notifications ──
  const recipient = await call(
    "POST",
    "/v1/notification-recipients",
    "/v1/notification-recipients",
    {
      organization_id: organizationId,
      event_type: "core.fulfillment.completed",
      identity_id: subjectPrincipal.identity_id,
      channel: "telegram",
      correlation_id: CORR,
    },
  );
  const recipientId = bodyOf<{ recipient_id: string }>(recipient).recipient_id;
  await call("GET", "/v1/notification-recipients", "/v1/notification-recipients");
  await call(
    "POST",
    "/v1/notification-recipients/:recipient_id/deactivate",
    `/v1/notification-recipients/${recipientId}/deactivate`,
    { correlation_id: CORR },
  );
  await call("GET", "/v1/notifications", "/v1/notifications");

  // ── trust: the graph a person keeps ──
  // Handles for the two people the routes name: the caller's own card and the
  // circle they create. No handle here means no card, which is a 404 nobody
  // asked for, so both are assigned before the reads run.
  const adminIdentityId = registered.identity.identity_id;
  const adminHandle = await core.identity.assignPublicHandle(adminIdentityId, CORR);
  const createdCircle = await call("POST", "/v1/trust/commands", "/v1/trust/commands", {
    command: "circle.create",
    name: "Response Gate Circle",
  });
  const circleId = bodyOf<{ circle_id: string }>(createdCircle).circle_id;
  await call("GET", "/v1/trust/overview", "/v1/trust/overview");
  await call("GET", "/v1/trust/people/:wasla_code", `/v1/trust/people/${adminHandle.wasla_code}`);
  await call("GET", "/v1/trust/circles/:circle_id", `/v1/trust/circles/${circleId}`);

  // Recorded for its own label; nothing later needs the second organization.
  void created;

  return { core, store, answers, token };
}
