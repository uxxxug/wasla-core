# سياسة المراجعة المستقلة — `xuuux-voox` وحده (2026-12-15)

**مصدر القرار:** توجيه المالك «WASLA Master Engineering and Review Directive» بتاريخ 2026-12-15، القسمان §3 و§11.

## القاعدة

- `@xuuux-voox` هو المراجع المستقل الوحيد الذي تُحتسب موافقته لدمج أي طلب إلى `main`.
- موافقة `@skyosv10-art` أو `@reeveero-tech` لا تحل محل موافقته.
- وكيل التنفيذ (`@uxxxug`) لا يوافق على دفعاته.

## الآلية التقنية

1. ملف `CODEOWNERS` فيه قاعدة واحدة: `* @xuuux-voox`، فيكون مالكًا لكل مسار. وفي GitHub آخر قاعدة مطابقة هي التي تحسم، والقاعدة الواحدة لا تترك مسارًا بلا مالك.
2. ruleset الفرع `main` يفرض ما يلي:
   - `require_code_owner_review: true`. موافقة مالك الكود شرط، فلا تكفي موافقة أي حساب آخر مهما كانت صلاحيته.
   - `require_last_push_approval: true`. الموافقة يجب أن تأتي بعد آخر دفع، ومن غير الدافع.
   - `required_review_thread_resolution: true`.
   - `required_approving_review_count: 1`.
   - الفحوص المطلوبة.
   - `deletion` و`non_fast_forward`.
   - `bypass_actors` فارغة.

## حدود هذه الآلية (معلنة لا مخفية)

- **لا تُفرض قبل الدمج:** القاعدة تُقرأ من فرع الأساس، فلا تسري إلا بعد دمج هذا الطلب.
- **صلاحية الإدارة:** الحسابات `skyosv10-art` و`reeveero-tech` و`uxxxug` لها صلاحية `admin` على المستودع (مقيس في 2026-12-15 عبر `GET /repos/{owner}/{repo}/collaborators/{user}/permission`). صاحب `admin` يستطيع تعديل الـruleset نفسه أو حذفه، وهذا خارج ما يفرضه `CODEOWNERS`. تخفيض الصلاحيات قرار للمالك.
- **تغيير هذا الملف:** أي تعديل على `CODEOWNERS` يمر بالمراجعة نفسها، أي بموافقة `@xuuux-voox`.

## التحقق بعد الدمج

- `GET /repos/{owner}/{repo}/codeowners/errors` يعيد قائمة فارغة.
- طلب تجريبي بموافقة حساب آخر وحده يبقى `REVIEW_REQUIRED`.
- طلب بموافقة `@xuuux-voox` على الرأس الحالي يصير `APPROVED`.
