# خريطةُ ملكيّةِ البيانات (Data Ownership Map)

> **الحالة:** مسوّدةٌ للمراجعة · **آخرُ تحقّق:** 2026-12-05 · **القاعدة:** حقيقةٌ واحدةٌ لكلِّ شيء، ومالكٌ واحدٌ لكلِّ حقيقة

## ١. القياسُ قبلَ الحكم

| المستودع | تعريفاتُ الجداولِ في الهجرات | أسماءٌ فريدة | عددُ قواعدِ البيانات | مرجعُ الإثبات |
| --- | --- | --- | --- | --- |
| `wasla-core` | 38 تعريفاً | **38** | قاعدةٌ واحدةٌ **مُعلَنة** في تكوينِ التشغيل | `docs/hosting-readiness.md:15` (عنوانُ اتصالٍ واحد `DATABASE_URL`) · `HIGH` |
| `wasla-market` | 119 تعريفاً | **119** | **`UNVERIFIED`** | 16 مجلّدَ مخططاتِ Drizzle و14 هدفَ فحصٍ؛ **لا دليلَ على عددِ القواعد** · انظر §١-أ |
| `waslah-move` | 103 تعريفاً | **103** | قاعدةُ Supabase واحدةٌ مُشارٌ إليها في وثائقِ التشغيلِ (مشروعٌ واحد) | `docs/directive-item-0-live-diagnosis.md:120` (مشروعُ الإنتاجِ `gczgllrulsqubkyehzep`) · `MEDIUM` (لا `config.toml` في المستودع) |
| `wasla-trust` | 8 تعريفات | **8** | **`UNVERIFIED`** | `migrations/0001_trust_schema.sql` وحدَه؛ **لا تكوينَ تشغيلٍ في المستودع** · `UNKNOWN` |

**تحذيرٌ على عمودِ «عددِ قواعدِ البيانات» — لا يُعمَّم دليلٌ ناقصٌ على الأنظمةِ الثلاثة:**
1. **Core**: الدليلُ موجودٌ صريحاً — `DATABASE_URL` واحدٌ في تكوينِ العمليّةِ الموثَّق
   (`docs/hosting-readiness.md:15`)، فالقولُ «قاعدةٌ واحدة» مسنودٌ إلى تصريحٍ لا إلى استنتاج.
2. **Move**: المشروعُ الواحدُ مذكورٌ في وثائقِ التشغيلِ، لكنّ المستودعَ لا يحملُ `supabase/config.toml`،
   فالثقةُ `MEDIUM` لا `HIGH`: قد يكونُ للمشروعِ فروعٌ (branches) أو قاعدةُ stagingٍ ثانية.
3. **Trust**: **لا يُستدَلُّ بوجودِ ملفِّ هجرةٍ واحدٍ على وجودِ قاعدةٍ واحدة.** الملفُّ يُنشئ 8 جداول،
   والمخزنُ يستقبلُ واجهةَ `Sql` **محقونة** (`src/trust/store/db.ts`، بلا حوضِ اتصالٍ ولا ORM)،
   ولا يصرِّح المستودعُ بأيِّ عنوانِ اتصال. العددُ `UNVERIFIED`.
4. **Market**: وجودُ مجلَّدِ `drizzle/` يعني **مخططاً مُعرَّفاً**، لا قاعدةً منشورةً مستقلّة. العددُ
   `UNVERIFIED`، ولا يُفحَصُ ضمنَ Stage 0 (يتطلّبُ أسرارَ اتصالٍ وقواعدَ بيئةٍ أخرى).

المجموعُ **268** تعريفَ جدولٍ لأربعةِ مستودعات (38 + 119 + 103 + 8). هذا **ليسَ مقياسَ نجاح**؛ هوَ
مقياسُ سطحِ الحقيقةِ الذي يجبُ أن يكونَ لكلِّ جزءٍ منه مالكٌ مُسمّى. وهوَ عدُّ **تعريفاتٍ في هجرات**،
لا جداولَ قائمةٍ في قواعدَ حيّة، ولا عددُ قواعدِ بيانات.

