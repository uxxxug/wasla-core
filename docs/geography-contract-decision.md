# مذكّرةُ قرارِ المالك: إظهارُ حقولِ الجغرافيا الجديدة في العقد — v1 إضافيّاً أم `/v2`؟

> **الحالة:** بانتظارِ قرارِ المالك · **التاريخ:** 2026-12-13 · **المرجع:** ADR 0032، ADR 0030، `contracts/registry.json`
> **ما نُفِّذ دون انتظارِ القرار:** لا شيءَ في العقد. `contracts/openapi/core-v1.yaml` **لم يتغيّر بايتاً واحداً**، وردودُ
> HTTP تُسقَطُ إلى خصائصِ v1 الموثَّقةِ حرفياً (`src/modules/geography/v1.ts`)، فلا يتسرّبُ حقلٌ جديدٌ إلى السلك.

## ١. ما الذي صار موجوداً في النطاق ولا يظهرُ في العقد

| الكيان | حقولٌ جديدة في النطاق والتخزين (هجرة 0029) |
| --- | --- |
| `Country` | `name_en`، `default_locale` (BCP 47)، `default_timezone` (IANA)، `source_import_id` |
| `Region` | `name_en`، `source_import_id` |
| `City` | `name_en`، `city_code`، `legacy_codes[]`، `coordinate_source`، `source_import_id` |
| `ServiceArea` | `name_en` |
| `District` (جديد) | جدولٌ كامل: `district_id`، `city_id`، `code`، `name`، `name_en`، `status` |
| `GeographyImport` (جديد) | سجلُّ الاستيرادِ ومصدرُه وبصمتُه — إداريّ، لا يُقترَحُ إظهارُه للمنتجات |

كلُّها **اختياريّةٌ قابلةٌ للفراغ** (`null` = لم يُزوِّدها مصدرٌ بعد). لا حقلَ جديداً **إلزاميّاً** على أيِّ مستهلك.

## ٢. القيدُ الذي يجعلُ هذا قراراً لا تعديلاً

- **عقدُ v1 مُغلَقُ الردود عملياً.** بوابةُ الاختبار `tests/support/openapi.ts` ترفضُ أيَّ خاصيّةٍ غيرِ موثَّقةٍ في
  الردّ، فإظهارُ `name_en` يستلزمُ تعديلَ `core-v1.yaml`.
- **Move Pro يحملُ نسخةً منسوخةً حرفياً من العقد.** `contracts/registry.json → vendored` يربطُ
  `wasla-move-pro: docs/contracts/core/transport/core-v1.yaml` بـ`contracts/openapi/core-v1.yaml`، وفحصُ `X3` في
  `contract-registry.yml` يفشلُ ما لم تتطابقِ النسختانِ بايتاً ببايت، إلّا بإعفاءٍ (`waivers`). **الإعفاءاتُ ممنوعةٌ على
  هذا المسار** بتوجيهِ المالك، فتعديلُ العقدِ في Core وحدَه يُحمِّرُ `X3` حتى تُحدَّثَ نسخةُ Move Pro.
- **هذا ما أُغلِقَ عليه الطلبُ #115** (`feat/geography-city-name-en`): أضافَ `name_en` إلى العقدِ فاصطدمَ بـ`X3`.
- **لا مستهلكَ مسجَّلٌ لعملياتِ الجغرافيا.** الأطرافُ (`parties`) لكلِّ عمليّاتِ `/v1/geography/*` الثماني في
  `contracts/registry.json` فارغة، وبحثٌ في نسخةِ Move Pro المحليّة (`c110ac1`) لم يجدْ استدعاءً لـ`/v1/geography`.
  Move Pro يملكُ جدولَ `cities` خاصّاً به برمزِ `code` (مثلاً `apps/gateway/src/admin/queries.ts`)، فمطابقةُ رموزِه
  برمزِ `city_code` في Core قرارُ تكاملٍ لاحقٌ منفصل.

## ٣. الخيارات

### الخيار (أ) — إضافةٌ اختياريّةٌ داخل v1، بتحديثٍ منسَّقٍ لنسخةِ Move Pro

- **ما يتغيّر:** خصائصُ اختياريّةٌ قابلةٌ للفراغ تُضافُ إلى مخطّطاتِ `Country`/`Region`/`City`/`ServiceArea` (لا تُضافُ إلى
  `required`)، وعمليّةٌ جديدة `GET /v1/geography/cities/{city_id}/districts`. هذا «إضافيٌّ» بتعريفِ سياسةِ v1 في
  `contracts/registry.json` («new response fields, new operations»).
- **الكلفة:** طلبانِ متزامنان — Core يعدّلُ العقد، وMove Pro يحدّثُ نسختَه المنسوخةَ في الطلبِ المقابل — مع نافذةٍ يكونُ
  فيها `X3` أحمرَ على أحدِهما، أو إعفاءٌ مؤقّتٌ **يقرّرُه المالكُ لا هذا المسار**.
