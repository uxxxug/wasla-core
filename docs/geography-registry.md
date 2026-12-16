# سجلُّ الجغرافيا: أسماءٌ ثنائيّةُ اللغة، استيرادٌ يرفضُ الانحراف، ومصدرٌ محفوظ

> **الحالة:** منفَّذ ومختبَر على PostgreSQL حقيقيّ · **التاريخ:** 2026-12-13 · **القرار:** ADR 0032 · **الهجرة:** `0029_geography_bilingual_provenance`
> **الوحدة:** `src/modules/geography/` — `dataset.ts` · `service.ts` · `repository.ts` · `pg-repository.ts` · `sa-registry.ts` · `sa-seed.ts` · `seed-cli.ts` · `address.ts` · `v1.ts`
> **قرارُ العقد المفتوح:** `docs/geography-contract-decision.md`

## ١. ما وُجِدَ معيباً على `main` (`743920c`)، مثبَتاً على PostgreSQL حقيقيّ

| # | العيب | الإثبات |
| --- | --- | --- |
| D1 | **الاسمُ الإنجليزيُّ لا يُحفَظ.** `sa-registry.ts` يحملُ `name_en` للدولةِ والمناطقِ الثلاثَ عشرة، لكنّ `sa-seed.ts` كان يمرّرُ `name: registry.country.name_ar` و`name: record.name_ar` فقط، ولا عمودَ `name_en` في أيِّ جدولٍ جغرافيّ | بعدَ البذرِ لا صفَّ يحملُ اسماً لاتينيّاً؛ `information_schema.columns` بلا `name_en` |
| D2 | **إعادةُ البذرِ تكتبُ فوقَ القيمِ بصمت.** `registerCountry` إدراجٌ-أو-تحديث؛ اسمُ الدولةِ المعدَّلُ إلى `EDITED` أعادَه البذرُ الثاني عربيّاً وأبلغَ نجاحاً | تعديلٌ يدويٌّ ثمّ بذرٌ ثانٍ |
| D3 | **أمرُ المشغِّلِ لا يعمل.** `npm run geography:seed` → `sh: vite-node: not found` (ليس اعتماديّةً في المستودع) | تشغيلُ الأمر. نفسُ العيبِ كان في `replay` و`revive` و`bootstrap:credential`، وأُصلِحَ بالنمطِ نفسِه مع بوابةِ CI (`docs/governance/NPM_SCRIPTS_START.md`) |
| D4 | **المصدرُ سطرُ سجلٍّ لا بيان.** المصدرُ والإصدارُ يُطبَعانِ ولا يُخزَّنان، ولا بصمةَ للمحتوى | لا جدولَ ولا عمودَ يحملُهما |
| — | اختباراتُ البذرِ تعملُ على الذاكرةِ وحدَها | `tests/geography-registry.test.ts` قبلَ هذا التغيير |

## ٢. النموذجُ بعدَ الهجرة 0029

| الجدول | الجديد | القيود |
| --- | --- | --- |
| `country` | `name_en`، `default_locale`، `default_timezone`، `source_import_id` | `name_en` غيرُ فارغٍ إن وُجِد؛ `default_locale` بصيغةِ BCP 47؛ `default_timezone` بصيغةِ IANA (`Area/Location`) |
| `region` | `name_en`، `source_import_id` | — |
| `city` | `name_en`، `city_code`، `legacy_codes text[] not null default '{}'`، `coordinate_source`، `source_import_id` | `city_country_code_city_code_key` فريدٌ لكلِّ دولة؛ `coordinate_source` غيرُ فارغٍ إن وُجِد |
| `service_area` | `name_en` | الحدودُ كما هي، لا يُضافُ شيءٌ مُختلَق |
| `district` (جديد) | `district_id`، `city_id`، `country_code`، `code`، `name`، `name_en`، `status`، `source_import_id` | `district_city_id_code_key` فريد؛ RLS مفعَّل |
| `geography_import` (جديد) | `import_id`، `dataset`، `dataset_version`، `source`، `source_edition`، `source_url`، `licence`، `retrieved_on`، `content_sha256`، `test_only`، `outcome`، `report jsonb`، `correlation_id`، `imported_at` | `outcome ∈ {applied, unchanged, refused}`؛ `content_sha256` أربعةٌ وستّون حرفاً ستّ عشريّاً؛ صفٌّ يُدرَجُ ولا يُحدَّث؛ RLS مفعَّل |

