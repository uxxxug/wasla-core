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

## ٢. كتالوجُ العقود: 27 ملفَّ schema و7 عقودٍ مستهلَكة

**ثلاثُ فئاتٍ لا تُخلَط، ولكلٍّ عددُها وطريقةُ عدِّها:**

| الفئة | العدد | ما تعنيه بالضبط | كيفَ عُدَّت |
| --- | --- | --- | --- |
| ملفّاتُ schema في `contracts/events` | **27** | 26 عقدَ حدثٍ + `envelope.schema.json` (مغلَّفٌ لا حدث) | `ls contracts/events \| wc -l` = 27 |
| عقودٌ يُصدِرُها Core | **19** | أنواعُ أحداثٍ لها مُنتِجٌ في `src/modules/*` | جدولُ `docs/event-catalog.md` (19 صفّاً مصدَّراً) |
| عقودٌ يستهلكُها Core | **7** | أنواعُ أحداثٍ يُشترِكُ فيها Core عبرَ `bus.subscribe` — أي حدثٌ له مستهلكٌ مُسجَّلٌ في الكود | `grep -rn "bus.subscribe" src \| wc -l` = 7، ومطابقتُه بجدولِ «Consumed by CORE» (7 صفوف) |

**السبعةُ المستهلَكة، عنصراً عنصراً:**

| # | الحدثُ المستهلَك | اسمُ المستهلكِ في الكود | المُنتِجُ المُعلَن | المُنتِجُ موجودٌ في الكود؟ | الموضع |
| --- | --- | --- | --- | --- | --- |
| 1 | `market.order.created` | `core.fulfillment.market-order` | Market | ⚠️ مبنيٌّ، جسرُ التسليمِ غيرُ منشور | `src/app.ts:277` |
| 2 | `move.job.accepted` | `core.fulfillment.move-acceptance` | Move | ⚠️ الشاحنُ مشروطٌ بمتغيّرَين | `src/app.ts:280` |
| 3 | `move.job.rejected` | `core.fulfillment.move-rejection` | Move | ⚠️ نفسُ الشرط | `src/app.ts:283` |
| 4 | `move.job.completed` | `core.fulfillment.move-completion` | Move | ⚠️ نفسُ الشرط | `src/app.ts:286` |
| 5 | `move.identity.linked` | `core.identity.move-link` | Move | ❌ لا مُناديَ لدالّةِ الربطِ في مسارِ التطبيق | `src/app.ts:293` |
| 6 | `market.review.rated` | `core.reputation.market-review` | Market | ❌ `no producer yet` في الكتالوج | `src/app.ts:311` |
| 7 | `market.review.retracted` | `core.reputation.market-review-retraction` | Market | ❌ `no producer yet` | `src/app.ts:314` |

**لماذا 7 وليسَ 9:** لا يوجدُ في الشجرةِ إلّا سبعةُ اشتراكات. الرقمُ 9 كانَ خطأً في عنوانِ
نسخةٍ سابقةٍ من هذه الوثيقة، وصُحِّحَ هنا؛ وليسَ في المستودعِ تسعةُ مستهلكين. الفرقُ ليسَ
«عقوداً مستهلَكةً إضافيّةً» بل عدٌّ خاطئ.

### ٢-أ. حالةُ الاسمِ قبلَ استعمالِه: قائمٌ · مقترحٌ · غيرُ متحقَّق

كلُّ اسمِ حدثٍ في هذه الوثيقةِ يحملُ واحدةً من ثلاثِ حالاتٍ، ولا يُستعمَلُ اسمٌ بلا وسمِ حالتِه:

| الحالة | المعنى | أمثلةٌ هنا |
| --- | --- | --- |
| **قائمٌ في الكتالوج** | ملفُّ schema موجودٌ في `contracts/events/` ويُعدُّه `check:contracts` | `move.identity.linked.v1` (موسومٌ «no producer yet»)، `market.order.created.v1`، `move.job.*.v1` |
| **مقترح** | اسمٌ لم يُكتَبْ عقدُه بعد، ويُذكَرُ كخيارٍ للقرار | `core.identity.linked` — **مقترحٌ**، لا وجودَ له في أيِّ مستودع |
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

المتبقّي **عملٌ مفتوحٌ واحد**: عقدُ العودةِ من Core إلى Move (`core.identity.linked` — اسمٌ
**مقترح**، وتحديثُ `core_identity_id` بعدَ تحقّقِ Move). ويُكتَبُ في ADRٍ مستقلٍّ (O-8) لا في
هذه الوثيقة.

**وحدُّ العقد:** العقدُ يُحدِّدُ **آليةَ إيصالِ معرّفِ Core وإثباتَ نجاحِ الربطِ وتوقيتَ تحديثِ
`core_identity_id`** — ولا يُحدِّدُ **ملكيّةَ الهويّة**، فهيَ محسومةٌ لـCore (ADR 0003)؛ ولا يُثبِتُ
**اكتمالَ الانتقالِ التشغيليّ**، الذي لا دليلَ عليه اليوم (`core_identity_id` لا يُملأُ في أيِّ بيئة).

**أربعةُ مستوياتٍ لا تُخلَط** — وهذا هوَ التمييزُ الذي يمنعُ قراءةَ الاشتراكِ كأنّه اعتمادٌ خارجيّ:

| المستوى | معناه | الحالةُ اليوم | الدليل |
| --- | --- | --- | --- |
| 1. **تعريفُ العقد** | ملفُّ JSON Schema في `contracts/events` | 27 ملفّاً (26 حدثاً + مغلَّف) | `ls contracts/events \| wc -l`، و`check:contracts` |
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
| `core.identity.verified.v1` | Core | `identity-access` | — | v1 | مبنيّ، بلا مستهلك |
| `core.money.credited.v1` | Core | `money` | — | v1 | مبنيّ |
| `core.payment.{authorized,captured,refunded,voided}.v1` | Core | `money` | — | v1 | مبنيّ |
| `core.fulfillment.{created,dispatched,completed,cancelled,executed_after_cancellation}.v1` | Core | `fulfillment` | Market (`delivery/core-bridge` — غيرُ مُشغَّل)؛ Move: لا مستهلكَ | v1 | **مبنيّ، لا مُنتِجَ حقيقيّ** (المُنتِجُ يحتاجُ Market) |
| `core.subscription.{created,renewed,expired,cancelled,past_due,period_settled}.v1` | Core | `subscription` | — | v1 | مبنيّ |
| `core.reputation.{signal_recorded,signal_retracted}.v1` | Core | `reputation` | — | v1 | مبنيّ |
| `market.order.created.v1` | **Market** | `delivery`/`orders` | Core (`fulfillment`) | v1 | **مُنتِجٌ مبنيٌّ، جسرٌ غيرُ منشور** |
| `market.review.{rated,retracted}.v1` | **Market** | `reputation` | Core (`reputation`) | v1 | مبنيّ |
| `move.job.{accepted,rejected,completed}.v1` | **Move** | تطبيقُ Move | Core (`fulfillment`) | v1 | **الشاحنُ مشروطٌ بمتغيّرَين** |
| `move.identity.linked.v1` | **Move** | `core-event-shipper` (عبرَ outbox) | Core (`identity-access`) | v1 | **بلا مُنادٍ في مسارِ التطبيق** |
| `envelope.schema.json` | Core | — | الجميع | — | مغلَّفٌ مشترك |
| `notifications/notification-message.v1` | Core | `notification` | — | v1 | مبنيّ |

**العددُ الدقيق:** 26 عقدَ حدثٍ + مغلَّف = 27 ملفّاً في `contracts/events` (وفحصُ `check:contracts` يطبعُ «27 event schemas» لأنّه يعدُّ المغلَّفَ معها)، منها 3 لـMarket و4 لـMove
و19 لـCore. المستهلَكُ في Core: **7** (السطرُ في `docs/event-catalog.md` يذكرُ `move.identity.linked`
بحالة «no producer yet»).

## ٣. العقودُ الغائبةُ والمزعومة

| # | الحالة | التفصيل | ما يلزمُ |
| --- | --- | --- | --- |
| X-1 | **`core.identity.linked` غيرُ موجود** (اسمٌ **مقترح**، لا قائم) | لا ملفَّ schema ولا إشارةً في أيِّ مستودع. نتيجة: `core_identity_id` لا يُملأُ أبداً، والهويّةُ الموحَّدةُ اتجاهٌ واحدٌ فقط | عقدُ العودةِ في ADR (O-8) — **وموضعُ النداءِ محسومٌ سلفاً** (§٢-ب) فلا يُعادُ سؤالُه |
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
| `contracts/openapi/core-v1.yaml` | Core | 49 مساراً، 9 وسوم | `operationId`، أمثلةٌ، حدودُ أخطاءٍ موثَّقة |
| `@wasla/core-client` | Market (عميلٌ) | 8 دوالَّ (resolveIdentity, issueSession, currentSession, revokeSession, checkAccess, submitEvent, getReputation, trustOverview) | نشرٌ + اختبارُ تعاقدٍ ضدَّ Core حيّ |
| شاحنُ Move | Move (عميلٌ) | `POST /v1/events` | حدثُ عودةِ الهويّة |

## ٦. تعديلاتٌ مطلوبةٌ في هذه المرحلة: **لا شيء**

Stage 0 **لا يُنشئُ ولا يُعدِّلُ عقداً**. كلُّ ما في القسمِ ٣ هوَ **سجلُّ فجواتٍ** ينتظرُ
قراراً. من يقرأُ X-1 كأنّه «عقدٌ جديدٌ اقتُرِح» فقد قرأَ عكسَ المقصود: الشكلُ لم يُقرَّرْ بعد،
وكتابتُه الآنَ ستُكرِّسُ ملكيّةً بالحدسِ لا بالقرار.

## ٧. ما لا تُثبِتُه هذه الوثيقة

- لا تُثبِتُ أنّ أيَّ مستهلكٍ خارجيٍّ **مُشغَّل** يعتمدُ على أيِّ عقد: الاشتراكاتُ السبعةُ مستهلكونَ
  داخليّونَ في تطبيقِ Core عبرَ الحافلةِ المحلّيّة؛ ومستهلكُ Market موجودٌ في الكودِ (`core-client`
  و`core-bridge`) لكنّه غيرُ مُدرَجٍ في نشرِه؛ ولا دليلَ على استخدامٍ فعليٍّ في بيئةٍ منشورة.
- لا تُثبِتُ أنّ الـ27 schema صحيحةُ الدلالة: التحقّقُ الشكليُّ (`Contract validation` في CI) يفحصُ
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