## ١-أ. ثلاثةُ مقاييسَ في Market لا تُخلَط

| المقياس | تعريفُه بالضبط | أمرُ القياس | الرقم | ما لا يعنيه |
| --- | --- | --- | --- | --- |
| **نطاقاتُ الخدمة** (وحداتٌ وظيفيّةٌ مُعلَنة) | كلُّ مجلَّدٍ تحت `services/`، سواءٌ أكان له مخططٌ أم لا | `ls -d services/*/ \| wc -l` | **27** | ليست 27 خدمةً منشورة، ولا 27 قاعدةً، ولا 27 فريقاً |
| **نطاقاتُ مخططات Drizzle** | مجلَّداتٌ فيها `drizzle/` بملفّاتِ SQL | `ls -d services/*/drizzle \| wc -l` | **16** | **ليست 16 قاعدةَ بيانات**، ولا 16 عمليّةً منشورة |
| **أهدافُ فحصِ الصحة** | أسطرُ `service` في سجلِّ observability للبيئةِ `render-singapore`، يفحصها سيرُ عملِ `service-health` كلَّ 6 ساعات | `grep -c "^service" infra/observability/targets/render-singapore.targets` | **14** | **ليست 14 معاملةً ولا مستخدمينَ ولا تفعيلاً تجارياً**؛ ولا حتّى 14 قاعدة |

**حدُّ «منشور» هنا:** العمليّاتُ الأربعَ عشرةَ تعملُ في مساحةِ Render المسماةِ `tea-db0vtkpsrm7s739dm5c0`،
ووصفُ المستودعِ نفسُه يصفُها بأنّها **بيئةُ اختبارٍ فقط** وبأنّ النشرَ فيها **مُجمَّد**
(`infra/render/deploy-target.json`: `mode: "frozen"`، `environment: "test"`، قرارُ المالكِ 2026-10-19).
فـ«منشور» تعني: عمليّةٌ تعملُ وتُجيبُ `/health`. ولا تعني بيئةَ إنتاج، ولا بياناتِ عملاء.
ويسجّلُ الملفُّ نفسُه أنّ مجموعةَ المتغيّراتِ `wasla-prod-db` كانت تربطُ خدماتِ هذه المساحةِ بمشروعِ
Supabase الموسومِ بالإنتاج (انظر G-25) — وهذا سببٌ إضافيٌّ لأن يبقى كلُّ ما يتعلّقُ بالبياناتِ `UNKNOWN`.

## ٢. Core: ما يدّعي ملكيّتَه وما يملكُه فعلاً

| المجموعة | الجداول | مالكٌ مُعلَن | ملاحظة |
| --- | --- | --- | --- |
| هويّةٌ ووصول | `identity`, `identity_link`, `identity_public_handle`, `session`, `principal`, `membership`, `role_grant`(ضمن 0001), `rate_limit_counter` | Core | سليمٌ ومُختبَر |
| مال | `wallet`, `ledger_transaction`, `ledger_entry`, `payment_authorization` | Core | **بلا تكاملٍ حيّ**؛ Move يملكُ سجلّاً مالياً موازياً |
| تنفيذ | `fulfillment`, `idempotency_key` | Core | سليمُ التصميم، بلا مُنتِج |
| اشتراك | `subscription`, `subscription_period`, `plan`, `plan_grant`, `usage_record` | Core | سليمُ التصميم، بلا مُنتِج |
| إشعار | `notification`, `notification_recipient` | Core (مُعلَن) + Move (واقعاً) + Market `notifications` | **تعارضٌ ثلاثيّ** |
| ثقة | `trust_relationship`, `trust_circle`, `trust_circle_member`, `trust_consent_log`, `trust_endorsement` | Core (مُعلَن) + Move (واقعاً) + `wasla-trust` (ثالثاً) | **تعارضٌ ثلاثيّ** |
| سمعة | `reputation_signal` | Core | سليمُ التصميم |
| مرجعٌ جغرافيّ | `country`, `region`, `city`, `service_area` | Core | سليم |
| تنظيم | `organization` | Core | سليم |
| ناقلُ أحداث | `outbox`, `inbox`, `inbound_event`, `event_subscription`, `event_delivery` | Core | سليمٌ ومُختبَر |
| تدقيق | `audit_entry`, `schema_migrations` | Core | سليم |

