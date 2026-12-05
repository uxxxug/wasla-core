# خريطةُ ملكيّةِ البيانات (Data Ownership Map)

> **الحالة:** مسوّدةٌ للمراجعة · **آخرُ تحقّق:** 2026-12-05 · **القاعدة:** حقيقةٌ واحدةٌ لكلِّ شيء، ومالكٌ واحدٌ لكلِّ حقيقة

## ١. القياسُ قبلَ الحكم

| المستودع | عددُ الجداولِ المُنشأةِ في الهجرات | عددُ قواعدِ البيانات | كيفَ قيس |
| --- | --- | --- | --- |
| `wasla-core` | **38** جدولاً | قاعدةٌ واحدة (`DATABASE_URL` واحد) | `grep -i "create table" db/migrations/*.sql` |
| `wasla-market` | **119** جدولاً | **غيرُ متحقَّق**: 16 نطاقَ خدمةٍ ذا مخططاتِ Drizzle، منها 14 منشورٌ يستجيبُ لفحصِ الصحة؛ ولا يُثبِتُ ذلك قاعدةً مستقلّةً لكلِّ خدمة | `services/*/drizzle/*.sql` (عدُّ أسماءِ الجداولِ الفريدة) + `render-singapore.targets` |
| `waslah-move` | **103** جدولاً | قاعدةُ Supabase واحدة | `supabase/migrations/*.sql` |
| `wasla-trust` | **5** جداول | قاعدةٌ واحدة | `0001_trust_schema.sql` |

**تحذيرٌ على عمودِ «عددِ قواعدِ البيانات»:** Core وMove وTrust لكلٍّ قاعدةٌ واحدةٌ مُعلَنةٌ في
تكوينِ تشغيلِه (`DATABASE_URL` واحد / مشروعُ Supabase واحد / هجرةٌ واحدة). أمّا Market فلا يُثبِتُ
الفحصُ عددَ قواعدِه: وجودُ مجلَّدِ `drizzle/` لكلِّ خدمةٍ يعني **مخططاً مُعرَّفاً**، لا قاعدةً
منشورةً مستقلّة. العددُ الفعليُّ `UNVERIFIED`، ولا يُفحَصُ ضمنَ Stage 0 (يتطلّبُ أسرارَ اتصالٍ
وقواعدَ إنتاج).

المجموعُ 265 جدولاً لثلاثةِ عوالم. هذا **ليسَ مقياسَ نجاح**؛ هوَ مقياسُ سطحِ الحقيقةِ الذي
يجبُ أن يكونَ لكلِّ جزءٍ منه مالكٌ مُسمّى.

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
| شبكةُ الثقة | 5 جداول | Move: `network_relationships`, `network_endorsements`, `circles`, `circle_members`, `circle_consent_log`؛ `wasla-trust`: 5 | **ثلاثُ حقائق** |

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

## ٤. Market: 119 جدولاً عبر 16 نطاقَ خدمةٍ ذي مخططاتِ Drizzle

أكبرُ النطاقاتِ جداولاً: `delivery` 16، `geography` 13، `subscriptions` 10، `marketplace` 10،
`reputation` 9، `drivers` 9، `negotiations` 8، `search` 7، `matching` 6، `identity` 6،
`billing` 6، `orders` 5.

**طريقةُ احتسابِ 119:** عُدَّت أسماءُ الجداولِ الفريدةُ في جملِ `create table` داخل
`services/*/drizzle/*.sql` لكلِّ النطاقاتِ الستّةَ عشرَ: 119 جملةً و119 اسماً فريداً (لا تكرارَ
بينَ النطاقات، ولا جملةَ `drop table` في ملفّاتِ الصعود). هذا عدُّ **تعريفاتِ جداولٍ في الهجرات**،
لا جداولٍ قائمةٍ في قاعدةٍ حيّة، ولا يحسمُ عددَ قواعدِ البيانات. وقد يشملُ جدولاً أُضيفَ ثمّ
هُجِرَ بأداةٍ أخرى خارجَ `drizzle/`، فلا يُعَدُّ هنا؛ ووجودُ جدولٍ في الهجرةِ لا يثبتُ وجودَه
في بيئةٍ مُشغَّلة.