**`name` يبقى الاسمَ الرسميَّ بلغةِ الدولة** (العربيّةُ للسعوديّة) بلا تغييرٍ في معناه. **`name_en = null` يعني
«لم يزوِّدْه مصدرٌ بعد»** لا «مثلُ `name`»، ولا يُشتَقُّ ولا يُترجَمُ آليّاً.

**التراجعُ (`0029…down.sql`) يحذفُ** الأعمدةَ والجدولينِ الجديدين، فتضيعُ الأسماءُ الإنجليزيّةُ والرموزُ والأحياءُ
وسجلُّ الاستيراد؛ و`name` وكلُّ عمودٍ سابقٍ للهجرةِ لا يُمَسّ. الترقيةُ على قاعدةٍ مأهولةٍ قبلَ 0029 مجرَّبة: الصفوفُ
القائمةُ تأخذُ `legacy_codes = '{}'` و`name_en = null`، والبذرُ التالي يملأُ ولا يكتب فوق.

## ٣. صيغةُ البيانات `wasla.geography.dataset.v1`

```json
{
  "format": "wasla.geography.dataset.v1",
  "dataset": "sa.regions", "version": "…",
  "provenance": { "source": "…", "edition": "…", "source_url": "https://…", "licence": "…",
                  "retrieved_on": "YYYY-MM-DD", "test_only": false, "scope": "…" },
  "country": { "country_code": "SA", "name_ar": "…", "name_en": "…", "default_currency": "SAR",
               "default_locale": "ar-SA", "default_timezone": "Asia/Riyadh" },
  "regions":   [{ "code": "SA-01", "name_ar": "…", "name_en": "…" }],
  "cities":    [{ "region_code": "SA-01", "city_code": "…", "name_ar": "…", "name_en": null,
                  "latitude": 0, "longitude": 0, "coordinate_source": "…", "legacy_codes": [] }],
  "districts": [{ "city_code": "…", "code": "…", "name_ar": "…", "name_en": null }]
}
```

(القيمُ أعلاه عناصرُ نائبةٌ للشكل، لا بيانات.) `datasetProblems` يرفضُ قبلَ أيِّ كتابة: صيغةً غيرَ معروفة، تاريخَ
استرجاعٍ غيرَ صالحٍ أو في المستقبل، رمزَ منطقةٍ ليس ISO 3166-2 **للدولةِ نفسِها**، تكراراً في الرموز، اسماً فارغاً،
إحداثيّاتٍ خارجَ المدى أو `(0, 0)` بالضبط، `coordinate_source` فارغاً، رمزاً قديماً يساوي الرمزَ الحاليَّ أو مكرَّراً،
حيّاً لمدينةٍ ليست في البيانات، و**مدناً أو أحياءً بلا ترخيصٍ ورابطِ مصدر** ما لم تُعلَّمِ البياناتُ `test_only`.

البصمةُ `content_sha256` (sha256) تُحسَبُ على JSON قانونيٍّ (مفاتيحُ مرتّبة، بلا مسافات)، فالمحتوى نفسُه يعطي البصمةَ نفسَها مهما
اختلفَ ترتيبُ الحقولِ في الملف.

## ٤. سياسةُ الاستيراد: أنشِئْ واملأْ، ولا تكتبْ فوقَ قيمة

`GeographyService.importDataset(dataset, { correlation_id, dry_run })` يخطّطُ نقيّاً (`planImport`) ثمّ ينفّذُ في
معاملةٍ واحدة:

- **إنشاء** صفٍّ غيرِ موجود، ويحملُ `source_import_id`.
- **ملء** عمودٍ قيمتُه `null` بقيمةِ المصدر (`UPDATE … WHERE col IS NULL` مع فحصِ عددِ الصفوف). خسارةُ السباقِ مع
  كاتبٍ آخرَ → 409 وتراجعُ المعاملةِ كلِّها.