### ٢-أ. تناقضُ `docs/data-ownership.md` معَ الواقع

الوثيقةُ تقولُ إنّ Core يملكُ: «Notification، Message، Support case، Network relationship،
Endorsement، Circle، Circle membership، Circle consent log». والقياسُ يقول:

| الادّعاء | الواقعُ في Core | الواقعُ في غيره | الحكم |
| --- | --- | --- | --- |
| `Notification` | جدولان + مسارات | Move: `user_notifications`, `notification_outbox`, `notification_kind_policy` (3 جداول)؛ Market: `services/notifications` | **حقيقتان** |
| `Message` | **لا جدولَ ولا مسار** | Move: `order_messages`, `direct_messages`, `direct_threads`؛ Market: `services/chat` | **ادّعاءٌ بلا ملكيّة** |
| `Support case` | **لا جدول** | Move: `support_tickets`, `support_conversations`, `ticket_messages`؛ Market: `services/support` | **ادّعاءٌ بلا ملكيّة** |
| شبكةُ الثقة | 5 جداول | Move: `network_relationships`, `network_endorsements`, `circles`, `circle_members`, `circle_consent_log`؛ `wasla-trust`: 8 (`trust_person`, `network_relationships`, `circles`, `circle_members`, `circle_consent_log`, `network_endorsements`, `trust_engagement`, `wasla_code_tombstones`) | **ثلاثُ حقائق** |

هذا هوَ **أهمُّ تصحيحٍ في هذه الوثيقة**: `Message` و`Support case` مكتوبانِ كملكيّةِ Core
بينما لا وجودَ لهما في مخطّطِه. ملكيّةٌ في وثيقةٍ بلا جدولٍ هيَ أسوأُ من غيابِ ملكيّة، لأنّها
تُغري ببناءِ نسخةٍ رابعة.

## ٣. Move: 103 جدولاً، ومنها ما يخصُّ عالماً آخر

| المجموعة | أمثلة | مالكٌ مستهدف | الحالة |
| --- | --- | --- | --- |
| حركةٌ تشغيليّة | `drivers`, `riders`, `orders`, `tracking_sessions`, `eta_observations`, `safety_incidents` | Move | سليم |
| هويّةُ الإنسان | `wasla_identities` (بها `core_identity_id` فارغ)، `wasla_code_tombstones`, `identity_marks`, `identity_hash_pepper` | Core مستهدفاً؛ Move وصيّاً اليوم | **نقطةُ التبديلِ (ADR 0022)** |
| شبكةُ ثقة | `network_relationships`, `circles`, `circle_members`, `circle_consent_log`, `network_endorsements` | Trust/Core | **ازدواج** |
| محادثة | `order_messages`, `direct_threads`, `direct_messages`, `direct_calls`, `support_*` | Move (واقعاً) / غيرُ محسوم | **G-04** |
| مال | `payment_transactions`, `ledger_entries`, `webhook_events`, `subscription_wallets`, `subscription_wallet_entries`, `subscription_refunds`, `subscription_invoices`, `commission_ledger`, `commission_payouts` | Core مستهدفاً؛ Move واقعاً | **تعارضٌ مفتوح (انظر ٤)** |
| خصوصيّةٌ وامتثال | `pdpl_*` (4)، `user_consents`, `authority_data_requests`, `breach_incidents` | Move | سليم — **ولا نظيرَ له في Core** |
| إدارةٌ وتشغيل | `admin_*`, `audit_log`, `db_backups`, `platform_settings`, `queue_backpressure_events` | Move | سليم |

### ٣-أ. المالُ: التعارضُ الذي لا يجوزُ تأجيلُه أكثر