**الملاحظةُ الحاكمة:** 119 جدولاً في عالمِ التجارةِ وحده، منها 49 جدولاً في سبعِ خدماتٍ لوجستيّةٍ
(`delivery` 16، `drivers` 9، `dispatch` 5، `matching` 6، `negotiations` 8، `orders` 5، `rides` 0) تُكرِّرُ ما يملكُه Move.
التكرارُ هنا **ليسَ تكراراً عَرَضيّاً**: توجد بنيةٌ تحتيةٌ منشورةٌ تستجيبُ لفحصِ `/health`، لكنّ
استجابةَ فحصِ الصحةِ **لا تُثبِتُ وجودَ بياناتِ مستخدمينَ أو معاملاتٍ فعليّة**. وجودُ هذه البياناتِ
غيرُ متحقَّقٍ من الأدلّةِ المتاحة (`UNKNOWN`)، ولا يُفحَصُ ضمنَ Stage 0. أيُّ قرارِ «إغلاقِ» لهذه
الخدماتِ يبدأُ بهذا السؤالِ لا بافتراضِ جوابِه.

## ٥. قاعدةُ البياناتِ الواحدةُ مقابل قاعدةٍ لكلِّ عالم

| الخيار | ما يشتريه | ما يكلِّفُه | متى يُختار |
| --- | --- | --- | --- |
| قاعدةٌ واحدةٌ لكلِّ عالم (الحاليّ في Core/Move/Trust؛ وتوزيعُ Market الداخليُّ `UNVERIFIED`) | استقلالُ فشل، ملكيّةٌ واضحةٌ، لا مفاتيحَ أجنبيّة | تكاملٌ بالأحداثِ فقط، تأخّرٌ نهائيّ | **هوَ الصحيحُ للمنظومة** |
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

- لا تُثبِتُ أنّ الجداولَ الـ265 قائمةٌ في قواعدَ حيّةٍ ولا أنّها تحملُ بياناتِ مستخدمين: عدٌّ من الهجراتِ لا من قواعدِ البيانات.
- لا تُثبِتُ عددَ قواعدِ Market ولا استقلالَها: 16 نطاقاً ذا مخططاتِ Drizzle و14 خدمةً منشورةً (يسمّيها سيرُ العملِ «DB-backed»)
  تُجيبُ فحصَ الصحة؛ لم يُفحَص `DATABASE_URL` لأيٍّ منها، والعددُ `UNVERIFIED`.
- لا تُثبِتُ أنّ Move يملكُ بياناتِ مستخدمينَ حسّاسةً في جداولِ المال — لم يُقرأ بياناتٌ ولم
  يُتّصل بأيِّ قاعدةٍ حيّة (`UNKNOWN` بالتصميم).
- لا تُغيّرُ أيَّ ملكيّة: كلُّ ما هنا **توصيفٌ** ينتظرُ قراراً في `OPEN_WORK_REGISTER`.

## ٨. الأدلّة

| # | الادّعاء | الدليل | SHA | الثقة |
| --- | --- | --- | --- | --- |
| DM-1 | Core: 38 جدولاً | `db/migrations/*.sql` (عدُّ `create table` فريد) | `73f1467` | HIGH |
| DM-2 | Market: 119 جدولاً في 16 نطاقَ خدمةٍ (14 منها منشور) | `grep -rhoiE "create table" services/*/drizzle/*.sql \| sort -u \| wc -l` = 119؛ `ls -d services/*/drizzle \| wc -l` = 16 | `80bb3ba` | HIGH |
| DM-3 | Move: 103 جدولاً | `supabase/migrations/*.sql` | `0b0bc807` | HIGH |
| DM-4 | `Message`/`Support case` بلا جدولٍ في Core | عدُّ الجداولِ أعلاه + `src/modules/*` | `73f1467` | HIGH |
| DM-5 | تعارضُ المالِ مكتوبٌ في الوثيقةِ لا في الكود | `docs/data-ownership.md` مقابل `20260811150000_payment_core.sql` | `73f1467` / `0b0bc807` | HIGH |
| DM-6 | Move فيه `pdpl_*` ولا نظيرَ في Core | `supabase/migrations` مقابل `db/migrations` | `0b0bc807` | HIGH |
