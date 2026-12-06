# سجل إعدادات الحماية (Rulesets) لبوابة التوثيق

> **المرجع:** [`DOCUMENTATION_RULE.md`](DOCUMENTATION_RULE.md) §٧ · [ADR 0023](../adr/0023-documentation-in-the-same-change.md) (التعديل 2)
> **القاعدة:** كل تغيير في Ruleset يخص البوابة يُسجَّل هنا بصيغة JSON قبل/بعد (كما يعيدها `gh api repos/uxxxug/<repo>/rulesets/<id>`، مقتصرة على الحقول الحاكمة)، مع دليل التحقق. لا تُضاف جهات تجاوز ولا تُزال حماية قائمة.

## 2026-12-06 — إضافة `doc-gate-integrity` وتثبيت مصدر الفحوص

**السبب:** طلب على `pull_request` يشغّل نسخته من `doc-gate.yml`؛ والمتحقق المستقل `doc-gate-integrity` (يجري من الفرع الافتراضي بـ`workflow_run`) يُصدّق حكم البوابة. ويُثبَّت مصدر كل فحص مطلوب على تطبيق GitHub Actions (`integration_id` 15368) لأن الفحص المطلوب بلا مصدر تستوفيه حالة (commit status) يضعها أي صاحب كتابة بتوكن شخصي.

**التسلسل:** (1) دمج طلب إدخال المتحقق في كل مستودع → (2) تعديل الـRuleset → (3) طلب تجريبي يعدّل `doc-gate.yml` ليمرّ دائماً يجب أن ينتهي `BLOCKED` ثم يُغلق دون دمج → (4) تسجيل الدليل هنا.

**التغيير المخطط (الحقول المضافة فقط):** في `required_status_checks.required_status_checks` يُضاف `{"context":"doc-gate-integrity","integration_id":15368}`، ويُضاف `"integration_id":15368` إلى كل فحص قائم بلا مصدر. لا تغيير في `bypass_actors` (يبقى `[]`) ولا في قاعدة `pull_request` ولا في الشروط.

### wasla-core · 28844743 — قبل

```json
{"id": 28844743, "name": "Documentation gate (ADR 0023)", "target": "branch", "enforcement": "active", "conditions": {"ref_name": {"exclude": [], "include": ["~DEFAULT_BRANCH"]}}, "bypass_actors": [], "rules": [{"type": "pull_request", "parameters": {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false, "required_reviewers": [], "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false, "require_extra_approval_for_unattributed_changes": true, "allowed_merge_methods": ["merge", "squash", "rebase"]}}, {"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": false, "do_not_enforce_on_create": false, "required_status_checks": [{"context": "doc-gate"}, {"context": "doc-gate-selftest"}, {"context": "Verify without a database"}, {"context": "Verify against PostgreSQL"}]}}]}
```

### wasla-move-pro · 28844745 — قبل

```json
{"id": 28844745, "name": "Documentation gate (ADR 0023)", "target": "branch", "enforcement": "active", "conditions": {"ref_name": {"exclude": [], "include": ["~DEFAULT_BRANCH"]}}, "bypass_actors": [], "rules": [{"type": "pull_request", "parameters": {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false, "required_reviewers": [], "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false, "require_extra_approval_for_unattributed_changes": true, "allowed_merge_methods": ["merge", "squash", "rebase"]}}, {"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": false, "do_not_enforce_on_create": false, "required_status_checks": [{"context": "doc-gate"}, {"context": "doc-gate-selftest"}, {"context": "verify"}, {"context": "execution-roadmap"}]}}]}
```

### wasla-market · 28847702 — قبل

```json
{"id": 28847702, "name": "Documentation gate (ADR 0023)", "target": "branch", "enforcement": "active", "conditions": {"ref_name": {"exclude": [], "include": ["~DEFAULT_BRANCH"]}}, "bypass_actors": [], "rules": [{"type": "deletion"}, {"type": "non_fast_forward"}, {"type": "pull_request", "parameters": {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false, "required_reviewers": [], "require_code_owner_review": false, "require_last_push_approval": false, "required_review_thread_resolution": false, "require_extra_approval_for_unattributed_changes": true, "allowed_merge_methods": ["merge", "squash", "rebase"]}}, {"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": false, "do_not_enforce_on_create": false, "required_status_checks": [{"context": "doc-gate", "integration_id": 15368}, {"context": "doc-gate-selftest", "integration_id": 15368}, {"context": "roadmap", "integration_id": 15368}]}}]}
```

### wasla-core · 23206946 (Main Security Rules — لا تغيير) — قبل

```json
{"id": 23206946, "name": "Main Security Rules", "target": "branch", "enforcement": "active", "conditions": {"ref_name": {"exclude": [], "include": ["~DEFAULT_BRANCH"]}}, "bypass_actors": [], "rules": [{"type": "deletion"}, {"type": "non_fast_forward"}]}
```

### بعد ودليل التحقق

يُسجَّل بعد التفعيل (الخطوتان 2–4). حتى يُسجَّل: الحالة **غير مُفعَّلة**.