`waslah-move` يملكُ اليومَ سجلَّاً مالياً حيّاً: `payment_transactions` (5 ملفّاتِ تطبيق)،
`ledger_entries` (2)، `subscription_wallets` (2)، `subscription_wallet_entries` (3)،
`subscription_refunds` (2)، `subscription_invoices` (3)، `webhook_events` (3) — كلُّها في
`supabase/migrations/20260811150000_payment_core.sql` و`20260813010000_subscription_financial_wallets.sql`.
و`docs/data-ownership.md` في Core يقولُ إنّ المالَ ملكُ Core.

**التوصيفُ الدقيق:** لا يوجدُ تعارضٌ تقنيٌّ اليومَ (لا تكاملَ ماليَّ حيّاً)، لكن يوجدُ **تعارضُ
ملكيّةٍ مؤجَّلٌ** سيصيرُ تقنيّاً لحظةَ أوّلِ ربط. القرارُ المطلوبُ من المالك: إمّا Core مالكُ
الدفترِ ويُسقِطُ Move سجلَّه (ترحيلٌ)، أو Move مالكُ المالِ التشغيليِّ وCore مالكُ التسويةِ
والتقاصّ (فصلٌ بحدودٍ). الخيارُ الثاني أرخصُ وأقلُّ خطراً، والأوّلُ أنظفُ معمارياً — ولا
يُحسَمُ في Stage 0.

## ٤. Market: 119 جدولاً عبر 16 مجلَّدَ مخططاتِ Drizzle

توزيعُ التعريفاتِ على النطاقاتِ الستّةَ عشرَ: `delivery` 16، `geography` 13، `subscriptions` 10،
`marketplace` 10، `drivers` 9، `reputation` 9، `negotiations` 8، `search` 7، `matching` 6،
`identity` 6، `billing` 6، `orders` 5، `dispatch` 5، `customers` 5، `support` 3، `audit` 1.
(بلا مخططات Drizzle: `analytics`، `auth`، `chat`، `compliance`، `fraud`، `notifications`،
`observability`، `partners`، `referrals`، `rides`، `translation` — أحدَ عشرَ نطاقاً.)

**أمرُ التدقيقِ القابلُ لإعادةِ التشغيل** (يُشغَّلُ في جذرِ `wasla-market`؛ يستخرجُ الاسمَ من
عبارةِ `CREATE TABLE`، ويقبلُ `IF NOT EXISTS`، والاقتباسَ، والاسمَ المؤهَّلَ بمخطَّط، ويُوحِّدُ حالةَ
الأحرفِ، ويُزيلُ التعليقاتِ قبلَ العدِّ):

```bash
python3 - <<'PY'
import re, glob, collections
pat = re.compile(r'create\s+table\s+(?:if\s+not\s+exists\s+)?'
                 r'((?:"[^"]+"|[A-Za-z0-9_$.]+)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z0-9_$]+))?)', re.I)
rows = []
for f in sorted(glob.glob("services/*/drizzle/*.sql")):
    s = open(f, encoding="utf-8", errors="replace").read()
    s = re.sub(r'/\*.*?\*/', '', re.sub(r'--[^\n]*', '', s), flags=re.S)
    rows += [(m.group(1).replace('"', '').replace(' ', '').lower(), f) for m in pat.finditer(s)]
names = collections.Counter(n for n, _ in rows)
dup = {k: v for k, v in names.items() if v > 1}
print("files=%d defs=%d unique=%d dups=%s" % (len(set(f for _, f in rows)), len(rows), len(names), dup or "none"))
PY
```

**النتيجةُ الفعليّةُ عندَ `wasla-market@80bb3ba`:** `files=21 defs=119 unique=119 dups=none`.
أي: 124 ملفَّ SQL في 16 مجلَّداً، منها 21 ملفّاً تحملُ تعريفاً واحداً أو أكثر؛ **119 تعريفاً**،
**119 اسماً فريداً**، **صفرُ أسماءٍ مكرّرة** (لا بينَ نطاقَين ولا داخلَ نطاق).