- **الخطر:** مستهلكٌ يتحقّقُ من الردِّ بمخطّطٍ مغلَق (`additionalProperties: false`) قد يرفضُ الحقلَ الجديد. لا مستهلكَ
  معروفاً يفعلُ ذلك اليوم.

### الخيار (ب) — سطحُ `/v2/geography`

- **ما يتغيّر:** عقدٌ جديدٌ `core-v2` (أو مسارٌ `/v2/geography/*`) يحملُ الحقولَ الجديدة، ويبقى v1 كما هو.
- **الكلفة:** سطحٌ ثانٍ يُصانُ ويُختبَرُ ويُسجَّلُ في `registry.json`، وقرارُ هل يُنسَخُ إلى Move Pro.
- **متى يلزم حتماً:** إن قرّرَ المالكُ أن يصبحَ أيُّ حقلٍ جديدٍ **إلزاميّاً** على المستهلك (مثلاً «كلُّ مدينةٍ لها
  `city_code`» أو «`name_en` مطلوب»)، فذلك تغييرٌ كاسرٌ في v1 ويستلزمُ `/v2` بنصِّ السياسة (R-2).

### الخيار (ج) — الإبقاءُ على الوضعِ الحاليّ (المنفَّذ)

- النطاقُ والتخزينُ والاستيرادُ يحملونَ كلَّ شيء؛ HTTP v1 لا يُظهرُ شيئاً جديداً. صالحٌ ما دامَ لا منتجَ يحتاجُ الاسمَ
  الإنجليزيَّ أو الرمزَ عبرَ الواجهة.

## ٤. توصيةُ المسار

**(ج) الآن، ثمّ (أ) حين يطلبُ منتجٌ الحقول**، بطلبَينِ منسَّقَين مع Move Pro وبقرارِ المالكِ في نافذةِ `X3`.
**(ب)** فقط إن صارَ حقلٌ إلزاميّاً. وقرارٌ ملحقٌ مطلوبٌ في كلِّ الأحوال: `POST /v1/geography/countries` يبقى
«آخرُ كاتبٍ يفوز» لـ`name`/`default_currency`/`status` بنصِّ العقد؛ المستوردُ لا يكتبُ فوقَ قيمة، لكنّ مسؤولاً
بصلاحيّةِ `organization.write` يستطيع، والاستيرادُ التالي سيكشفُ ذلك انحرافاً ويرفض.

## ٥. الرقعةُ الجاهزةُ للخيار (أ) — لا تُطبَّقُ قبلَ القرار

```yaml
# contracts/openapi/core-v1.yaml → components.schemas (إضافةٌ فقط، لا تغييرَ في required)
    Country:
      properties:
        name_en: { type: string, nullable: true }
        default_locale: { type: string, nullable: true, description: "BCP 47, e.g. ar-SA" }
        default_timezone: { type: string, nullable: true, description: "IANA, e.g. Asia/Riyadh" }
    Region:
      properties:
        name_en: { type: string, nullable: true }
    City:
      properties:
        name_en: { type: string, nullable: true }
        city_code: { type: string, nullable: true, description: "Licensed source code; unique per country" }
        legacy_codes: { type: array, items: { type: string }, description: "Retired codes; append-only" }
        coordinate_source: { type: string, nullable: true }
    ServiceArea:
      properties:
        name_en: { type: string, nullable: true }
    District:
      type: object
      required: [district_id, city_id, country_code, code, name, status]
      properties:
        district_id: { type: string, format: uuid }
        city_id: { type: string, format: uuid }
        country_code: { type: string }
        code: { type: string }
        name: { type: string }
        name_en: { type: string, nullable: true }
        status: { type: string, enum: [active, inactive] }
# paths: GET /v1/geography/cities/{city_id}/districts → 200 { districts: District[] }
```

وعندَ التطبيق: تُحذَفُ الإسقاطاتُ في `v1.ts` أو تُوسَّعُ بالحقولِ المعتمدة، ويُحدَّثُ `registry.json` (عمليّةُ الأحياء)،
وتُحدَّثُ نسخةُ Move Pro في الطلبِ المقابل، ويُحدَّثُ `docs/http-*.md` المعنيّ.

## ٦. ما يُطلَبُ من المالك

1. اختيارُ (أ) أو (ب) أو (ج) لإظهارِ الحقول.
2. إن كان (أ): الإذنُ بنافذةِ `X3` الحمراء أو بإعفاءٍ مؤقّتٍ يقرّرُه المالك، وتكليفُ مسارِ Move Pro بالتحديثِ المقابل.
3. هل يصبحُ `city_code` أو `name_en` إلزاميّاً على المستهلكين يوماً؟ إن نعم فهو `/v2`.
4. مطابقةُ جدولِ `cities` في Move Pro برموزِ Core حين يصلُ مصدرٌ مرخَّص — قرارُ تكاملٍ عبرَ المستودعات.
