# ملكيّةُ العقود (Contract Ownership)

> **الحالة:** مسوّدةٌ للمراجعة · **آخرُ تحقّق:** 2026-12-05 · **القاعدة:** العقدُ يملكُه مُصدِرُه، والنسخةُ لا تُكسَرُ صامتةً

## ١. مبادئُ الملكيّةِ والنسخ

| # | المبدأ | المعنى العمليّ |
| --- | --- | --- |
| C-1 | **المُصدِرُ يملك** | من يُنتِجُ الرسالةَ يملكُ شكلَها؛ المستهلكُ يطلبُ ولا يفرض |
| C-2 | **النسخةُ في الاسم** | كلُّ حدثٍ ينتهي بـ`.v1`؛ تغييرٌ كاسرٌ = `.v2` جديدٌ يبقى `.v1` يعملُ حتى يُهجَرَ معلَناً |
| C-3 | **الإضافةُ ليست كسراً** | حقلٌ اختياريٌّ جديدٌ لا يستدعي نسخةً جديدة؛ حذفُ حقلٍ أو تغييرُ معناه يستدعي |
| C-4 | **المغلَّفُ واحد** | `envelope.schema.json` يُحيطُ بكلِّ حدثٍ: `event_id`, `type`, `occurred_at`, `correlation_id`, `producer` |
| C-5 | **لا عقدَ بلا كتالوج** | كلُّ ملفِّ schema يجبُ أن يُشارَ إليه في `docs/event-catalog.md` — مفروضٌ بـ`check-governance.mjs` |
| C-6 | **لا عقدَ بلا مالكٍ مُسمّى** | عقدٌ بلا مالكٍ في هذه الوثيقةِ = فجوةٌ مُسجَّلة، لا ملكيّةٌ ضمنيّة |

## ٢. كتالوجُ العقود: 30 ملفَّ schema و8 عقودٍ مستهلَكة

**ثلاثُ فئاتٍ لا تُخلَط، ولكلٍّ عددُها وطريقةُ عدِّها:**

| الفئة | العدد | ما تعنيه بالضبط | كيفَ عُدَّت |
| --- | --- | --- | --- |
| ملفّاتُ schema في `contracts/events` | **28** | 27 عقدَ حدثٍ + `envelope.schema.json` (مغلَّفٌ لا حدث) | `ls contracts/events \| wc -l` = 28 |
| عقودٌ يُصدِرُها Core | **21** | أنواعُ أحداثٍ لها مُنتِجٌ في `src/modules/*` | جدولُ `docs/event-catalog.md` (20 صفّاً مصدَّراً) |
| عقودٌ يستهلكُها Core | **8** | أنواعُ أحداثٍ يُشترِكُ فيها Core عبرَ `bus.subscribe` — أي حدثٌ له مستهلكٌ مُسجَّلٌ في الكود | `grep -rn "bus.subscribe" src \| wc -l` = 8، ومطابقتُه بجدولِ «Consumed by CORE» (8 صفوف) |

**الثمانيةُ المستهلَكة، عنصراً عنصراً:**

| # | الحدثُ المستهلَك | اسمُ المستهلكِ في الكود | المُنتِجُ المُعلَن | المُنتِجُ موجودٌ في الكود؟ | الموضع |
| --- | --- | --- | --- | --- | --- |
| 1 | `market.order.created` | `core.fulfillment.market-order` | Market | ⚠️ مبنيٌّ، جسرُ التسليمِ غيرُ منشور | `src/app.ts:277` |
| 2 | `move.job.accepted` | `core.fulfillment.move-acceptance` | Move | ⚠️ الشاحنُ مشروطٌ بمتغيّرَين | `src/app.ts:280` |
| 3 | `move.job.rejected` | `core.fulfillment.move-rejection` | Move | ⚠️ نفسُ الشرط | `src/app.ts:283` |
| 4 | `move.job.completed` | `core.fulfillment.move-completion` | Move | ⚠️ نفسُ الشرط | `src/app.ts:286` |
| 5 | ~~`move.identity.linked`~~ | ~~`core.identity.move-link`~~ | ~~Move~~ | ~~❌ لا مُناديَ لدالّةِ الربطِ في مسارِ التطبيق~~ | ~~`src/app.ts:293`~~ — **أُزيلَ 2026-12-19** (قرارُ المالك §6.2، ADR 0037) |
| 6 | `market.review.rated` | `core.reputation.market-review` | Market | ❌ `no producer yet` في الكتالوج | `src/app.ts:311` |
| 7 | `market.review.retracted` | `core.reputation.market-review-retraction` | Market | ❌ `no producer yet` | `src/app.ts:314` |
| 8 | `market.notification.requested` | `core.notification.product-request` | Market | ⚠️ العقدُ والمستهلكُ مبنيّان؛ مرسلُ Market لم يُبنَ بعد (ADR 0026) | `src/app.ts` |
| 9 | `move.payment.provider_captured` | `core.money.move-provider-capture` | Move Pro | ❌ مُخطَّط (W-7، DEP-CORE-002) | `src/app.ts` |
| 10 | `move.payment.provider_refunded` | `core.money.move-provider-refund` | Move Pro | ❌ مُخطَّط | `src/app.ts` |

