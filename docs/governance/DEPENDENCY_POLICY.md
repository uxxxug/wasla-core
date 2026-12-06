# سياسة مراجعة ودمج طلبات الاعتماديات (Dependabot)

> **المرجع الحاكم للمستودعات الثلاثة** (`wasla-core` · `wasla-move-pro` · `wasla-market`) ومعها
> `wasla-trust` في التنبيهات. تُكمِّل [`DOCUMENTATION_RULE.md`](DOCUMENTATION_RULE.md) ولا تستثني منها:
> **لا يُدمج تحديث اعتمادية بلا الوثيقة التي يمسّها، في الطلب نفسه — وطلبات Dependabot ليست استثناءً.**
> سجل القرارات: [`DEPENDENCY_LOG.md`](DEPENDENCY_LOG.md). التاريخ: 2026-12-06.

## ١. المصادر الثلاثة للطلبات

| المصدر | ما يفعله | الحالة في 2026-12-06 |
| --- | --- | --- |
| تنبيهات Dependabot (alerts) | تكشف ثغرة معروفة (GHSA) في شجرة الاعتماديات | مفعّلة على core · market · move-pro · trust |
| تحديثات الأمان (security updates) | يفتح Dependabot طلباً يرفع الحزمة المصابة إلى أول إصدار مُصلَح | **مفعّلة على الأربعة والتحقق بقراءة عكسية `enabled: true`** (2026-12-06؛ كانت مسجّلةً «مفعّلة» وهي معطّلة فعلاً — انظر `DEPENDENCY_LOG.md` § القياسات) |
| تحديثات الإصدارات (version updates) | طلبات أسبوعية حسب `.github/dependabot.yml` | core · market · move-pro · trust (كل مستودع ملفه) — أُضيف ملف trust في 2026-12-06 |

لقطة التنبيهات المفتوحة يوم التفعيل (تُحدَّث في `DEPENDENCY_LOG.md` لا هنا): core 16 (كلها `development`:
vitest/tinypool/vite/esbuild/source-map-js؛ منها 3 critical و2 high)، market 28 (vite ×3 تطبيقات و`i18next`)،
move-pro 1 (`engine.io` high · runtime)، trust 0.

## ٢. من يراجع ومن يدمج

* **المراجع والدامج: مالك المستودعات `@uxxxug`، أو وكيل يعمل بتكليف صريح منه.** كل الحسابات العاملة هي
  الحساب نفسه، فلا «اعتماد مراجعة» على GitHub (الكاتب لا يعتمد طلبه)؛ لذلك **المراجعة تُسجَّل كتابةً**:
  التزام بشري على فرع الطلب يضيف سطر `DEPENDENCY_LOG.md` (ما تغيّر، ما رُوجع، القرار) + تعليق قرار.
* **لا دمج آلي أبداً:** لا `auto-merge`، ولا `@dependabot merge`/`squash and merge`، ولا سير عمل يعتمد أو
  يدمج. أي اقتراح بذلك يحتاج قرار مالك يُعدّل هذه الوثيقة أولاً.
* الدمج بالشروط العامة نفسها: كل الفحوص المطلوبة في الـRuleset خضراء — ومنها `doc-gate` و`doc-gate-integrity`
  — وCI على `main` ليس أسوأ بعده.

## ٣. مهل الاستجابة حسب الخطورة (SLA)

الخطورة هي خطورة GHSA في التنبيه. «الفرز» = قرار مكتوب في `DEPENDENCY_LOG.md` (إصلاح / تخفيف / قبول مؤقت
بتاريخ مراجعة). «الإغلاق» = الإصلاح مدموج في `main` أو تخفيف موثّق بتاريخ انتهاء.

| الخطورة | الفرز خلال | الإغلاق خلال | ملاحظة |
| --- | --- | --- | --- |
| critical | 24 ساعة | 72 ساعة | يتقدّم على كل عمل آخر في المستودع |
| high | 3 أيام | 7 أيام | |
| medium | 7 أيام | 30 يوماً | |
| low | 30 يوماً | 90 يوماً أو أول دفعة أسبوعية تشمله | |

* **نطاق `development` فقط** (أداة بناء/اختبار لا تُشحن): يجوز تمديد مهلة الإغلاق درجةً واحدة **بتبرير مكتوب**
  في السجل يذكر لماذا لا تصل الثغرة إلى بيئة تشغيل أو خط إنتاج (مثلاً: خادم تطوير Vite لا يُشغَّل في CI ولا في
  الإنتاج). المهلة لا تُلغى.
* **قبول الخطر** (لا إصلاح متاح أو الإصلاح كاسر): يُسجَّل في سجل المخاطر المحلي (Market:
  `docs/07-security/RISK_REGISTER.md`؛ Move Pro: `docs/wasla-pro/18-security.md`؛ Core: هذا السجل) بمالك وتاريخ
  مراجعة لا يتجاوز 30 يوماً. **لا «رفض» تنبيه (dismiss) بلا هذا السطر.**