- **انحراف** — قيمةٌ مخزَّنةٌ تخالفُ المصدر → **الاستيرادُ كلُّه مرفوض** (`refused`)، لا يُكتبُ صفٌّ مرجعيٌّ واحد،
  ويُسجَّلُ صفُّ `geography_import` بالتقريرِ الكاملِ (`entity`، `key`، `field`، `stored`، `incoming`، `reason`).
  يُعَدُّ انحرافاً: اختلافُ الاسمِ أو الاسمِ الإنجليزيِّ المخزَّنِ أو العملةِ أو اللغةِ أو المنطقةِ الزمنيّة؛ إعادةُ ترميزِ
  مدينة؛ رمزٌ قديمٌ يعودُ رمزاً حاليّاً لمدينةٍ أخرى؛ إسقاطُ رمزٍ قديمٍ مخزَّن؛ مدينةٌ مُدخَلةٌ يدويّاً بالاسمِ نفسِه في
  المنطقةِ نفسِها؛ إحداثيّاتٌ منقولة؛ تغيُّرُ `coordinate_source`.
- **`absent_from_source`** — صفٌّ مخزَّنٌ لا يذكرُه المصدرُ يُبلَّغُ ولا يُحذَفُ ولا يُعطَّل.
- النتيجة `applied` إن كُتبَ شيء، `unchanged` إن لم يكنْ ما يُكتَب. كلُّ محاولةٍ — حتى المرفوضة — صفٌّ في
  `geography_import` وقيدُ تدقيقٍ `geography.import.<outcome>` في المعاملةِ نفسِها. `dry_run` يحسبُ التقريرَ ولا يكتبُ
  شيئاً، ولا حتى صفَّ الاستيراد.

تغييرُ اسمٍ أو رمزٍ مخزَّنٍ قرارُ مالكٍ بفعلٍ صريح، لا أثرٌ جانبيٌّ لإعادةِ تشغيل.

## ٥. الرموزُ والإحداثيّات

- **`city_code`** رمزُ المصدرِ المرخَّص، فريدٌ لكلِّ دولة، و`null` للمدنِ المُدخَلةِ يدويّاً عبرَ `POST /v1/geography/cities`.
- **`legacy_codes` إضافيٌّ فقط**: الرمزُ الذي أحالَه المصدرُ إلى التقاعدِ يبقى ليظلَّ المرجعُ القديمُ قابلاً للحلّ. لا يُحذَفُ
  رمزٌ قديم، ولا يُعادُ استعمالُه لمدينةٍ أخرى.
- **`coordinate_source`** إلزاميٌّ لكلِّ مدينةٍ مستورَدة؛ النقطةُ داخلَ المدى، و`(0, 0)` مرفوضة. المدينةُ المُدخَلةُ
  يدويّاً تبقى `coordinate_source = null` (مصدرُها الطلبُ الإداريُّ المدقَّق).
- **مناطقُ الخدمة** بلا تغييرٍ في الهندسة (`polygon`/`radius`)، ولم يُضَفْ أيُّ حدّ.

## ٦. العناوين

