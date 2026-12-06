# تدقيقُ الاستلامِ الهندسيِّ — 2026-12-06

> **النطاق:** الفقرة ٨ من التكليف الهندسيِّ الشامل. البيانات أُخذت مباشرةً من GitHub (`gh api` وسجلّات CI)
> في 2026-12-06 بتوقيت UTC، لا من الذاكرة ولا من وثائقَ سابقة. المستودعُ `waslah-move` قُرئ فقط ولم يُعدَّل.
> كلُّ ما يُذكر هنا حالةُ **المستودعات وبيئة CI**، وليس حالةَ الإنتاج.

## ١. ملخّص

| المستودع | الفرع الافتراضي | آخر commit على main | CI على main | طلبات مفتوحة |
| --- | --- | --- | --- | --- |
| `wasla-core` | `main` | `9c7c7401` (2026-12-06) | **ناجح** | 0 |
| `wasla-market` | `main` | `80bb3ba3` (2026-12-04) | **فاشل** (governance-guard، verify، image-supply-chain)؛ النسخ الاحتياطي فاشل | 0 (دُمج #6، بوابة التوثيق، في `0b66e021`) |
| `wasla-move-pro` | `main` | `c6abdac3` (2026-12-06) | **ناجح**؛ «Production Readiness» فاشلٌ بالتصميم | 7 (Dependabot) |
| `waslah-move` (للقراءة فقط) | `main` | `0b0bc807` (2026-12-04) | «Production Readiness» فاشل | 4 (#746، #724، #674، #673) |
| `wasla-trust` | `main` | `9b9083e` (2026-12-04)، commit واحد | لا CI | 0 |

## ٢. التفاصيل لكلِّ مستودع

### ٢-أ. `wasla-core`

- **الفروع (12):** `main` و11 فرعاً قديماً: `feat/trust-module`، `feat/i1-identity-link`، `feat/identity-public-handle`،
  `feat/m46-oldest-age-gauges`، `runtime/relay-workers`، `hosting/close-h1-h4`، `hosting/pool-error-survival`،
  `docs/adr-0022-integration-through-core`، `docs/hosting-readiness`، `docs/stage-0-architecture`، `chore/m46-fix-test-count`.
  لم يُحذف أيٌّ منها، وحذفُها يحتاج مراجعةً تثبت أنها مدموجة.
- **CI:** وظيفتا «Verify without a database» و«Verify against PostgreSQL» ناجحتان على `9c7c7401`.
  في الوظيفة الأولى نجحت 71 ملفَّ اختبار وتُخطّي 3 (اختبارات قاعدة البيانات، لأنه لا توجد قاعدة)؛
  في الوظيفة الثانية نجحت 74/74 (أي أن الثلاثة المتخطّاة تعمل فعلاً على PostgreSQL). في الشيفرة 16 علامةَ تخطٍّ.
- **الهجرات:** 46 ملفّاً في `db/migrations`.
- **الاعتماديات:** `npm audit --omit=dev` → 0. أدوات التطوير → 7: `vitest`/`tinypool` حرجة،
  `vite`/`source-map-js` عالية، `esbuild`/`vite-node`/`@vitest/mocker` متوسطة. لا تصل إلى الإنتاج، لكنها تعمل داخل CI.
  تنبيهات Dependabot **معطّلة** (API 403).
- **ملفّات العمل المفتوح:** `ROADMAP.md`، `docs/roadmap-status.md`، `docs/architecture/stage-0/IMPLEMENTATION_STATUS.md`،
  `docs/architecture/stage-0/OPEN_WORK_REGISTER.md` (D-1…D-8 وO-1…O-20 وMV-1).
- **العقود المنشورة:** 27 مخطّطاً في `contracts/events/` (منها `envelope`)، تغطّي `core.fulfillment.*`،
  `core.payment.*`، `core.subscription.*`، `core.reputation.*`، `core.identity.verified`، `core.money.credited`،
  `market.order.created`، `market.review.rated/retracted`، `move.identity.linked`، `move.job.accepted/completed/rejected`.

### ٢-ب. `wasla-market`

- **الفروع:** `main`، `fix/clm-0576-attestation-verify-gate` (قديم)، `governance/clm-0706-doc-gate` (PR #6).
- **CI على main (run 47377674877):** يفشل في `governance-guard` (ثغرات اعتماديات، سجلّ المخاطر فيه 26 مشكلة،
  حداثة الفروع، الاختبار الذاتي T2 15/16)، وفي `verify`، وفي `image-supply-chain`. هذا الفشل موجود قبل الاستلام.
- **النسخ الاحتياطي (RISK-0055):** آخر 4 تشغيلات فاشلة (2026-12-04 و2026-12-05)، والسبب
  `SUPABASE_DB_URL secret is missing` (وكذلك `BACKUP_PASSPHRASE`). المستودع ليس لديه الأسرار، وهذا **إجراء خارجي يعود للمالك**
  ولا أنفّذه دون تكليف تشغيلي. **النتيجة: لا يوجد الآن نسخٌ احتياطيٌّ آليٌّ مُثبت لقاعدة Market.**
- **الثغرات في اعتماديات الإنتاج:** `ws` عالية GHSA-37g9-w4hg-h9qr (الإصلاح ≥ 8.23.0)، `i18next` متوسطة
  GHSA-6jcc-5g8w-32mx (الإصلاح ≥ 26.3.4).
- **الاختبارات:** 596 ملفّاً متتبَّعاً (BASELINE)، 112 علامةَ تخطٍّ في الشيفرة. اختبارات التكامل على قاعدة البيانات
  تعمل في وظائف `db-integration (*)` و`exit-gate-e2e (*)`.
- **الهجرات:** 126 ملفَّ SQL من Drizzle تحت `services/*/drizzle`.
- **ملفّات العمل المفتوح:** `docs/16-progress/` (LAUNCH_EXECUTION_BOARD، TASK_LOG، WORK_CLAIMS)، `ROADMAP.md`.
- **فجوةٌ بين الوثائق والواقع:** يقول `docs/00-rules/STATE_SYNC_RULE.md` (السطر 174) إن حماية `main` مفعّلة
  مع `enforce_admins: true` وCODEOWNERS، لكن عند الاستلام لم يكن على `main` أيُّ حماية فرعٍ ولا Ruleset.
  الآن يوجد Ruleset 28847702 (بوابة التوثيق، بلا تجاوز)، لكن `governance-guard` و`verify` ليستا ضمن الحالات المطلوبة
  لأنهما فاشلتان على `main`، ولا يوجد CODEOWNERS نافذ. تصحيح العبارة نفسها في Market بندٌ مفتوح.

### ٢-ج. `wasla-move-pro`

- **الفروع (10):** `main`، `feat/core-live-interop`، `feat/identity-linked`، وفروع Dependabot.
- **CI على main:** `CI` و«Execution roadmap» و«Roadmap freshness» ناجحة. «Production Readiness (declaration gate)»
  يفشل **بالتصميم**: يرفض إعلان الجاهزية للإنتاج لأن البنود PRD-008 وPRD-009 وPRD-101 محجوبة (Blocked)،
  وبوابات الإطلاق التجاري PRD-201…205 مفتوحة. هذا الفشل صحيح ولا يُعالَج بتعطيل البوابة.
- **الاختبارات:** `bun test` → 11838 اختباراً في 922 ملفّاً، **2345 متخطّى**، 0 فاشل. معظم المتخطّى يحتاج PostgreSQL
  ويعمل في وظيفة «تكامل على PostgreSQL حقيقي». يجب حصرُ ما بقي متخطّياً في كلتا الوظيفتين (O-جديد، §٤).
- **الهجرات:** 419 (412 Supabase + 7 في `deferred/core-integration`).
- **الاعتماديات:** `bun audit` → 0 ثغرات. هناك 7 طلبات Dependabot مفتوحة، وكلُّ واحد منها يحتاج الآن كتلةَ إعلانٍ ووثيقة
  ليمرّ من بوابة التوثيق.

### ٢-د. `waslah-move` (للقراءة فقط)

- آخر commit `0b0bc807`؛ 418 هجرةً؛ 919 ملفَّ اختبار؛ 4 طلبات مفتوحة. هو المصدر الذي أُخذ منه Move Pro،
  ولا تُجرى عليه أيُّ تعديلات.

### ٢-هـ. `wasla-trust`

- commit واحد (`9b9083e`، «نسخة مستقلة من وصلة ترست»)، 27 ملفّاً: نطاق `wasla-code` و`qr-token`، وتخزين بثلاث طرق
  (ذاكرة/PostgreSQL/DB)، وHTTP، وهجرة واحدة. لا يوجد CI ولا Ruleset ولا بوابة توثيق. مصيره ينتظر قرار المالك **D-5**.

## ٣. التبعيات بين المستودعات

- **لا يوجد اتصال مباشر بين Move وMarket:** Move Pro لا يحتوي أيَّ عنوانٍ أو عميلٍ لـMarket، وMarket لا يحتوي أيَّ عنوانٍ لـMove.
  الإشارات الوحيدة هي قيمة `producer` في مخطّط المغلَّف، واختبارات ترفض حدثاً منتجه `wasla-move` داخل Market.
- **Move Pro → Core:** يُنتج `move.identity.linked` (P-1، مبني لكن غير موصول بموضع النداء، R-13/ADR-W09)،
  وكذلك `move.job.accepted/completed/rejected`، ويستهلك `core.fulfillment.*`.
- **Market → Core:** `market.order.created` و`market.review.rated` عبر `services/delivery/src/core-bridge/relay.ts`،
  ويستهلك `core.fulfillment.dispatched/cancelled/completed/executed_after_cancellation`.
- **العودة من Core إلى Move Pro بعد ربط الهوية:** غير مبنية، لأنها تنتظر قرار المالك **D-2** (حدث أم استجابة متزامنة).

## ٤. ما يمكن تنفيذه الآن وما يحتاج إجراءً خارجيّاً

| البند | الحالة | من ينفّذه |
| --- | --- | --- |
| بوابة التوثيق في المستودعات الثلاثة | **منجَز**: نافذة في الثلاثة ومُثبتة بطلبٍ تجريبيٍّ مرفوض (`DOCUMENTATION_RULE.md §٧`) | — |
| P-1.7 الطرف المُنتِج والمستهلِك في Core (التحقق، Outbox، idempotency) | ممكن الآن | أنا |
| P-1.7 مسار العودة إلى Move Pro وتحديث `core_identity_id` | محجوب على **D-2** | المالك يقرّر |
| M8-04 وتكامل Market مع Core في بيئة CI معزولة | ممكن الآن | أنا |
| إصلاح فشل CI على main في Market (`ws`، `i18next`، سجلّ المخاطر) | ممكن الآن جزئيّاً | أنا |
| أسرار النسخ الاحتياطي في Market (`SUPABASE_DB_URL`، `BACKUP_PASSPHRASE`) | محجوب | المالك (أسرار إنتاج) |
| P-1.3 استعادة مقيسة في أقل من 30 دقيقة على الإنتاج | محجوب على تكليف تشغيلي | المالك |
| تفعيل تنبيهات Dependabot | إعداد في المستودع | المالك أو بتفويض صريح |
| مصير `wasla-trust` | محجوب على **D-5** | المالك |
| حذف الفروع القديمة في Core | يحتاج إثباتاً أنها مدموجة ثم موافقة | لاحقاً |

## ٥. المراجع

- ADR 0023 وتعديله: `docs/adr/0023-documentation-in-the-same-change.md`؛ القاعدة: `docs/governance/DOCUMENTATION_RULE.md`.
- السجلّ: `docs/architecture/stage-0/OPEN_WORK_REGISTER.md`.
- إعلان GitHub عن حجب `pull_request_target`: https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/