**لماذا 8 وليسَ 9:** لا يوجدُ في الشجرةِ إلّا ثمانيةُ اشتراكات بعد D-NOTIFICATION-CONTRACT. الرقمُ 9 كانَ خطأً في عنوانِ
نسخةٍ سابقةٍ من هذه الوثيقة، وصُحِّحَ هنا؛ وليسَ في المستودعِ تسعةُ مستهلكين. الفرقُ ليسَ
«عقوداً مستهلَكةً إضافيّةً» بل عدٌّ خاطئ.

### ٢-أ. حالةُ الاسمِ قبلَ استعمالِه: قائمٌ · مقترحٌ · غيرُ متحقَّق

كلُّ اسمِ حدثٍ في هذه الوثيقةِ يحملُ واحدةً من ثلاثِ حالاتٍ، ولا يُستعمَلُ اسمٌ بلا وسمِ حالتِه:

| الحالة | المعنى | أمثلةٌ هنا |
| --- | --- | --- |
| **قائمٌ في الكتالوج** | ملفُّ schema موجودٌ في `contracts/events/` ويُعدُّه `check:contracts` | `core.identity.linked.v1` (ADR 0024)، `move.identity.linked.v1`، `market.order.created.v1`، `move.job.*.v1` |
| **مقترح** | اسمٌ لم يُكتَبْ عقدُه بعد، ويُذكَرُ كخيارٍ للقرار | — (كانَ `core.identity.linked` هنا حتّى 2026-12-06؛ صارَ **قائماً** بـADR 0024 بعدَ قرارِ D-2 = أ) |
| **غيرُ متحقَّق** | اسمٌ يُتناقَلُ في وثيقةٍ ولا أصلَ له في الكتالوج | `core.fulfillment.failed` (X-2) |

**فلا يُكتَبُ اسمٌ كأنّه موجود.** و«مستهلكٌ بلا مُنتِج» حالةٌ مشروعةٌ مُعلَنة، لا عقدٌ ناقصٌ يُخفى.

### ٢-ب. G-09/O-8: موضعُ النداءِ محسوم، والعقدُ هوَ المفتوح

نداءُ ربطِ هويّةِ Move بـCore **لا يُترَكُ للاختيارِ بعدَ اليوم**. الشروطُ الخمسةُ المحسومة:

1. يُنفَّذُ النداءُ من **حالةِ الاستخدامِ المسؤولةِ عن إثباتِ قناةِ المستخدم** — لا من طبقةٍ عامّةٍ
   ولا من مُشغِّلِ أحداث.
2. ولا يحدثُ إلّا **بعدَ نجاحِ إثباتِ القناةِ** وتثبيتِ هويّةِ Move ورمزِ وصلة.
3. ويُسجَّلُ الحدثُ في **Outbox ذرّياً** مع العمليّةِ المسؤولةِ عن تثبيتِ الهويّة — فلا ربطٌ بلا أثرٍ
   ولا أثرٌ بلا ربط.
4. **ولا ينشأُ ربطٌ لمجرّدِ إصدارِ رمزٍ أو فتحِ جلسةِ دخول.**
5. ويُضمَنُ `idempotency` ومعالجةُ التكرارِ والتزامنِ وإعادةِ المحاولة.

