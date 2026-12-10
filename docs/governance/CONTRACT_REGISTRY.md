# سجل العقود المركزي لمنظومة WASLA (Contract Registry)

> **الحالة:** نافذ · **آخر تحقق:** 2026-12-10 · **المالك:** wasla-core · **يكمّل:** `docs/architecture/stage-0/CONTRACT_OWNERSHIP.md` (ملكية عقود الأحداث داخل Core) و`docs/event-catalog.md` (الكتالوج المفصّل).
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
| `POST /v1/events` | Market (`submitEvent`) وMove Pro (ناقل الأحداث، معطّل افتراضيًا) | رمز خدمة (`events.submit`). Core يرفض الأنواع التي لا يملكها المُصدر (S21) | `docs/documented-refusals.md` | متساوي الأثر حسب `event_id` | يبقى في Outbox المُصدر ويُعاد | Market S10 وS16 وS21، والمسار عبر النظامين `core-cross-system` (6) |
| `GET /v1/reputation/...`, `GET /v1/trust/overview` | Market | رمز خدمة أو جلسة مستخدم | كما سبق | GET | 503 | Market S14 |

### ٢-ب. عقود الأحداث (`contracts/events/*.v1.schema.json`، والمغلّف `envelope.schema.json`)

| العقد | المالك (المُصدر) | المستهلك | حالة المُنتِج | الاختبار |
| --- | --- | --- | --- | --- |
| `market.order.created.v1` | Market | Core (`core.fulfillment.market-order`) | مبني (`delivery-core-bridge`) | `core-cross-system` |
| `market.review.rated.v1`, `market.review.retracted.v1` | Market | Core (reputation) | مستهلك Core مبني. مُصدر Market يُختبر في S14 فقط | S14 |
| `market.notification.requested.v1` | Market | Core (`core.notification.product-request`) | **عقد Core ومستهلكه مبنيان. مُصدر Market غير مبني** (ADR 0026) | اختبارات Core للوحدة والتكامل فقط |
| `move.job.accepted/rejected/completed.v1`, `move.identity.linked.v1` | Move Pro | Core | مشروط بمتغيّري `CORE_EVENT_TRANSPORT_*`، ومعطّل افتراضيًا | محاكي Move في `core-cross-system` (ليس Move Pro الحقيقي) |
| `core.*.v1` (21 عقدًا) | Core | Market وMove Pro عبر التسليم الصادر (`docs/outbound-delivery.md`) | مبنية | Core: اختبارات `Verify against PostgreSQL` |
| `marketplace.*` (14 نوعًا، تشمل `store_core_owner_changed`) | Market (داخلي) | لا مستهلك خارجي بعد. لا ناشر لـ `marketplace_outbox` (دَين المرحلة 09) | يُكتب ذرّيًا ولا يُنشر | Market: `events.test.ts` |

### ٢-ج. عقود الأدوات (`contracts/tools/`)

| العقد | المالك | المستهلك | التوافق | الاختبار |
| --- | --- | --- | --- | --- |
| `tool-manifest.v1`, `tool-record.v1` | Core | wasla-tools (`schemas/`) | Tools يثبّت بصمة sha256 لكل ملف ويطابق `$id` | `wasla-tools/tests/contract-parity.test.ts` |

## ٣. فحص توافق المستهلكين قبل الدمج (R-4)

| الاتجاه | الآلية | ما يفشلها |
| --- | --- | --- |
| Core إلى Market | وظيفة `consumer-market` في `.github/workflows/ci.yml` لدى Core: تبني commit Core المقترح، وتشغّل حزمتي Market الحقيقيتين (`core.integration.test.ts` و`core-cross-system.integration.test.ts`) من فرع Market الرئيسي دون تعديل | أي تغيير في Core يكسر هوية أو جلسة أو تفويضًا أو حدثًا يستهلكه Market |
| Market إلى Core | `core-e2e` في Market مثبّت على SHA لـ Core، مع `scripts/ci/core-e2e/pin-fresh.sh` | تثبيت قديم بعد تغيّر سطح العقود (`contracts/` و`db/` وموجّهات HTTP والحافة) في Core، أو SHA ليس على فرع Core الرئيسي |
| مراقبة يومية | `core-pin-freshness.yml` في Market | انجراف حدث في Core خلال يوم لم يتغير فيه Market |
| Core إلى Trust | **لا فحص آلي ضد Core حقيقي بعد**. Trust يختبر عقد `/v1/sessions/current` بخادم مزيّف يطابق العقد (§٤) | NOT VERIFIED ضد Core حقيقي |
| Core إلى Move Pro | **لا فحص.** تكامل Move Pro مع Core مؤجّل في `deferred/core-integration` | NOT VERIFIED |
| Core إلى Tools | اختبار بصمة العقد في Tools | تغيير الملف دون تحديث البصمة |

## ٤. الفجوات المعلنة

- **Trust:** الاختبارات الحالية تحاكي Core. اختبار Trust ضد Core حقيقي بند مفتوح في سجل عمل Trust.
- **Move Pro:** هجرات `deferred/core-integration` لا تُطبّق في الإنتاج. نتائج PostgreSQL المعزول لا تمثل حالة الإنتاج.
- **قراءة الهوية غير محصورة بالمنظمة:** أي خدمة تحمل `identity.read` تقرأ أي هوية. يلزم قرار مالك (حصر بالمنظمة أو بالعلاقة) قبل أن يستهلكها مستهلك ثانٍ.
- **مُصدر الإشعارات في Market:** غير مبني. رحلة الإشعار من طرف إلى طرف غير مُتحقق منها.
