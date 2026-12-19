# سجل العقود المركزي لمنظومة WASLA (Contract Registry)

> **الحالة:** نافذ · **آخر تحقق:** 2026-12-13 · **المالك:** wasla-core · **يكمّل:** `docs/architecture/stage-0/CONTRACT_OWNERSHIP.md` (ملكية عقود الأحداث داخل Core) و`docs/event-catalog.md` (الكتالوج المفصّل).
>
> هذه الوثيقة هي السجل **العابر للمستودعات**: كل عقد يعبر حدود مستودع، ومن يملكه، ومن يستهلكه، وكيف يُختبر التوافق قبل الدمج. لا تكرر الحقول، بل تحيل إلى المصدر المرجعي في الشجرة.

## ١. القواعد

| # | القاعدة | كيف تُفرض |
| --- | --- | --- |
| R-1 | الهوية والجلسات والعضويات والتفويض ملك Core وحده. لا يبني أي مستودع آخر هوية موازية ولا منطق صلاحيات خاص بها | Market: `CoreSessionVerifier` و`CoreIdentityDirectory` (D-STORE-IDENTITY). Trust: `coreSessionAuthenticator`. Move Pro: الربط عبر `move.identity.linked` |
| R-2 | المُصدر يملك شكل العقد، والمستهلك لا يفرضه (C-1 في CONTRACT_OWNERSHIP) | مراجعة PR في المستودع المالك |
| R-3 | النسخة جزء من الاسم (`.v1`). التغيير الكاسر يتطلب `.v2` يعيش بجانب `.v1` حتى إعلان إيقافه | `npm run check:contracts` في Core |
| R-4 | تغيير عقد مشترك لا يُدمج قبل أن تمر فحوص توافق المستهلكين المؤتمتة عليه | §٣ أدناه: وظيفة `Consumer compatibility (wasla-market core-e2e)` في Core، وحارس `pin-fresh.sh` في Market |
| R-5 | المستهلك يفشل مغلقًا: انقطاع Core أو انتهاء المهلة أو رد خارج العقد يؤدي إلى الرفض (503/401)، ولا يُعامل أبدًا كسماح أو كـ"غير موجود" | اختبارات S15 وS25 في Market، و`tests/` في Trust |
| R-6 | السجل بيانات لا وثيقة: `contracts/registry.json` هو المصدر، والجدول في §٢-د مولَّد منه. وجود مستهلك غير مسجَّل، أو دليل لم يعد يشير إلى العقد، أو نسخة منقولة انحرفت، أو نسخة منقولة غير مسجَّلة (X3)، أو بصمة `schemas/PIN.json` لا تطابق الملفات أو Core عند الالتزام المثبّت (X3)، أو تثبيت Core تغيّرت بعده — دلاليًا، عمليةً عملية في HTTP ومع الغلاف للأحداث — عقود يستعملها المستهلك (X4)، أو ادّعاء Core إنتاجًا/استهلاكًا لا يطابق `src/` (L4: نوع الحدث مُصدَر في `src/`، أو مسجَّل في `normalize.ts` و`app.ts`، ولكل عملية HTTP مسار)، أو تغيير كاسر لعقد له مستهلك أو نسخة منقولة مقارنةً بالقاعدة التي سيُدمج فيها (C1: إضافة خاصية أو حالة استجابة أو معامل اختياري فقط تُعدّ إضافة؛ تغيير `required` أو `enum` أو النوع أو إضافة/حذف قيد = كسر يتطلب إصدارًا جديدًا) = فشل. الاستثناء الوحيد إعفاء في `registry.waivers` (نوع `pin` أو `vendored`، SHA كامل، سبب ≥ 8 كلمات، انتهاء خلال 30 يومًا)؛ الإعفاء المنتهي أو غير المستعمل يفشل، ولا إعفاء من تغيير كاسر | `scripts/check-contract-registry.mjs`: محليًا ضمن `npm run check:contracts`، وعبر المستودعات الخمسة في `.github/workflows/contract-registry.yml` (كل PR وpush ويوميًا) |
| R-7 | **التقاعد بقرار المالك، لا `/v2`:** حين يقرّر المالك إزالة سطح بلا طبقة توافق (مثل قرار §6.2 في 2026-12-19) لا يُنشر `.v2` ولا يُتجاوز الفحص؛ يُسجَّل كل سطح مُزال في `registry.retired` بدقّة (عقد كامل، أو خاصية، أو قيمة `enum`) مع `decision` و`date` و`pr` و`since`. C1 وX4 يقبلان الإزالة أو التضييق **فقط** إن طابقها مدخل حرفيًا؛ كل كسر غير مدرج يفشل كما كان. تفاصيل §٥ | `scripts/check-contract-registry.mjs` (R0–R2) و`scripts/lib/contract-retire.mjs`؛ الاختبارات `tests/contract-registry-retired.test.ts` |

## ٢. السجل

الأعمدة: **العقد** · **المالك** · **المستهلكون** · **النسخة** · **التوافق العكسي** · **المصادقة/التفويض** · **الأخطاء** · **إعادة المحاولة** · **المهلة** · **سلوك الفشل** · **الاختبار**.

