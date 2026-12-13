# بوابة «كلُّ سكربتِ npm يبدأ»

> **الحالة:** مفعَّلة في CI (وظيفة «Verify without a database») · **التاريخ:** 2026-12-13 · **الأداة:** `scripts/check-npm-scripts.mjs`

## ١. لماذا

قِيسَ على `main` في `fbd7d41`: `npm run replay` و`npm run revive` و`npm run bootstrap:credential` تفشلُ كلُّها على تثبيتٍ
نظيفٍ بـ`sh: vite-node: not found`، لأنّ `vite-node` ليس اعتماديّةً في المستودع (كان يأتي ضمنَ vitest 3 ولم يعُدْ يأتي مع
الإصدارات اللاحقة). وكذلك كان `geography:seed` حتى #122. لم يكنْ في CI ما يشغّلُها، فلم يلحظْ أحد: **أمرُ مشغِّلٍ لا يبدأ
يُكتشَفُ وقتَ الحادثةِ لا وقتَ الدمج.**

## ٢. الإصلاح

الأوامرُ الأربعةُ صارت بنمطِ `start` نفسِه: `tsc -p tsconfig.build.json && node dist/<entry>.js`. الأداتانِ موجودتانِ أصلاً،
فلا حزمةَ جديدة (`docs/governance/DEPENDENCY_LOG.md`). والوسائطُ بعدَ `--` تصلُ إلى الأمرِ كما كانت:
`npm run replay -- --event-types … --limit 50`.

و`replay` و`revive` و`geography:seed` صارت تُجيبُ `--help` / `-h` بنصِّ الاستعمالِ ورمزِ خروجٍ ٠ **قبلَ قراءةِ
`DATABASE_URL` أو الرمزِ أو ملفِّ البيانات** — كما كان `bootstrap:credential` يفعلُ أصلاً.

## ٣. ما تفحصُه البوابة

1. **ثابتاً** — لكلِّ سكربتٍ في `package.json`: كلُّ أمرٍ فيه (بعدَ إسقاطِ `VAR=value`، وعبرَ `&&` و`||` و`;` و`|`)
   يجبُ أن يُحَلَّ إلى ملفٍّ تنفيذيٍّ في `node_modules/.bin` أو على `PATH`، أو يكونَ `npm run` لسكربتٍ معروف.
   و`node <ملف>` يجبُ أن يسمّيَ ملفاً موجوداً، أو `dist/*.js` له `src/*.ts` **ويبنيه السكربتُ نفسُه**. الاستثناءُ الوحيد
   `start` و`start:relay`: تشغّلانِ ما بناه `npm run build` مسبقاً عمداً (الصورةُ تُبنى مرّةً في `Dockerfile` وتبدأُ مراراً)،
   وذلك مشروطٌ بوجودِ سكربتِ `build` يبني بـ`tsconfig.build.json`.
2. **حيّاً** — كلُّ أمرِ مشغِّلٍ في `HELP_SCRIPTS` (`replay`، `revive`، `bootstrap:credential`، `geography:seed`) يُشغَّلُ
   `npm run <s> -- --help` **بلا `DATABASE_URL` ولا رمز**، ويجبُ أن يخرجَ ٠ ويطبعَ `Usage:`. هذا هو التشغيلُ الذي كان
   سيفشلُ بـ`vite-node: not found`. أمرُ مشغِّلٍ جديدٌ يُضافُ إلى `HELP_SCRIPTS`؛ والفحصُ الذاتيُّ يفشلُ إن غابَ أحدُها من
   `package.json`.

الخوادمُ والهجراتُ والحزمةُ الاختباريّةُ لا تُشغَّلُ حيّاً هنا (تحتاجُ قاعدةً أو تأخذُ دقائق، ولها وظائفُها)، لكنّ الفحصَ
الثابتَ يحلُّ كلَّ أمرٍ تستدعيه.

## ٤. البوابةُ ترفضُ ما يجب (`--self-test`)

خطوةُ CI منفصلةٌ تُشغِّلُ `node scripts/check-npm-scripts.mjs --self-test` على حالاتٍ مصطنعة: ملفٌّ تنفيذيٌّ مفقود (عيبُ
`vite-node` نفسُه)، ومفقودٌ خلفَ `VAR=value`، ومفقودٌ بعدَ `&&`، و`node` على ملفٍّ غيرِ موجود، و`dist` بلا خطوةِ بناء،
و`start` بلا سكربتِ `build`، و`npm run` لهدفٍ مجهول — كلُّها يجبُ أن تُرفَض؛ والأشكالُ السليمةُ يجبُ أن تمرّ.
وقِيسَ على `package.json` في `fbd7d41`: الفحصُ الثابتُ يُبلِّغُ بالثلاثةِ (`"vite-node" is not in node_modules/.bin or on PATH`).

## ٥. التشغيلُ المحلّيّ

```bash
npm run check:npm-scripts                         # الثابتُ والحيّ (يبني dist/ مرّةً لكلِّ أمر)
node scripts/check-npm-scripts.mjs --static       # الثابتُ فقط
node scripts/check-npm-scripts.mjs --self-test
```