**ما يقيسُه هذا وما لا يقيسُه:** يقيسُ **تعريفاتِ جداولٍ في ملفّاتِ الهجرة**. لا يقيسُ جداولَ قائمةً
في قاعدةٍ حيّة؛ ولا يحسمُ عددَ قواعدِ البيانات؛ ولا يثبتُ أنّ أيَّ جدولٍ طُبِّقَ فعلاً في أيِّ بيئة.
وقد يشملُ جدولاً أُضيفَ ثمّ هُجِرَ بأداةٍ خارجَ `drizzle/` فلا يُعَدُّ هنا. ومن ثمّ فالثقةُ في
«119 تعريفاً» `HIGH`، والثقةُ في «119 جدولاً حيّاً» **`UNKNOWN`**، والثقةُ في «عددِ قواعدِ Market»
**`UNVERIFIED`**.

**الملاحظةُ الحاكمة:** 119 جدولاً في عالمِ التجارةِ وحده، منها 49 جدولاً في سبعِ خدماتٍ لوجستيّةٍ
(`delivery` 16، `drivers` 9، `dispatch` 5، `matching` 6، `negotiations` 8، `orders` 5، `rides` 0) تُكرِّرُ ما يملكُه Move.
التكرارُ هنا **ليسَ تكراراً عَرَضيّاً**: توجد بنيةٌ تحتيةٌ منشورةٌ تستجيبُ لفحصِ `/health`، لكنّ
استجابةَ فحصِ الصحةِ **لا تُثبِتُ وجودَ بياناتِ مستخدمينَ أو معاملاتٍ فعليّة**. وجودُ هذه البياناتِ
غيرُ متحقَّقٍ من الأدلّةِ المتاحة (`UNKNOWN`)، ولا يُفحَصُ ضمنَ Stage 0. أيُّ قرارِ «إغلاقِ» لهذه
الخدماتِ يبدأُ بهذا السؤالِ لا بافتراضِ جوابِه.

## ٥. قاعدةُ البياناتِ الواحدةُ مقابل قاعدةٍ لكلِّ عالم

| الخيار | ما يشتريه | ما يكلِّفُه | متى يُختار |
| --- | --- | --- | --- |
| قاعدةٌ واحدةٌ لكلِّ عالم (مُعلَنةٌ في Core، ومُشارٌ إليها في Move؛ وتوزيعُ Market وTrust `UNVERIFIED`) | استقلالُ فشل، ملكيّةٌ واضحةٌ، لا مفاتيحَ أجنبيّة | تكاملٌ بالأحداثِ فقط، تأخّرٌ نهائيّ | **هوَ الصحيحُ للمنظومة** |
| قاعدةٌ واحدةٌ للجميع | استعلاماتٌ سهلة | اقترانٌ كامل، فشلٌ مشترك، ملكيّةٌ وهميّة | مرفوض — يخالفُ ADR 0002 |
| قاعدةٌ واحدةٌ + نسخٌ منطقيّة (views) | قراءةٌ سهلة | تُخفي الاقترانَ ولا تُزيلُه | مرفوض |

المنظومةُ اختارت الأوّلَ ودفعت ثمنَه سلفاً (لا مفاتيحَ أجنبيّةَ عابرة، لا قراءةَ متقاطعة).
المشكلةُ ليست في الخيارِ بل في ** أنّ المخطّطاتِ لم تُقلَّصْ إلى مالكيها بعد**.

## ٦. من يكتبُ ماذا (مصفوفةُ الكتابة)

| الكيان | كاتبٌ وحيدٌ مسموح | قرّاء | الطريقُ المسموحُ للقراءة |
| --- | --- | --- | --- |
| `identity`, `session` | Core | الجميع | HTTP أو حدث |
| `ledger_entry` | Core | Core فقط | لا شيء (المالُ يُقرأُ بتقريرٍ لا بجدول) |
| `fulfillment` | Core | Market، Move | حدثٌ + استعلامُ حالة |
| `wasla_identities` | Move (مؤقّتاً) | Move | — |
| `orders` (Move) | Move | Core (بالحدثِ فقط) | حدث |
| طلبٌ تجاريٌّ (Market) | Market | Core بالحدثِ فقط | حدث |
| جداولُ الثقة | **غيرُ محسوم** | — | — |

## ٧. ما لا تُثبِتُه هذه الخريطة