### ٢-أ. واجهات HTTP في Core (`contracts/openapi/core-v1.yaml`)

| العقد | المستهلكون | المصادقة/التفويض | الأخطاء | إعادة المحاولة / المهلة | سلوك الفشل عند المستهلك | الاختبار ضد Core حقيقي |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /v1/identities` (resolve) | Market (`CoreClient.resolveIdentity`) | رمز خدمة، والدور `service` | `docs/error-vocabulary.md` | متساوي الأثر حسب `(channel_type, external_id)`. Market: إعادتان، ومهلة 5000ms | 503 | Market S1 وS18 (core-e2e) |
| `GET /v1/identities/{id}` | Market (`getIdentity` لربط مالك المتجر) | رمز خدمة يحمل `identity.read`. **غير محصور بالمنظمة** (ملاحظة مفتوحة في `CORE_INTEGRATION.md` §5-أ لدى Market) | 404 يعني `null`، وأي رد آخر يرمي خطأ | GET متساوي الأثر. إعادتان، ومهلة 5000ms | لا يُكتب ربط لم يُتحقق منه، والنتيجة 503 | Market S23 وS24 وS25 |
| `GET /v1/sessions/current` | Market (`CoreSessionVerifier`) وTrust (`coreSessionAuthenticator`) | Bearer الجلسة نفسها | 401 يعني رفضًا، وغيره يعني تعذّرًا | Market: إعادتان، ومهلة 5000ms. Trust: لا إعادة، ومهلة 3000ms (`CORE_TIMEOUT_MS` بين 100 و30000) | 401 للرمز غير الصالح، و503 لانقطاع Core أو رد خارج العقد. لا ذاكرة مؤقتة | Market S2 وS3 وS3b. Trust: انظر §٤ |
| `POST /v1/sessions`, `POST /v1/sessions/revoke` | Market | رمز خدمة (`session.issue`) | كما سبق | الإصدار متساوي الأثر حسب المفتاح | 503 | Market S2 وS3 |
| `POST /v1/access/check` | Market | رمز خدمة. Core يقرر، وMarket لا يكرر السياسة | `allowed:false` قرار وليس خطأ | متساوي الأثر | الرفض عند التعذر | Market S4 إلى S7b |
| `POST /v1/events` | Market (`submitEvent`) وMove Pro (ناقل الأحداث، معطّل افتراضيًا) وTrust (ناقل الصادر `trust.*`، معطّل افتراضيًا، §٢-١) | رمز خدمة (`events.submit`). Core يرفض الأنواع التي لا يملكها المُصدر (S21) | `docs/documented-refusals.md` | متساوي الأثر حسب `event_id` | يبقى في Outbox المُصدر ويُعاد | Market S10 وS16 وS21، والمسار عبر النظامين `core-cross-system` (6). Trust: `tests/core-live/events-ingress.test.ts` ضد Core حقيقي |
| `GET /v1/reputation/...`, `GET /v1/trust/overview` | Market | رمز خدمة أو جلسة مستخدم | كما سبق | GET | 503 | Market S14 |

### ٢-١. غلاف أحداث Trust (`wasla-trust`, `trust.*`)

منذ #128 تقبل حافة Core (`INGRESS_PRODUCERS` في `src/platform/eventing/ingress.ts`) المنتج `wasla-trust` بالبادئة `trust.*` وحدها، بينما يسرد الغلاف العام `contracts/events/envelope.schema.json` المنتجين `wasla-core|wasla-move|wasla-market` فقط. هذا مقصود لا انحراف:

- **توسيع الغلاف العام كسر بقاعدة R-3/C1** (إضافة قيمة إلى `enum` وتغيير `pattern`)، وMove Pro ينسخه (`vendored`)، وكل مستهلك أحداث يعتمد عليه. لذلك لم يُوسَّع.
- **بديله:** كل نوع `trust.*` تقبله الحافة له مخطط غلاف كامل مستقل مالكه `wasla-trust` (اليوم `trust.verification.changed.v1`)، حقوله حقول الغلاف العام نفسها ومغلق، و`producer` و`event_type` فيه ثوابت، و`grants_permissions` ثابت `false`.
- **الفرض الآلي:** `tests/trust-envelope-admission.test.ts` يفشل إن أُضيف منتج إلى الحافة خارج الغلاف العام، أو قُبل نوع `trust.*` بلا مدخل في السجل أو بمخطط لا يغلّفه كاملًا، أو لم يعد `grants_permissions` ثابتًا `false`.
- **Core لا يمرّر `trust.*` إلى منتجات أخرى:** الاشتراكات تسلّم صادر Core نفسه فقط، فلا مستهلك للغلاف العام يستلم حدث Trust.
- **وصول الحدث مُثبَت عبر HTTP حقيقي (CI فقط، لا نشر):** `tests/core-live/outbox-relay-e2e.test.ts` في Trust (#82) يحمل انتقال تحقّق حقيقيًا من PostgreSQL في Trust عبر الناقل إلى Core حقيقي حتى صف `inbound_event` بحالة `processed`، ومسجَّل طرفًا في `POST /v1/events` و`trust.verification.changed.v1`.
- **إن احتاج منتج ثالث استلام أحداث Trust عبر Core** فذلك غلاف عام جديد (`envelope.v2`) بقرار مالك، يعيش بجانب الحالي (R-3).

### ٢-ب. السجل الآلي الكامل (مولَّد — لا يُحرَّر يدويًا)

كل عقد منشور في Core (أحداث، إشعارات، أدوات، وكل عملية OpenAPI) له صف هنا. الحالات: `implemented` (شفرة إنتاج تشير إلى العقد، والمسار مذكور في السجل ويُتحقق منه آليًا)، `test-only` (اختبارات أو سكربتات تشغيل حيّة فقط)، `simulated` (محاكاة بدل التكامل)، `deferred`/`planned` (فجوة معلنة مع سببها في `note`). لتحديثه: `node scripts/check-contract-registry.mjs --repos <مجلد النسخ> --suggest` ثم `--write`.

<!-- registry:begin (generated by scripts/check-contract-registry.mjs --write; do not edit) -->
| العقد | النوع | المالك | النسخة | المنتجون | المستهلكون | محاكيات/اختبار فقط | الاختبار عبر المستودعات |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `core.fulfillment.cancelled.v1` | event | core | v1 | core (implemented) | market (implemented)، move-pro (implemented) | — | market:`services/delivery/src/__tests__/core-bridge.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>move-pro:`deferred/core-integration/migrations/20260911100100_w5_core_inbox_move_outbox.sql` |
| `core.fulfillment.completed.v1` | event | core | v1 | core (implemented) | market (implemented) | — | market:`services/delivery/src/__tests__/core-bridge.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `core.fulfillment.created.v1` | event | core | v1 | core (implemented) | market (implemented)، move-pro (implemented) | — | market:`services/delivery/src/__tests__/core-bridge.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>move-pro:`deferred/core-integration/migrations/20260911100100_w5_core_inbox_move_outbox.sql` |
| `core.fulfillment.dispatched.v1` | event | core | v1 | core (implemented) | market (implemented) | — | market:`packages/core-client/src/__tests__/client.test.ts`<br>market:`services/delivery/src/__tests__/core-bridge.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `core.fulfillment.executed_after_cancellation.v1` | event | core | v1 | core (implemented) | market (implemented) | — | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `core.identity.account_link_review.opened.v1` | event | core | v1 | core (implemented) | trust (planned) | — | trust:`tests/core-pin.test.ts` |
| `core.identity.verified.v1` | event | core | v1 | core (implemented) | trust (implemented) | — | trust:`tests/conformance/core-identity-events.test.ts`<br>trust:`tests/core-live/identity-events.test.ts`<br>trust:`tests/pg/schema.test.ts` |
| `core.money.credited.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.notification.issued.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.payment.authorized.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.payment.captured.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | market (test-only)، move-pro (test-only) | market:`packages/core-client/src/__tests__/client.test.ts`<br>move-pro:`deferred/core-integration/tests/wasla-fulfillment-lifecycle.test.ts`<br>move-pro:`tests/unit/gateway-core-event-intake.test.ts` |
| `core.payment.refunded.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.payment.voided.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.reputation.signal_recorded.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.reputation.signal_retracted.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.subscription.cancelled.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.subscription.created.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.subscription.expired.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.subscription.past_due.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.subscription.period_settled.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `core.subscription.renewed.v1` | event | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `GET /health` | http | core | v1 | core | عامّ (منصّات التشغيل) | — | — |
| `GET /metrics` | http | core | v1 | core | عامّ (منصّات التشغيل) | — | — |
| `GET /ready` | http | core | v1 | core | عامّ (منصّات التشغيل) | — | — |
| `GET /v1/account-link-review-cases` | http | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `GET /v1/account-link-review-cases/{review_case_id}` | http | core | v1 | core (implemented) | trust (implemented) | move-pro (test-only) | trust:`tests/conformance/core-links.test.ts`<br>trust:`tests/core-live/account-links.test.ts`<br>move-pro:`tests/unit/core-account-link-client.test.ts` |
| `GET /v1/account-links/{account_id}` | http | core | v1 | core | market (planned)، trust (planned) | move-pro (test-only) | move-pro:`tests/unit/core-account-link-client.test.ts`<br>move-pro:`tests/core-live/core-account-link-live.test.ts` |
| `GET /v1/event-deliveries/undelivered` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/event-subscriptions` | http | core | v1 | core | لا مستهلك خارجي | market (test-only)، move-pro (test-only)، trust (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>move-pro:`scripts/live/core-interop-live.ts`<br>trust:`scripts/ci/core-live/up.sh` |
| `GET /v1/fulfillments/{fulfillment_id}` | http | core | v1 | core | لا مستهلك خارجي | market (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `GET /v1/fulfillments/reconciliation/inconsistent` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/fulfillments/reconciliation/pending-financial-decision` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/fulfillments/reconciliation/stale-holds` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/geography/countries` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/geography/countries/{country_code}/regions` | http | core | v1 | core | move-pro (planned) | — | — |
| `GET /v1/geography/regions/{region_id}/cities` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/geography/service-areas/resolve` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/identities/{identity_id}` | http | core | v1 | core | market (implemented) | — | market:`services/marketplace/src/__tests__/core-owner-http.integration.test.ts`<br>market:`services/marketplace/src/__tests__/customer-reviews-core.e2e.test.ts` |
| `GET /v1/notification-recipients` | http | core | v1 | core | لا مستهلك خارجي | market (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `GET /v1/notifications` | http | core | v1 | core | لا مستهلك خارجي | market (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `GET /v1/organizations/{organization_id}` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/plans` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/plans/{plan_id}` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/reputation/{subject_type}/{subject_id}` | http | core | v1 | core | market (deferred) | — | — |
| `GET /v1/reputation/{subject_type}/{subject_id}/signals` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/sessions/current` | http | core | v1 | core | market (deferred)، trust (implemented)، tools (implemented) | — | trust:`tests/core-auth.test.ts`<br>trust:`tests/core-live/real-core.test.ts`<br>tools:`tests/identity.test.ts` |
| `GET /v1/subscriptions/{subscription_id}` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/trust/circles/{circle_id}` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/trust/overview` | http | core | v1 | core | market (deferred) | — | — |
| `GET /v1/trust/people/{wasla_code}` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `GET /v1/wallets/{wallet_id}/balance` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `market.notification.requested.v1` | event | market | v1 | market (implemented) | core (implemented) | — | market:`packages/core-client/src/__tests__/client.test.ts`<br>market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-notification.integration.test.ts` |
| `market.order.created.v1` | event | market | v1 | market (implemented) | core (implemented) | move-pro (test-only) | market:`packages/core-client/src/__tests__/client.test.ts`<br>market:`packages/core-client/src/__tests__/core.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-bridge.integration.test.ts` |
| `market.review.rated.v1` | event | market | v1 | market (implemented) | core (implemented) | — | market:`services/marketplace/src/__tests__/customer-reviews.integration.test.ts`<br>market:`services/marketplace/src/__tests__/customer-review.test.ts`<br>market:`services/marketplace/src/__tests__/customer-reviews-core.e2e.test.ts` |
| `market.review.retracted.v1` | event | market | v1 | market (implemented) | core (implemented) | — | market:`services/marketplace/src/__tests__/customer-reviews.integration.test.ts`<br>market:`packages/core-client/src/__tests__/client.test.ts`<br>market:`services/marketplace/src/__tests__/customer-reviews-core.e2e.test.ts` |
| `move.job.accepted.v1` | event | move-pro | v1 | move-pro (implemented) | core (implemented) | market (test-only) | market:`packages/core-client/src/__tests__/client.test.ts`<br>market:`packages/core-client/src/__tests__/core.integration.test.ts`<br>market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `move.job.completed.v1` | event | move-pro | v1 | move-pro (implemented) | core (implemented) | market (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>move-pro:`deferred/core-integration/migrations/20260911100000_w4_operational_jobs.sql`<br>move-pro:`deferred/core-integration/migrations/20260911100100_w5_core_inbox_move_outbox.sql` |
| `move.job.rejected.v1` | event | move-pro | v1 | move-pro (implemented) | core (implemented) | market (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>move-pro:`deferred/core-integration/migrations/20260911100000_w4_operational_jobs.sql`<br>move-pro:`deferred/core-integration/migrations/20260911100100_w5_core_inbox_move_outbox.sql` |
| `move.payment.provider_captured.v1` | event | move-pro | v1 | move-pro (planned) | core (implemented) | — | — |
| `move.payment.provider_refunded.v1` | event | move-pro | v1 | move-pro (planned) | core (implemented) | — | — |
| `notification-message.v1` | notification-schema | core | v1 | — | لا مستهلك خارجي | — | — |
| `POST /v1/access/check` | http | core | v1 | core | market (deferred) | — | — |
| `POST /v1/account-link-review-cases/{review_case_id}/appeal` | http | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `POST /v1/account-link-review-cases/{review_case_id}/assign` | http | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `POST /v1/account-link-review-cases/{review_case_id}/decision` | http | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `POST /v1/account-link-review-cases/{review_case_id}/information-request` | http | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `POST /v1/account-link-review-cases/{review_case_id}/information-response` | http | core | v1 | core (implemented) | لا مستهلك خارجي | — | — |
| `POST /v1/account-links` | http | core | v1 | core | market (planned)، trust (implemented) | move-pro (test-only) | move-pro:`tests/unit/core-account-link-client.test.ts`<br>trust:`tests/conformance/core-links.test.ts` |
| `POST /v1/account-links/erase` | http | core | v1 | core | trust (implemented)، move-pro (implemented) | — | trust:`tests/core-erasure.test.ts`<br>trust:`tests/core-live/core-erasure.test.ts`<br>move-pro:`tests/unit/core-erasure-client.test.ts` |
| `POST /v1/account-links/unlink` | http | core | v1 | core | market (planned)، trust (planned) | move-pro (test-only) | move-pro:`tests/unit/core-account-link-client.test.ts` |
| `POST /v1/event-subscriptions` | http | core | v1 | core | لا مستهلك خارجي | market (test-only)، move-pro (test-only)، trust (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>move-pro:`scripts/live/core-interop-live.ts`<br>trust:`scripts/ci/core-live/up.sh` |
| `POST /v1/event-subscriptions/{subscription_id}/activate` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/event-subscriptions/{subscription_id}/deactivate` | http | core | v1 | core | لا مستهلك خارجي | trust (test-only) | trust:`tests/core-live/identity-events.test.ts` |
| `POST /v1/events` | http | core | v1 | core | market (implemented)، move-pro (implemented)، trust (implemented) | — | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>market:`services/marketplace/src/__tests__/customer-reviews.integration.test.ts`<br>move-pro:`deferred/core-integration/tests/wasla-core-transport.test.ts` |
| `POST /v1/fulfillments/{fulfillment_id}/cancel` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/geography/cities` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/geography/countries` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/geography/regions` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/geography/service-areas` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/identities` | http | core | v1 | core | لا مستهلك خارجي | market (test-only)، trust (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts`<br>market:`packages/core-client/src/__tests__/core.integration.test.ts`<br>market:`packages/core-client/src/__tests__/client.test.ts` |
| `POST /v1/memberships` | http | core | v1 | core | لا مستهلك خارجي | market (test-only)، trust (test-only) | market:`packages/core-client/src/__tests__/core.integration.test.ts`<br>trust:`tests/core-live/account-links.test.ts` |
| `POST /v1/notification-recipients` | http | core | v1 | core | لا مستهلك خارجي | market (test-only) | market:`services/delivery/src/__tests__/core-cross-system.integration.test.ts` |
| `POST /v1/notification-recipients/{recipient_id}/deactivate` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/organizations` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/payment-authorizations` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/payment-authorizations/{authorization_id}/capture` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/payment-authorizations/{authorization_id}/refund` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/payment-authorizations/{authorization_id}/void` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/plans` | http | core | v1 | core | move-pro (planned) | — | — |
| `POST /v1/plans/{plan_id}/activate` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/plans/{plan_id}/retire` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/sessions` | http | core | v1 | core | market (deferred) | trust (test-only) | trust:`tests/core-live/real-core.test.ts`<br>trust:`tests/core-live/identity-events.test.ts`<br>trust:`tests/core-live/account-links.test.ts` |
| `POST /v1/sessions/revoke` | http | core | v1 | core | market (deferred) | trust (test-only) | trust:`tests/core-live/real-core.test.ts` |
| `POST /v1/subscription-periods/{period_id}/collect` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/subscriptions` | http | core | v1 | core | move-pro (planned) | — | — |
| `POST /v1/subscriptions/{subscription_id}/cancel` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/subscriptions/{subscription_id}/usage` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/tools/access/check` | http | core | v1 | core | tools (implemented) | — | tools:`tests/tool-access.test.ts`<br>tools:`tests/contract-parity.test.ts` |
| `POST /v1/trust/commands` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `POST /v1/wallets` | http | core | v1 | core | لا مستهلك خارجي | — | — |
| `tool-manifest.v1` | tool-schema | core | v1 | — | tools (implemented) | — | tools:`tests/contract-parity.test.ts` |
| `tool-record.v1` | tool-schema | core | v1 | — | tools (implemented) | — | tools:`tests/contract-parity.test.ts` |
| `trust.verification.changed.v1` | event | trust | v1 | trust (implemented) | core (deferred) | — | trust:`tests/trust-verification-event.test.ts`<br>trust:`tests/pg/contact-integrity.test.ts`<br>trust:`tests/core-live/contract-pin.test.ts` |
<!-- registry:end -->

## ٣. فحص توافق المستهلكين قبل الدمج (R-4)

| الاتجاه | الآلية | ما يفشلها |
| --- | --- | --- |
| Core إلى Market | وظيفة `consumer-market` في `.github/workflows/ci.yml` لدى Core: تبني commit Core المقترح، وتشغّل حزمتي Market الحقيقيتين (`core.integration.test.ts` و`core-cross-system.integration.test.ts`) من فرع Market الرئيسي دون تعديل | أي تغيير في Core يكسر هوية أو جلسة أو تفويضًا أو حدثًا يستهلكه Market |
| Market إلى Core | `core-e2e` في Market مثبّت على SHA لـ Core، مع `scripts/ci/core-e2e/pin-fresh.sh` | تثبيت قديم بعد تغيّر سطح العقود (`contracts/` و`db/` وموجّهات HTTP والحافة) في Core، أو SHA ليس على فرع Core الرئيسي |
| مراقبة يومية | `core-pin-freshness.yml` في Market | انجراف حدث في Core خلال يوم لم يتغير فيه Market |
| Core إلى Trust | وظيفة `Verify against real Core (bearer)` في CI لدى Trust: تبني Core على SHA مثبّت وتشغّل `tests/core-live/real-core.test.ts` (هوية، جلسة، `sessions/current`، إبطال) | تغيّر سلوك الجلسات في Core، أو تثبيت تغيّرت بعده عقود يستعملها Trust (X4) |
| Core إلى Move Pro | خطوة «طزاجة العقود المنقولة مقابل رأس CORE الحقيقي» في CI لدى Move Pro، وفحص X3 هنا (مطابقة بايتية لـ `docs/contracts/core/`). التشغيل الحي ضد Core (`live:core-interop`, `live:core-identity-roundtrip`) يدوي | انحراف أي مخطط منقول. **لا اختبار تشغيلي آلي ضد Core حقيقي في CI بعد** |
| Core إلى Tools | `tests/contract-parity.test.ts` في Tools، وX3/X4 هنا ضد `schemas/PIN.json` | تغيير الملف دون تحديث البصمة، أو تغيّر مخطط الأدوات في Core بعد التثبيت |
| Core ⇄ الجميع | `.github/workflows/contract-registry.yml` في Core: يجلب الفروع الرئيسية للمستودعات الأربعة ويشغّل الفحوص X1–X4 وC1 (`--base auto`) | مستهلك جديد غير مسجّل، دليل قديم، نسخة منقولة منحرفة، تثبيت متأخر عن عقود يستعملها المستهلك |

> **تصادمُ الأسماء في X2:** يطابقُ X2 نصَّ المسار، فمسارٌ يحملُ الاسمَ نفسَه في مستودعٍ آخرَ يُقرأُ مرجعًا لـCore. مثالُه `/v1/plans` في Tools (خططُ التنفيذ، لا خططُ الفوترة في Core): كلُّ ملفٍّ في Tools يستدعيه يُدرَجُ في `ignoreReferences` للمدخلِ مع سببِه، كما أُضيفَ `tests/http-malformed-target.test.ts` بعدَ Tools #29 (2026-12-16). الإدراجُ يخصُّ ملفًّا بعينِه، فمرجعٌ حقيقيٌّ لـCore في ملفٍّ آخرَ يبقى مرصودًا.

> **مراجعُ Move Pro #63 (2026-12-16):** دمجُ `waslah-app/move-pro#63` (`d0d5dd59`، WR-87) أضافَ إلى Move Pro عميلَ ربطِ الحساباتِ ووظيفةَ CI `core-live-account-links` ضدَّ Core حقيقيّ، فأفشلَ X2 فحصَ «Contract registry» على main عندَ `1c8abd5` بـ11 مرجعًا غيرَ معلَن. أُعلِنَت كما هي دونَ تغييرِ أيِّ حالةٍ قائمة:
> - أُضيفَ اختبارا Move Pro إلى طرفٍ `test-only` في `GET /v1/account-links/{account_id}`، وإلى طرفٍ `test-only` جديدٍ في `GET /v1/account-link-review-cases/{review_case_id}`. العميلُ يقرأُ الحالةَ خلفَ `MOVE_CORE_ACCOUNT_LINKS`، وهي مُعطَّلةٌ افتراضًا.
> - أُدرِجَت في `ignoreReferences` مع سببِها: سكربتُ `scripts/ci/core-live-up.sh` الذي يبذرُ Core مؤقّتًا (`POST /v1/identities` و`/v1/memberships` و`/v1/sessions`)؛ ودورُ المراجِعِ في الاختبارِ الحيّ (`…/assign` و`…/decision` و`GET /v1/sessions/current`)؛ والثابتُ البادئةُ لـ`GET /v1/account-link-review-cases`؛ وتعليقُ الهجرةِ في `POST /v1/account-links`.

> **مرجعُ Market #79 (2026-12-17):** دمجُ `waslah-app/market#79` (`4f283dfa`، CLM-0783) أضافَ إلى `packages/core-client/src/__tests__/core.integration.test.ts` الاختبارَ S18b، وهو يستدعي `POST /v1/identities` على السلكِ مباشرةً (بلا إعادةِ محاولة) ليثبتَ أنّ أوّلَ تواصلٍ متزامنٍ لا يُجيبُ 5xx. فأفشلَ X2 بمرجعٍ واحدٍ غيرِ معلَن. أُضيفَ الملفُّ إلى `tests` في طرفِ Market القائمِ (`test-only`)؛ لم تتغيّر حالةُ الطرفِ ولا ملفُّ العقد.

> **مراجعُ Tools #34 وMove Pro #81 (2026-12-17):** بعدَ دمجِ `waslah-app/tools#34` (`616c10c1`) و`waslah-app/move-pro#81` (`a3a7c575`) فشلَ X2 بـ14 مرجعًا غيرَ معلَن (التشغيل 50119104333).
> - Tools: `tests/production-fail-closed.test.ts` يستدعي مسارَ Tool Plane نفسِه `/v1/plans/:id/runs`، فأُضيفَ إلى `ignoreReferences` في `GET /v1/plans/{plan_id}` (تصادمُ الأسماء أعلاه).
> - Move Pro: صارَ طرفُ Move Pro في `POST /v1/account-links/erase` و`POST /v1/legacy-identities/erase` ‏`implemented` بدليلِ `core-erasure-client.ts` والهجرة `20261227100000`؛ الإرسالُ خلفَ `MOVE_CORE_ERASURE=enabled` المطفأ افتراضيًّا، وتفعيلُه قرارُ مالك. واختبارُ `tests/core-live/core-erasure-live.test.ts` طرفٌ `test-only` في `POST /v1/identities` (يبذرُ هويّةً فقط). ومطابقاتُ `/v1/account-links/erase` في `POST /v1/account-links` و`GET /v1/account-links/{account_id}` وسجلُّ الحدودِ النثريّ في `ignoreReferences` مع سببِها.

## ٤. الفجوات المعلنة

هذه الفجوات مسجّلة أيضًا في `contracts/registry.json` بحالة غير `implemented` مع `note`، فلا تختفي من السجل دون تغيير في الشفرة.

- **`core.identity.verified` → Trust: مُغلقة (2026-12-11).** Trust يستهلك تسليم Core الموقَّع (HMAC) عبر `POST /v1/events/core` باسم المشترك `wasla-trust` (wasla-trust PR #59، `afb2a3a2`)، ويختبره ضد Core حقيقي في CI. v1 لا يحمل إبطالًا أو تعليقًا للهوية: لا عملية في Core تعلّق هوية اليوم، وإن أُضيفت فستكون عقدًا جديدًا (`core.identity.suspended`/`reinstated`) لا تعديلًا على v1.
- **مُصدر `market.review.rated`/`market.review.retracted` في Market:** الأول له باني مغلّف دون مسار إنتاج يصدره، والثاني غير مبني. مستهلك Core مبني.
- **مدفوعات مزوّدي Move Pro (W-7، DEP-CORE-002):** مستهلك Core مبني (الترحيل 0024، `docs/settlement.md`)؛ مُنتِج Move Pro مُخطَّط. التسوية إلى الحساب البنكي ورسوم المزوّد والعمولات غير منمذجة ولا عقد لها بعد.
- **Move Pro:** لا اختبار تشغيلي آلي ضد Core حقيقي في CI (السكربتات الحيّة يدوية). هجرات `deferred/core-integration` لا تُطبّق في الإنتاج. **تحديث (2026-12-16):** صارَ في CI لدى Move Pro وظيفةُ `core-live-account-links` (Move Pro #63) تشغّلُ `tests/core-live/core-account-link-live.test.ts` ضدَّ خادمِ Core حقيقيّ، وتقتصرُ على مسارِ ربطِ الحسابات.
- **قراءة الهوية غير محصورة بالمنظمة:** أي خدمة تحمل `identity.read` تقرأ أي هوية. يلزم قرار مالك (حصر بالمنظمة أو بالعلاقة) قبل أن يستهلكها مستهلك ثانٍ.
- **دقة X4:** المقارنة الآن دلالية لكل عملية HTTP على حدة (بعد حل `$ref`) ولكل مخطط حدث مع الغلاف، وتُهمَل التعديلات الوصفية (`description`/`summary`/`examples`). أي تغيير غير وصفي في عملية يستعملها المستهلك — حتى الإضافي — يُلزمه برفع التثبيت أو بإعفاء مؤقت مبرَّر.
- **إعفاءُ النسخةِ المنقولةِ في Move Pro (`vendored`، `docs/contracts/core/transport/core-v1.yaml`): أُزيل (2026-12-15).** أعادَ Move Pro #69 (`a28d680b`) نسخَ الملفِّ فطابقَ رأسَ Core بايتيًّا، فصارَ الإعفاءُ غيرَ مستعملٍ وأفشلَ X3 كلَّ PR في Core. يبقى إعفاءُ تثبيتِ Tools (`pin`) لأنّه ما زالَ يطابق، وينتهي في 2026-12-27.
- **إعفاءُ النسخةِ المنقولةِ في Move Pro (`vendored`، `coreSha` `1e817af5`، ADR 0035): أُزيل (2026-12-16).** أعادَ Move Pro #83 (دُمج `814c45ff`) نسخَ الملفِّ عند Core `38d4275`، فطابقَ رأسَ Core `1e1575d` بايتيًّا (blob `1980249`)، فصارَ الإعفاءُ غيرَ مستعملٍ وأفشلَ X3 كلَّ PR في Core (مثلًا #154، run 49832567013). يبقى إعفاءُ تثبيتِ Trust (`pin`، `POST /v1/account-links/erase`) لأنّه ما زالَ يطابق، وينتهي في 2026-12-30. كلُّ طلبٍ يضيفُ إعفاءً مؤقتًا يحتاج طلبًا لاحقًا يزيله بعد أن يلحق المستهلك؛ X3/W يُفشل الإعفاءَ غير المستعمل عمدًا.

## ٥. السطوح المُتقاعِدة بقرار المالك (R-7)

**لماذا:** R-3 يقول «الكسر يتطلب `.v2` بجانب `.v1`». قرار المالك §6.2 (2026-12-19) يقول «أزِل، بلا طبقة توافق»، و`/v2` بجانب القديم طبقة توافق، وتجاوز الفحص إداريًا ممنوع. فالمسار الوحيد مسار مُراجَع مُسجَّل في البيانات: `registry.retired`.

**المدخل** (`contracts/registry.json` → `retired[]`):

| الحقل | المعنى |
| --- | --- |
| `kind` | `contract` (حدث بإصداره، أو `METHOD /path`)، أو `property` (خاصية واحدة)، أو `enum-value` (قيمة واحدة من `enum`) |
| `id` | معرّف العقد كما في `contracts[]` |
| `pointer` | للخاصية والقيمة: المسار نفسه الذي يكتبه `classify()` (مثل `/requestBody/content/application/json/schema/properties/legacy_id`) |
| `value` | لـ`enum-value`: القيمة المُزالة |
| `decision` · `date` · `pr` | القرار (`owner directive 2026-12-19 §6.2`)، تاريخه، وطلب الدمج (`waslah-app/core#N`) |
| `since` | التزام Core كامل (40 hex) ما زال فيه السطح — دليل أن الإزالة حدثت فعلًا |

**ما يُفحص:**

- **R0 (محليًا):** شكل المدخل؛ ومدخل `contract` لعقد ما زال في `contracts[]` يفشل — المدخل يسجّل إزالة، لا يأذن بها مسبقًا.
- **C1 وX4:** كل نتيجة كسر يجب أن يطابقها مدخل حرفيًا: `contract removed` ↔ مدخل `contract`؛ `<pointer> removed` ↔ مدخل `property` (ومعها `<schema>/required: "<name>" is no longer required` للخاصية نفسها)؛ `<pointer> changed` على `enum` ↔ مدخلات `enum-value` بشرط أن يساوي الـ`enum` الجديد القديمَ ناقصًا القيم المدرجة، بلا إضافة ولا حذف آخر ولا تغيير ترتيب. أي كسر آخر يفشل برسالة R-3 المعتادة.
- **R1 (مع `--base` أو `--repos`):** `since` على تاريخ Core، والسطح موجود عنده وغائب في HEAD. مدخل لسطح ما زال منشورًا، أو لم يوجد قط، أو خاصية لم تُحذف، أو قيمة ما زالت في الـ`enum` = فشل. لأن الدليل يُقرأ من `since` لا من القاعدة، يبقى المدخل صحيحًا بعد الدمج.
- **R2 (مع `--repos`، بلا إعفاء ولا `ignoreReferences`):** لا يذكر أي مستودع مستهلك سطحًا مُتقاعدًا. العقد الكامل بمطابِق X2 نفسه؛ والخاصية أو القيمة بملف يذكر العقد **و**يسمّي الخاصية (أو يقتبس القيمة). القاعدة الوحيدة للنطاق: ملفات `migrations/*.sql` تاريخ مطبَّق لا يُعدَّل (التغيير بهجرة أمامية فقط)، فتُستثنى بالصنف لا بالملف.
- **X3 مع إعفاء `vendored`:** نسخة منقولة متأخرة عن Core بسطح مُتقاعد تُقبل بإعفاء ضيّق (SHA القاعدة، ≤ 30 يومًا) **فقط** إذا طابقت مدخلات `retired` كل نتيجة كسر بين `coreSha` الإعفاء وHEAD — القاعدة نفسها في C1 وX4. أي كسر غير مُدرج يبقى «لا إعفاء من تغيير كاسر». السبب: تقاعد سطح في ملف منقول (`core-v1.yaml` في Move Pro) لا يمكن أن يسبق دمجه في Core، لأن فحص الطزاجة لدى المستهلك يقارن برأس Core. اختبار: `tests/contract-registry-retired.test.ts` («X3: …»).

**المدخلات الحالية (2026-12-19، waslah-app/core#179، `since` = `0ba953a1`):** `core.identity.linked.v1` و`move.identity.linked.v1` و`POST /v1/legacy-identities/erase` (عقود كاملة)؛ `legacy_id` و`source_system` في جسم `POST /v1/identities` وفي استجابة `GET /v1/identities/{identity_id}`؛ والقيمة `legacy_id` في `retained_identity_links[].reason` لـ`POST /v1/account-links/erase`. القرار والسياق في ADR 0037.

**ترتيب الدمج (2026-12-19):** Trust أزال سبب الاحتجاز القديم في waslah-app/trust#113 (يسبق هذا الطلب، لأن R2 يرفضه)؛ Market (#91) وMove Pro (#93) يسبقانه أيضًا. Move Pro يبقى ناسخًا لـ`core-v1.yaml` من Core main حتى الدمج، بإعفاء `vendored` (X3 أعلاه) يُزال في طلب Core التالي بعد أن يعيد Move Pro النسخ من commit الدمج.