* تحديثات الإصدارات غير الأمنية بلا مهلة، لكن طلب Dependabot المفتوح أكثر من 30 يوماً يُحسم (دمج أو إغلاق بسبب).

## ٤. التجميع وحدود الطلبات

* **الإصدارات الصغرى والترقيعية**: مجموعة واحدة لكل منظومة (`npm`، `github-actions`، `docker`) في طلب أسبوعي
  (الاثنين 06:00 بتوقيت الرياض) — يقلّل عدد الطلبات ومن ثَمّ عدد مرات إضافة الوثائق يدوياً (§٦).
* **الإصدارات الكبرى (major)**: منفردة دائماً. لكل منها قراءة لملاحظات الكسر وقرار: هجرة ضمن بند خارطة، أو
  إغلاق بسبب مكتوب. لا تُجمَّع مع غيرها ولا تُدمج «لأنها خضراء» وحدها.
* **تحديثات الأمان**: مجموعة منفصلة (`applies-to: security-updates`) لا تنتظر الموعد الأسبوعي.
* حدود `open-pull-requests-limit` صغيرة (2–5) عمداً: الطلب غير المحسوم يسدّ ولا يتراكم.
* **التجاهل (`ignore`)** لا يُضاف إلا بقرار مكتوب في تعليق `dependabot.yml` نفسه + سطر في السجل + بند خارطة
  يرفعه (نموذج Move Pro ADR 0142 لـ`vite@8`). لا تجاهل «لأن الطلب مزعج».
* الطلبات المكررة (التحديث نفسه في مساحتي عمل) تُحسم في طلب واحد ويُغلق الآخر بالإشارة إليه.

## ٥. قائمة المراجعة

لكل طلب اعتماديات قبل الدمج:

1. **ملاحظات الإصدار/سجل التغييرات** بين الإصدارين مقروءة؛ للإصدار الأكبر: كل بند كسر مُقيَّم.
2. **فرق ملف القفل** لا يضيف إلا الحزم المتوقعة؛ أي اعتمادية متعدّية جديدة أو مصدر (registry/URL) غير معتاد يُذكر
   في السجل.
3. **CI كامل أخضر** على رأس الطلب (لا إعادة تشغيل حتى يخضرّ صدفةً؛ الفشل يُفهم).
4. **`github-actions`**: الأذونات `permissions:` لم تتغير؛ الإجراء من ناشر معروف؛ في Market يبقى التثبيت بالبصمة
   (`validate-workflow-supply-chain.sh`). **طلب يمسّ `.github/workflows/doc-gate.yml` أو `doc-gate-integrity.yml`
   يفشل `doc-gate-integrity` عمداً** (البصمات في `tools/doc-gate/WORKFLOW_PINS.json`): يُغلق ويُنفَّذ التحديث
   بطلبين بشريين — اعتماد البصمة الجديدة ثم التعديل (`tools/doc-gate/README.md` §٤). لا تخفيف للمتحقق.
5. **`docker`**: الصورة من المصدر نفسه، والوسم/البصمة الجديدة مطابقة لما في ملاحظات الإصدار.
6. **أثر التشغيل**: هل تُشحن الحزمة (runtime) أم أداة تطوير فقط؟ يُذكر في السجل.

## ٦. كيف يجتاز طلب Dependabot بوابة التوثيق — بلا استثناء عام

Dependabot لا يكتب وثائق، ووصف طلبه بلا كتلة `doc-gate`؛ لذا **يفشل `doc-gate` على كل طلب Dependabot عند فتحه —
وهذا هو السلوك الصحيح**. والتصنيف `dependencies` **غير قابل للاستثناء** في المحرّك (`exemptable` غير مضبوط)؛ أي
`Doc-Exempt:` يُرفض (مثال مختبَر في `tools/doc-gate/policy.json`). المسار الوحيد:

1. **المراجع يعدّل وصف الطلب** ويضيف الكتلة (تعديل الوصف يعيد تشغيل `doc-gate` تلقائياً):

   ```text
   <!-- doc-gate:begin -->
   Change-Type: dependencies
   Docs-Updated: docs/governance/DEPENDENCY_LOG.md, ROADMAP.md
   Rationale: <لماذا هذا التحديث آمن ولماذا هذه الوثيقة هي التي تتأثر — بكلماته هو>
   <!-- doc-gate:end -->
   ```

   أضف `gates` إن مسّ `.github/**`، و`ops-deploy` إن مسّ ملف حاوية أو نشر.
2. **المراجع يدفع التزاماً على فرع Dependabot** يضيف سطراً حقيقياً (≥ 8 كلمات ذات معنى) في وثيقة الاعتماديات
   الخاصة بالمستودع + سجل الحالة المحلي (الجدول أدناه). السطر هو سجل المراجعة نفسه: الحزمة، من→إلى، النطاق،
   GHSA إن وُجد، ما رُوجع، القرار.