- لا تُثبِتُ أنّ التعريفاتِ الـ268 قائمةٌ كجداولَ في قواعدَ حيّةٍ ولا أنّها تحملُ بياناتِ مستخدمين: عدٌّ من الهجراتِ لا من قواعدِ البيانات.
- لا تُثبِتُ عددَ قواعدِ Market ولا استقلالَها: 16 مجلَّدَ مخططاتِ Drizzle و14 هدفَ فحصِ صحّةٍ
  يُجيبُ 200؛ لم يُفحَص `DATABASE_URL` لأيٍّ منها، والعددُ `UNVERIFIED`.
- لا تُثبِتُ أنّ عددَ قواعدِ Trust واحد: لا تكوينَ تشغيلٍ في المستودع (`UNVERIFIED`)، ووجودُ ملفِّ
  هجرةٍ واحدٍ لا يُستدَلُّ به على قاعدةٍ واحدة.
- لا تُثبِتُ أنّ الـ14 هدفاً بيئةُ إنتاج: مساحةُ Render موسومةٌ `test` والنشرُ فيها `frozen`
  (`infra/render/deploy-target.json`)، واستجابةُ `/health` لا تُثبتُ بياناتٍ ولا معاملاتٍ ولا استخداماً تجارياً.
- لا تُثبِتُ أنّ Move يملكُ بياناتِ مستخدمينَ حسّاسةً في جداولِ المال — لم يُقرأ بياناتٌ ولم
  يُتّصل بأيِّ قاعدةٍ حيّة (`UNKNOWN` بالتصميم).
- لا تُغيّرُ أيَّ ملكيّة: كلُّ ما هنا **توصيفٌ** ينتظرُ قراراً في `OPEN_WORK_REGISTER`.

## ٨. الأدلّة

| # | الادّعاء | الدليل | SHA | الثقة |
| --- | --- | --- | --- | --- |
| DM-1 | Core: 38 جدولاً | `db/migrations/*.sql` (عدُّ `create table` فريد) | `73f1467` | HIGH |
| DM-2 | Market: 119 **تعريف** جدولٍ، 119 اسماً فريداً، صفرُ تكرار، في 21 ملفاً داخلَ 16 مجلَّدَ Drizzle | سكربت التدقيقِ في §٤ (`defs=119 unique=119 dups=none`)؛ `ls -d services/*/drizzle \| wc -l` = 16؛ و`ls -d services/*/ \| wc -l` = 27 | `80bb3ba` | HIGH للتعريفات · `UNVERIFIED` لعددِ القواعد |
| DM-2أ | 14 هدفَ فحصِ صحّةٍ في بيئةِ اختبارٍ مُجمَّدةِ النشر | `grep -c "^service" infra/observability/targets/render-singapore.targets` = 14؛ `infra/render/deploy-target.json` (`test`/`frozen`)؛ تشغيلُ `47497019203` ناجح | `80bb3ba` | HIGH |
| DM-3 | Move: 103 جدولاً | `supabase/migrations/*.sql` | `0b0bc807` | HIGH |
| DM-4 | `Message`/`Support case` بلا جدولٍ في Core | عدُّ الجداولِ أعلاه + `src/modules/*` | `73f1467` | HIGH |
| DM-5 | تعارضُ المالِ مكتوبٌ في الوثيقةِ لا في الكود | `docs/data-ownership.md` مقابل `20260811150000_payment_core.sql` | `73f1467` / `0b0bc807` | HIGH |
| DM-6 | Move فيه `pdpl_*` ولا نظيرَ في Core | `supabase/migrations` مقابل `db/migrations` | `0b0bc807` | HIGH |
| DM-7 | Trust: 8 تعريفاتِ جدولٍ (لا 5) وقاعدةٌ `UNVERIFIED` | سكربتُ التدقيقِ نفسُه على `trust/migrations/*.sql` → `defs=8 unique=8`؛ ولا تكوينَ تشغيلٍ ولا عنوانَ اتصالٍ في المستودع | `9b9083e` | HIGH للجداول · `UNVERIFIED` للقاعدة |