عقدُ العودةِ من Core إلى Move **كُتِب** (2026-12-06): قرارُ المالكِ D-2 = أ (حدثٌ غيرُ متزامن)،
والعقدُ `core.identity.linked.v1` في `contracts/events/core.identity.linked.v1.schema.json` وADR 0024.
يُصدِرُه Core عبرَ Outbox **في المعاملةِ نفسِها** التي يُثبِّتُ فيها الربطَ داخلَ
`consumeIdentityLinked`، ولا يُصدِرُه أبداً لرفضٍ (409/400). المتبقّي في O-8: مستهلكُ Move الذي
يملأُ `core_identity_id`، وموضعُ النداءِ في Move Pro، وإثباتُ الرحلةِ الكاملةِ قياساً.

**وحدُّ العقد:** العقدُ يُحدِّدُ **آليةَ إيصالِ معرّفِ Core وإثباتَ نجاحِ الربطِ وتوقيتَ تحديثِ
`core_identity_id`** — ولا يُحدِّدُ **ملكيّةَ الهويّة**، فهيَ محسومةٌ لـCore (ADR 0003)؛ ولا يُثبِتُ
**اكتمالَ الانتقالِ التشغيليّ**، الذي لا دليلَ عليه اليوم (`core_identity_id` لا يُملأُ في أيِّ بيئة).

**أربعةُ مستوياتٍ لا تُخلَط** — وهذا هوَ التمييزُ الذي يمنعُ قراءةَ الاشتراكِ كأنّه اعتمادٌ خارجيّ:

| المستوى | معناه | الحالةُ اليوم | الدليل |
| --- | --- | --- | --- |
| 1. **تعريفُ العقد** | ملفُّ JSON Schema في `contracts/events` | 28 ملفّاً (27 حدثاً + مغلَّف) | `ls contracts/events \| wc -l`، و`check:contracts` |
| 2. **اشتراكٌ داخليٌّ في التطبيق** | `bus.subscribe` مسجَّلٌ في مسارِ تطبيقِ Core (ليسَ اختباراً) | **7** اشتراكاتٍ فعّالةٍ في `src/app.ts` | `grep -rn "bus.subscribe" src` = 7، وكلُّها في `src/app.ts` |
| 3. **مستهلكٌ خارجيٌّ في الكود** | نظامٌ آخرُ يقرأُ العقودَ ويُطابِقُها في شيفرتِه | **موجودٌ لـCore، وغيرُ مُشغَّل**: Market `packages/core-client` (يبني ويُصدِّق على مخططاتِ Core) و`services/delivery/src/core-bridge/handlers.ts` (يستقبلُ `core.fulfillment.*`) | `market/packages/core-client/src/envelopes.ts`، `market/services/delivery/src/core-bridge/*` (ADR-077 · CLM-0704) · `MEDIUM` |
| 4. **استخدامٌ فعليٌّ في بيئةٍ منشورة** | أحداثٌ جرت بينَ نظامَين في بيئةٍ منشورة | **صفرُ دليل** | جسرُ Market غيرُ مُدرَجٍ في نشرِه (`core-bridge` عمليّةٌ منفصلة)، وCore غيرُ منشور |

**الصياغةُ الدقيقة:** «لا يوجدُ دليلٌ متاحٌ على اعتمادِ مستهلكٍ خارجيٍّ مستقلٍّ **مُشغَّلٍ** على هذه
العقود. الاشتراكاتُ السبعةُ المسجَّلةُ حاليّاً هيَ مستهلكونَ داخليّونَ في تطبيقِ Core عبرَ الحافلةِ
المحلّيّة.» والاشتراكُ الداخليُّ **ليسَ اختباراً داخليّاً**: هوَ تسجيلٌ في مسارِ التطبيقِ
(`createCoreApp`) يُنفَّذُ عندَ وصولِ الحدث. لكنّه لا يُثبتُ — وحدَه — وجودَ طرفٍ ثالثٍ يعتمدُ على
العقد؛ والدليلُ على طرفٍ ثالثٍ يجبُ أن يأتيَ من ذلك الطرفِ نفسِه: مستهلكُ Market موجودٌ في الكودِ
(`core-client` + `core-bridge`) لكنّه **غيرُ مُثبَتِ التشغيل**.