3. دفعة الإنسان تُشغّل `doc-gate` بهويته، فيعمل `doc-gate-integrity` (على `workflow_run`) وينشر حكمه (§٨).
4. الدمج حين تخضرّ الفحوص المطلوبة.

| المستودع | وثيقة التصنيف `dependencies` (يفرضها المحرّك) | سجل الحالة والفحوص المحلية الإضافية |
| --- | --- | --- |
| wasla-core | `docs/governance/DEPENDENCY_LOG.md` | `ROADMAP.md` (السجل + `check-roadmap`) |
| wasla-move-pro | `docs/governance/DEPENDENCY_LOG.md` (ضمن `docs/governance/**`) أو `docs/wasla-pro/18-security.md` | `ROADMAP.md` + `docs/SYSTEM_STATE.md` + manifest في `docs/work-packets/` (`check-state-sync`) + سطر `بنود الخارطة: WR-NONE: …` في الوصف |
| wasla-market | `docs/07-security/SUPPLY_CHAIN_HARDENING.md` (§ سجل الاعتماديات) أو `RISK_REGISTER.md` | `ROADMAP.md` + `TASK_LOG.md` + `WORK_CLAIMS.md` + `LAUNCH_EXECUTION_BOARD.md` + إعادة بصمة `BASELINE` عند تغيّر العدّادات |

**تبعات معروفة:** بعد التزام بشري على الفرع يتوقف Dependabot عن إعادة تأسيسه («edited by someone other than
Dependabot»). لتحديثه: `@dependabot recreate` (يمحو التزام الوثائق — يُعاد) أو إعادة التأسيس يدوياً.

**ما لا يُفعل:** لا تصنيف مسار `package.json`/الأقفال كـ«مستثنى»، لا تسمية `doc-gate-override` لطلبات الاعتماديات
إلا بالشروط العامة في `DOC_GATE_OVERRIDES.md` (موافقة المالك مكتوبة وسطر في السجل)، ولا سير عمل يكتب الوثيقة
آلياً نيابة عن المراجع (هذا استثناء عام مقنّع).

## ٧. متى يُغلق طلب Dependabot بلا دمج

يُغلق بتعليق سبب + سطر في السجل إن كان: **مكرراً** (يشار للطلب الحاسم)؛ **إصداراً أكبر** يحتاج هجرة لم تُخطّط
(يُفتح/يُشار لبند خارطة)؛ **يكسر CI** بلا إصلاح آمن ضمن نطاقه؛ **متجاوَزاً** بطلب أحدث أو بمجموعة؛ أو **يمسّ ملفاً
مثبَّت البصمة** (§٥-4). إغلاق طلب إصدار يجعل Dependabot لا يعيد فتح الإصدار نفسه؛ لا يُستخدم `@dependabot ignore`
إلا بشروط التجاهل في §٤.

## ٨. قيود الصلاحيات المقيسة لطلبات Dependabot

* تشغيلات `pull_request`/`push` التي **يُطلقها Dependabot** تحصل على `GITHUB_TOKEN` للقراءة فقط وبلا أسرار
  ([GitHub Docs — Dependabot on GitHub Actions](https://docs.github.com/en/code-security/dependabot/troubleshooting-dependabot/troubleshooting-dependabot-on-github-actions)).
  `doc-gate` للقراءة أصلاً فلا يتأثر.
* `doc-gate-integrity` يحتاج `checks: write` لينشر حكمه. نتيجة القياس على تشغيل أطلقه Dependabot مسجّلة في
  `DEPENDENCY_LOG.md` (قسم القياسات). **في كل الأحوال** المسار §٦ يتضمن دفعة بشرية، والتشغيل الذي تطلقه دفعة الإنسان
  يملك الصلاحية؛ وغياب الحكم يعني غياب فحص مطلوب = الدمج ممنوع (يفشل مغلقاً، لا مفتوحاً).
* Move Pro: `dependabot-lockfile.yml` يعيد توليد `bun.lock` على فروع Dependabot (ADR 0142)؛ دفعته بـ`GITHUB_TOKEN`
  لا تُطلق `pull_request`، فتظهر فحوص الطلب ناقصة حتى الدفعة البشرية التالية.

## ٩. التفعيل والتغيير

* تحديثات الأمان: `gh api -X PUT repos/uxxxug/<repo>/automated-security-fixes` (والتحقق: `GET` يعيد `enabled: true`)
  — [GitHub REST: Dependabot security updates](https://docs.github.com/en/rest/repos/repos#enable-dependabot-security-updates).
* خيارات `dependabot.yml` (`groups`، `applies-to`، `ignore`):
  [Dependabot options reference](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference).
* تغيير هذه السياسة تغيير `gates` في Core بطلب مستقل يحدّث هذه الوثيقة و`DOCUMENTATION_RULE.md` عند الحاجة.