`address.ts` يعرّفُ `StructuredAddress` ويتحقّقُ من مكوّناتِ العنوانِ الوطنيِّ السعوديِّ كما تنشرُها سبل: رقمُ المبنى ٤
أرقام، الرقمُ الإضافيُّ ٤، الرمزُ البريديُّ ٥، والعنوانُ المختصرُ ٤ أحرفٍ و٤ أرقام؛ الأرقامُ العربيّةُ-الهنديّةُ
تُطبَّعُ أوّلاً ([سبل — العنوان الوطني](https://splonline.com.sa/en/national-address-1/)،
[العنوان الوطني](https://www.address.gov.sa/index-en.html)،
[صيغة UPU للسعودية](https://www.upu.int/UPU/media/upu/PostalEntitiesFiles/addressingUnit/sauEn.pdf)).
**لا جدولَ عناوين**: لا متطلّبَ يطلبُ من CORE تخزينَها. التحقّقُ من وجودِ العنوانِ فعلاً يحتاجُ واجهةَ سبل (§٨).

## ٧. جاهزيّةُ تعدّدِ الدول

- اللغةُ والمنطقةُ الزمنيّةُ والعملةُ أعمدةٌ على `country`، قابلةٌ للفراغ، بلا قيمةٍ مفترَضة لغيرِ السعوديّة.
- رموزُ المناطقِ تُفحَصُ ISO 3166-2 لدولتِها، فبياناتُ `AE` أو `JO` أو `EG` أو `YE` تمرُّ بالمسارِ نفسِه.
- الضريبةُ تبقى `TaxPolicy` مفتاحُها `country_code` (`src/modules/money/policy.ts`، ADR 0029)، ولا عمودَ ضريبيّاً في
  الجغرافيا. لم يُخترَعْ أيُّ متطلّبٍ قانونيٍّ لدولةٍ أخرى.

## ٨. البياناتُ الخارجيّةُ المطلوبة (لم تُحصَّل)

لم يُحصَّلْ مصدرٌ مرخَّصٌ مؤرَّخٌ للمدنِ أو الأحياءِ أو الإحداثيّاتِ أو حدودِ الخدمة. لذلك: المستوردُ والتحقّقُ جاهزان،
والاختباراتُ تستعملُ بياناتٍ **خياليّةً معلَّمةً `test_only`** ببادئةِ `TEST-`، والأمرُ التشغيليُّ يرفضُها.

| المصدر | ما يقدّمُه | الترخيص / الوصول | المطلوب |
| --- | --- | --- | --- |
| واجهةُ العنوانِ الوطنيّ (سبل) | بحثٌ (Lookups) للمناطقِ والمدنِ والأحياء، وتحقّقٌ من العناوين ([سبل API](https://splonline.com.sa/en/national-address-api/)، [بوابة المطوّرين](https://api.address.gov.sa/)، [خدمات الأعمال](https://www.address.gov.sa/business-services-en.html)) | مفتاحُ API واشتراكٌ تجاريّ | مفتاحٌ وترخيصٌ يقبلُه المالك، وشروطُ إعادةِ الاستعمال |
| المنصّةُ الوطنيّةُ للبياناتِ المفتوحة | مجموعاتُ بياناتٍ حكوميّة برخصةِ البياناتِ المفتوحةِ السعوديّة (مشاركة وتعديل مع الإسناد) ([my.gov.sa](https://my.gov.sa/en/content/open-Data)، [شروط data.gov.sa](https://data.gov.sa/en/policies/terms)، [سياسة وزارة الاقتصاد](https://mep.gov.sa/en/knowledge-base/open-data/policy)) | مفتوحة بشرطِ الإسناد | اختيارُ مجموعةٍ محدَّدةٍ مؤرَّخةٍ للمدن/الأحياء وقبولُ المالكِ للرخصة |
| الهيئةُ العامّةُ للإحصاء | قواعدُ بياناتٍ إحصائيّة ([GASTAT](https://www.stats.gov.sa/en/home)، [قاعدة البيانات](https://database.stats.gov.sa/Build_Reports/main/home)، [DataSaudi API](https://api.datasaudi.sa/tesseract/data.jsonrecords?cube=gastat_detailed_population&drilldowns=Governatorate,Year&measures=Population&limit=250,0&locale=en)) | تحقّقٌ من الشروطِ مطلوب | سكّانٌ حسبَ المحافظة — ليس سجلَّ مدنٍ برموز |
| جيوبورتال الهيئةِ العامّةِ للمساحة | بياناتٌ مكانيّة ([GEOSA](https://www.geoportal.sa/geoportal/)) | بطلب | حدودٌ وإحداثيّاتٌ بطلبٍ رسميّ |

| الهيئةُ العامّةُ للإحصاء — المحافظات | معرّفاتُ محافظاتٍ خاصّةٌ بالهيئة (مثل `101` الدلم) في [DataSaudi](https://api.datasaudi.sa/tesseract/data.jsonrecords?cube=gastat_detailed_population&drilldowns=Governatorate,Year&measures=Population&limit=250,0&locale=en)؛ تعدادُ 2022: ١٣ منطقةً و١٥٠ محافظة ([منهجيّة التعداد](https://datapulseactive.com/en/methodology/census/)) | تحقّقٌ من الشروطِ مطلوب | قائمةُ محافظاتٍ مؤرَّخةٌ بأسماءٍ ثنائيّةٍ ورخصةٍ مكتوبة |
| بوابةُ البياناتِ المفتوحةِ لإمارةِ الرياض | المحافظةُ مستوى إداريٌّ ثانٍ تحتَ المنطقة ([RCRC open data](https://opendata.rcrc.gov.sa/explore/assets/households-by-house-ownership-status-and-housing-type-for-ar-riyadh-region-2022/)) | بيانات مفتوحة لمنطقةٍ واحدة | لا تكفي للمملكة كلِّها |
| مستخرَجٌ من طرفٍ ثالث لبحثِ سبل | ١٣ منطقة و٤٬٥٨١ مدينة و٣٬٧٣٢ حيّاً ([GitHub](https://github.com/yasseralsamman/saudi-national-address/blob/main/DATA_REFERENCE.md)) | **لا رخصةَ مذكورة** — غيرُ قابلٍ للاستيراد | مراجعةٌ قانونيّة؛ لم يُستورَد ولن يُستورَد بلا رخصة |

**معرّفاتُ سبل ليست ISO:** معرّفُ منطقةِ الرياض في سبل `1` والقصيم `4` ([مرجع API سبل](https://api.address.gov.sa/apireference))، بينما
السجلُّ يستعملُ ISO 3166-2 (`SA-01`، `SA-05`). جدولُ تقابلٍ بينَ الأنظمة (ISO / سبل / الإحصاء) يُبنى بعدَ أن يختارَ المالكُ
المصدر — لا قبلَه — انظر §١١.

حدودُ مناطقِ الخدمةِ قرارٌ تجاريٌّ للمالك، لا بيانٌ يُستورَد.

## ٩. الأمر

```bash
DATABASE_URL=… npm run geography:seed                       # مناطقُ السعوديّة من السجلِّ المشحون
DATABASE_URL=… npm run geography:seed -- --dry-run          # التقريرُ فقط، لا كتابة
DATABASE_URL=… npm run geography:seed -- --dataset f.json   # بياناتٌ مرخَّصة بصيغة v1
```

رموزُ الخروج: `0` طُبِّق أو بلا تغيير · `3` مرفوضٌ لانحراف (التقريرُ يُطبَع، والقاعدةُ كما كانت) · `2` خطأُ استخدام (ومنه ملفٌّ ليس JSON) ·
`1` فشل (ومنه بياناتٌ تخالفُ الصيغة، تُرفَضُ قبلَ أيِّ كتابة). يرفضُ الذاكرةَ وبياناتِ `test_only`. مصدرُ السجلِّ المشحون `ISO 3166-2:SA`
([ISO OBP](https://www.iso.org/obp/ui/#iso:code:3166:SA)) و`licence = null` لأنه لا مدنَ فيه.

## ١٠. الأدلّة

| # | الادّعاء | الدليل |
| --- | --- | --- |
| G-1 | الأسماءُ الإنجليزيّةُ تُحفَظُ للدولةِ والمناطقِ الـ١٣ | `tests/geography-import.test.ts` (ذاكرة + PG) و`tests/geography-registry.test.ts` |
| G-2 | إعادةُ البذرِ `unchanged`؛ قيمةٌ معدَّلةٌ → `refused` والقيمةُ محفوظة | `geography-import.test.ts` — حالاتُ الانحراف على PG |
| G-3 | قاعدةٌ قبلَ 0029 تُملأُ ولا يُكتبُ فوقَها | حالةُ «fills the English names an Arabic-only seed left null» |
| G-4 | كلُّ محاولةٍ تُسجَّلُ ببصمتِها ومصدرِها | `geography_import` في الاختبار وفي تشغيلِ الأمر |
| G-5 | الأمرُ يخرجُ ٣ عندَ الرفضِ على PG حقيقيّ | حالةُ CLI في `geography-import.test.ts` |
| G-6 | ردودُ v1 لا تحملُ حقلاً جديداً | إسقاطُ `v1.ts` مفحوصٌ مقابلَ مخطّطاتِ `core-v1.yaml` |
| G-7 | القيودُ والمفاتيحُ في القاعدةِ تطابقُ إعلاناتِ الاستمرار | `check-parity` و`fk-parity` و`uniqueness-parity` و`column-parity` و`delete-parity` |
| G-8 | لا مدينةَ ولا حيَّ مُختلَقٌ في البذر | `cities(SA-01)` فارغةٌ بعدَ البذر |
| G-9 | تحقّقُ العنوانِ الوطنيّ بحالاتٍ سلبيّة | `tests/geography-address.test.ts` |

## ١١. مستوى المحافظة ونقاطُ الأحياء (الهجرة 0031، ADR 0034)

النموذجُ الآن: **دولة ← منطقة ← محافظة ← مدينة ← حيّ ← عنوان/إحداثيّات**، ومناطقُ الخدمةِ نصفُ قطرٍ حولَ نقطة.

| الجدول | الجديد | القيود |
| --- | --- | --- |
| `governorate` (جديد) | `governorate_id`، `region_id`، `country_code`، `code`، `name`، `name_en`، `status`، `source_import_id` | `governorate_country_code_code_key` فريدٌ لكلِّ دولة؛ فحوصُ الرمزِ والاسمِ والحالة؛ RLS مفعَّل |
| `city` | `governorate_id` قابلٌ للفراغ | مفتاحٌ أجنبيّ؛ اتّفاقُ منطقةِ المدينةِ ومنطقةِ المحافظةِ يفرضُه المستورد |
| `district` | `latitude`، `longitude`، `coordinate_source` | `district_coordinates_check`: الثلاثةُ معاً أو لا شيء، ضمنَ المدى، لا `(0, 0)` |

- `governorates` اختياريّةٌ في `wasla.geography.dataset.v1`؛ غيابُها لا يغيّرُ البصمة، فبصمةُ السجلِّ المشحونِ
  `aec7417f…c754c` باقية (مختبَرة).
- إنشاءٌ وملءُ `name_en`؛ إعادةُ تسميةِ محافظةٍ أو نقلُها إلى منطقةٍ أخرى انحراف. محافظةُ المدينةِ تُملأُ مرّةً ونقلُها انحراف —
  فقط حينَ تحملُ البياناتُ محافظات. نقطةُ الحيِّ تُملأُ مرّةً ونقلُها انحراف. المحافظةُ الغائبةُ عن المصدرِ تُبلَّغُ ولا تُحذَف.
- بياناتُ المحافظاتِ تتطلّبُ `licence` و`source_url` ما لم تكن `test_only`.
- **لا محافظةَ حقيقيّةَ مستورَدة.** الاختباراتُ بمحافظاتٍ خياليّة `TEST-G-…`.
- التراجعُ يُسقطُ الجدولَ والأعمدةَ الأربعة؛ جُرِّبَ على PostgreSQL 18: ترحيل ← بذر ← إدراجُ محافظة ← تراجع ← ترحيل، والمناطقُ الـ١٣
  بأسمائِها الإنجليزيّةِ سليمة.

| # | الادّعاء | الدليل |
| --- | --- | --- |
| G-10 | استيرادُ محافظاتٍ خياليّة وربطُ مدينةٍ ونقطةُ حيّ (ذاكرة + PG) | `geography-import.test.ts` — «imports fictional governorates…» |
| G-11 | ترقيةُ استيرادٍ سابقٍ للمحافظات بالملءِ دونَ كتابةٍ فوق | «upgrades a pre-governorate import…» |
| G-12 | رفضُ إعادةِ التسمية والنقلِ ونقلِ المدينةِ ونقلِ النقطة، ولا يصلُ شيءٌ إلى التخزين | «refuses a renamed or moved governorate…» |
| G-13 | قيودُ القاعدةِ الجديدةُ تطابقُ الإعلانات | `check-parity` و`fk-parity` و`uniqueness-parity` و`column-parity` و`delete-parity` |