**ما هوَ ليسَ عقداً مستهلَكاً بهذا المعنى:** عقودُ `core.*` التي تُستهلكُ داخلَ Core نفسِه ليستَ
عقوداً مُتبادَلةً مع نظامٍ آخر؛ و`envelope.schema.json` ليسَ حدثاً؛ و`contracts/openapi/core-v1.yaml`
عقدُ HTTP لا حدث.

| العقد | المُصدِرُ المالك | المُنتِجُ في الكود | المستهلكون | النسخة | الحالة |
| --- | --- | --- | --- | --- | --- |
| `core.identity.verified.v1` | Core | `identity-access` | Trust (`src/events/core-identity.ts`، PR #59) | v1 | مبنيّ، يستهلكه Trust عبر webhook موقَّع |
| `core.identity.linked.v1` | ~~Core~~ | ~~`identity-access` (`consumeIdentityLinked`، معاملةٌ واحدة)~~ | ~~Move (`wasla_identities.core_identity_id`)~~ | ~~v1~~ | ~~**مبنيٌّ في Core** (ADR 0024)؛ المستهلكُ في Move ضمنَ O-8~~ — **أُزيلَ 2026-12-19** (قرارُ المالك §6.2، ADR 0037) |
| `core.identity.account_link_review.opened.v1` | Core | `identity-access` (نفسُ معاملةِ فتحِ الحالة، ADR 0031) | لا مستهلكَ بعد؛ المنتجاتُ تقرأُ الحالةَ عبرَ HTTP | v1 | **مبنيٌّ في Core**؛ لا يُغيّرُ أيَّ رابط |
| `core.money.credited.v1` | Core | `money` | — | v1 | مبنيّ |
| `core.payment.{authorized,captured,refunded,voided}.v1` | Core | `money` | — | v1 | مبنيّ |
| `core.fulfillment.{created,dispatched,completed,cancelled,executed_after_cancellation}.v1` | Core | `fulfillment` | Market (`delivery/core-bridge` — غيرُ مُشغَّل)؛ Move: لا مستهلكَ | v1 | **مبنيّ، لا مُنتِجَ حقيقيّ** (المُنتِجُ يحتاجُ Market) |
| `core.subscription.{created,renewed,expired,cancelled,past_due,period_settled}.v1` | Core | `subscription` | — | v1 | مبنيّ |
| `core.reputation.{signal_recorded,signal_retracted}.v1` | Core | `reputation` | — | v1 | مبنيّ |
| `market.order.created.v1` | **Market** | `delivery`/`orders` | Core (`fulfillment`) | v1 | **مُنتِجٌ مبنيٌّ، جسرٌ غيرُ منشور** |
| `market.review.{rated,retracted}.v1` | **Market** | `reputation` | Core (`reputation`) | v1 | مبنيّ |
| `move.job.{accepted,rejected,completed}.v1` | **Move** | تطبيقُ Move | Core (`fulfillment`) | v1 | **الشاحنُ مشروطٌ بمتغيّرَين** |
| `move.identity.linked.v1` | ~~**Move**~~ | ~~`core-event-shipper` (عبرَ outbox)~~ | ~~Core (`identity-access`)~~ | ~~v1~~ | ~~**بلا مُنادٍ في مسارِ التطبيق**~~ — **أُزيلَ 2026-12-19** (قرارُ المالك §6.2، ADR 0037) |
| `move.payment.{provider_captured,provider_refunded}.v1` | **Move Pro** | محوّلاتُ الدفع (Tap، Moyasar) — مُخطَّط | Core (`money`، دفترُ القيد المزدوج، الترحيل 0024) | v1 | **المستهلكُ مبنيٌّ في Core؛ المُنتِجُ مُخطَّط** |
| `trust.verification.changed.v1` | **Trust** | `src/events/trust-verification.ts` (عبرَ `trust_outbox`، TR-10) | Core: يُقبَلُ عندَ `POST /v1/events` لاعتمادِ `wasla-trust` (`trust.*` فقط) ويُحفَظ، **بلا مشترِكٍ في Core** | v1 | **المُنتِجُ مبنيّ؛ والمُرحِّلُ مبنيٌّ (Trust #78/#80/#82، `src/events/outbox-relay.ts`) ومُختبَرٌ أمامَ Core وهميٍّ وحقيقيّ، ومرونتُه أمامَ أعطالِ الشبكةِ في Trust #85 (`tests/conformance/outbox-relay-resilience.test.ts`)؛ مُطفأٌ افتراضيًّا وغيرُ منشور (تصحيحٌ 2026-12-14)؛** نسخةٌ مطابقةٌ بايتاً في Core (X3)؛ `grants_permissions` ثابتُه `false` ويُرفَضُ غيرُه. المغلَّفُ المنشورُ لم يُوسَّع: توسيعُ `enum`/`pattern` كسرٌ بحسبِ R-6/C1 ويحتاجُ قرارَ المالك |
| `envelope.schema.json` | Core | — | الجميع | — | مغلَّفٌ مشترك |
| `notifications/notification-message.v1` | Core | `notification` | — | v1 | مبنيّ |

**العددُ الدقيق:** 27 عقدَ حدثٍ + مغلَّف = 28 ملفّاً في `contracts/events` (وفحصُ `check:contracts` يطبعُ «28 event schemas» لأنّه يعدُّ المغلَّفَ معها)، منها 3 لـMarket و4 لـMove
و20 لـCore (أُضيفَ `core.identity.linked.v1` في 2026-12-06). المستهلَكُ في Core: **7** (السطرُ في `docs/event-catalog.md` يذكرُ `move.identity.linked`
بمُنتِجٍ مكتوبٍ في Move، وموضعُ ندائِه يُوصَلُ ضمنَ P-1.7).

> **2026-12-19 (ADR 0037):** أُزيلَ `move.identity.linked.v1` و`core.identity.linked.v1` من `contracts/events/` ومن `contracts/registry.json`، وأُزيلَ مستهلكُ `core.identity.move-link` من `src/app.ts`؛ فنَقَصَ العددانِ أعلاه بعقدَين، ونقصَ المستهلَكُ في Core واحداً. الأرقامُ أعلاه تاريخيّة؛ العددُ الحاليُّ يطبعُه `npm run check:contracts`.

## ٣. العقودُ الغائبةُ والمزعومة

| # | الحالة | التفصيل | ما يلزمُ |
| --- | --- | --- | --- |
| X-1 | ~~**`core.identity.linked` غيرُ موجود**~~ — **أُغلِقَ في Core 2026-12-06** | العقدُ قائمٌ (ADR 0024، D-2 = أ) ويُصدِرُه Core ذرّياً مع الربط. ما بقيَ: مستهلكُ Move وإثباتُ الرحلةِ الكاملة — `core_identity_id` لا يُعَدُّ مملوءاً قبلَ القياس | O-8 في Move Pro — **وموضعُ النداءِ محسومٌ سلفاً** (§٢-ب) |
| X-2 | **`core.fulfillment.failed` مذكورٌ في `docs/settlement.md` ولا وجودَ له** | الجدولُ عندَ السطرِ ~391 يُدرِجُه لحالةِ (completed(failed)) ولرفض Move؛ البحثُ في `contracts/` و`docs/event-catalog.md` لا يجده. العقدُ الحقيقيُّ `core.fulfillment.completed` مع `outcome: failed` | تصحيحُ الوثيقةِ لا إنشاءُ عقد |
| X-3 | **`shared mutable table`** | لا يوجدُ اليوم — وهذا إنجازٌ يجبُ الحفاظُ عليه | فحصٌ آليٌّ يمنعُ ظهورَه |
| X-4 | عقدُ HTTP بينَ المنتجاتِ وCore غيرُ مُصدَّرٍ كـOpenAPI مُقسَّمٍ بحسبِ المستهلك | `contracts/openapi/core-v1.yaml` واحدٌ لكلِّ المستهلكين، `version: 1.0.0`، بلا `operationId` | التقسيمُ المنطقيُّ غيرُ مطلوبٍ الآن؛ لكن غيابَ `operationId` يُصعِّبُ توليدَ عملاء |
| X-5 | لا نسخةَ ثانيةً لأيِّ عقد | كلُّها `.v1` — جيّدٌ اليومَ، ويعني أنّ **قاعدةَ الترقيةِ لم تُختَبَرْ قَطّ** | تمرينُ ترقيةٍ واحدٌ عندَ أوّلِ تغييرٍ كاسر |

## ٤. عقدُ الـwebhook (Core → المشتركين)

| البند | القيمةُ المُقاسة | الدليل |
| --- | --- | --- |
| الترويسة | `x-wasla-signature` | `src/platform/eventing/delivery.ts:571` |
| الخوارزم | HMAC على البايتاتِ الخام (constant-time compare) | `verifyBody` سطر 588 |
| السرّ | لكلِّ مشتركٍ على حدة (`event_subscription`) | `db/migrations` |
| إعادةُ المحاولة | مهلٌ متزايدةٌ + سقفُ محاولاتٍ + `dead` + إحياءٌ يدويّ بـCLI | `delivery.ts`، `revival.ts` |
| التسليمُ مرّةً واحدة | **لا** — at-least-once | تصميمٌ صريح |
| تأكيدُ المستهلك | لا يوجدُ — لا حقلَ `applied` | **فجوة**: لا يمكنُ معرفةُ هل طُبِّقَ الأثر |

## ٥. ملكيّةُ سطحِ HTTP

| السطح | المالك | الشكل | ما ينقص |
| --- | --- | --- | --- |
| `contracts/openapi/core-v1.yaml` | Core | 56 مساراً، 9 وسوم | `operationId`، أمثلةٌ، حدودُ أخطاءٍ موثَّقة |
| `@wasla/core-client` | Market (عميلٌ) | 8 دوالَّ (resolveIdentity, issueSession, currentSession, revokeSession, checkAccess, submitEvent, getReputation, trustOverview) | نشرٌ + اختبارُ تعاقدٍ ضدَّ Core حيّ |
| شاحنُ Move | Move (عميلٌ) | `POST /v1/events` | حدثُ عودةِ الهويّة |
| مراجعةُ تعارضاتِ ربطِ الحسابات (ADR 0031، 2026-12-12) | Core | سبعةُ مساراتٍ تحت `/v1/account-link-review-cases`: الطابورُ والقراءةُ والتعيينُ وطلبُ المعلومات والردُّ والقرارُ والاستئناف — لمراجعينَ مُخوَّلينَ بأدوارٍ قائمة، ولكلِّ إجراءٍ أثرُ تدقيقٍ لا يُعدَّل | المنتجاتُ تقرأُ حالةَ القضيةِ عبرَ Core؛ لا طابورَ موازٍ، ولا يكتبُ أيُّ مسارٍ منها `account_link` |
| طبقةُ ربطِ الحسابات (ADR 0027، 2026-12-12) | Core | `POST /v1/account-links`، `GET /v1/account-links/{account_id}`، `POST /v1/account-links/unlink` — بدورِ `service` واسمِ اعتمادِ المنتج فقط؛ المنتجُ من الاعتماد لا من الجسم | لا مُستدعيَ في المنتجات بعد؛ الأطرافُ المستهلكةُ `planned` في `contracts/registry.json` |
| نقلُ عقدِ النقلِ إلى Move Pro (مراجعةُ التعارضات) | Core | نسخةُ Move Pro المنقولةُ `docs/contracts/core/transport/core-v1.yaml` ببايتاتِ `992183e`، وسندُها في `PROVENANCE.md` يشيرُ إلى التزامِ الدمجِ نفسِه | استثناءُ `X3` الموقّتُ الذي حملَه دمجُ CORE #112 انتهى بدمجِ تحديثِ Move Pro يومَ 2026-12-12، فحُذفَ من `contracts/registry.json`؛ لا استثناءَ نافذٌ الآنَ |
| صلاحيّاتُ الأدوات (ADR 0033، 2026-12-13) | Core | `POST /v1/tools/access/check` بجسمِ `{permission, organization_id?}` حيثُ `permission` من القائمةِ المغلقةِ `ToolPermission` (`tools.execute`، `tools.approve`) خارجَ تعدادِ `Permission` في v1؛ ممنوحتان لـ`platform_admin` وحدَه ولا تظهرانِ في أيِّ استجابةِ v1 أخرى | المُستهلِكُ الوحيدُ المُعلَن منصّةُ الأدوات (`planned` في `contracts/registry.json`)؛ توسيعُ المنحِ لأدوارٍ أخرى قرارُ المالك |
| دورةُ حياةِ العضويّة (B-42، 2026-12-19) | Core | مخطّطُ `Membership` يكتسبُ `version` و`expires_at` و`revoked_at` (إضافةٌ متوافقة، additive)؛ كلُّ قرارِ تفويضٍ يقرأُ الجلسةَ والعضويّةَ الحاليّتَين، وأيُّ مطالباتٍ صيغت قبلَ تغيّرِ العضويّة تُرفَض `401` | لا مسارَ HTTP بعدُ لإلغاءِ عضويّةٍ أو تغييرِ أدوارها (على مستوى الخدمة فقط) |

## ٦. تعديلاتٌ مطلوبةٌ في هذه المرحلة: **لا شيء**

Stage 0 **لا يُنشئُ ولا يُعدِّلُ عقداً**. كلُّ ما في القسمِ ٣ هوَ **سجلُّ فجواتٍ** ينتظرُ
قراراً. من يقرأُ X-1 كأنّه «عقدٌ جديدٌ اقتُرِح» فقد قرأَ عكسَ المقصود: الشكلُ لم يُقرَّرْ بعد،
وكتابتُه الآنَ ستُكرِّسُ ملكيّةً بالحدسِ لا بالقرار.

## ٧. ما لا تُثبِتُه هذه الوثيقة

- لا تُثبِتُ أنّ أيَّ مستهلكٍ خارجيٍّ **مُشغَّل** يعتمدُ على أيِّ عقد: الاشتراكاتُ السبعةُ مستهلكونَ
  داخليّونَ في تطبيقِ Core عبرَ الحافلةِ المحلّيّة؛ ومستهلكُ Market موجودٌ في الكودِ (`core-client`
  و`core-bridge`) لكنّه غيرُ مُدرَجٍ في نشرِه؛ ولا دليلَ على استخدامٍ فعليٍّ في بيئةٍ منشورة.
- لا تُثبِتُ أنّ الـ28 schema صحيحةُ الدلالة: التحقّقُ الشكليُّ (`Contract validation` في CI) يفحصُ
  JSON Schema، لا المعنى.
- لا تُثبِتُ أنّ `docs/event-catalog.md` مُحدَّث: هوَ مُتَّسِقٌ مع الملفاتِ آليّاً، لكن قد يوصفُ
  عقدٌ بأنّه «no producer» بعدَ أن يصيرَ له مُنتِج.

## ٨. الأدلّة

| # | الادّعاء | الدليل | SHA | الثقة |
| --- | --- | --- | --- | --- |
| K-1 | 27 ملفَّ schema | `ls contracts/events` (26 + envelope) | `73f1467` | HIGH |
| K-2 | 7 اشتراكاتٍ داخليّةٍ (لا 9) | `grep -rn "bus.subscribe" src \| wc -l` = 7، كلُّها في `src/app.ts` + جدولُ «Consumed by CORE» في `docs/event-catalog.md` (7 صفوف) | `73f1467` | HIGH |
| K-2أ | مستهلكٌ خارجيٌّ موجودٌ في الكودِ وغيرُ مُشغَّل | `market/packages/core-client/src/envelopes.ts:1-8` (يُصدِّق على مخططاتِ Core) + `market/services/delivery/src/core-bridge/handlers.ts:67-71` | `80bb3ba` | MEDIUM |
| K-3 | `core.fulfillment.failed` غيرُ موجود | `ls contracts/events` + `grep -r "fulfillment.failed"` → ذكرٌ واحدٌ في `tests/http-selection-parity.test.ts` كسلسلةٍ فقط | `73f1467` | HIGH |
| K-4 | لا `operationId` | `grep -c operationId contracts/openapi/core-v1.yaml` = 0 | `73f1467` | HIGH |
| K-5 | لا تأكيدَ تطبيقٍ من المستهلك | `delivery.ts` — لا حقلَ `applied` | `73f1467` | HIGH |
