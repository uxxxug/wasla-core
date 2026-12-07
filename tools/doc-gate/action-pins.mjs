#!/usr/bin/env node
/**
 * action-pins — واجهةٌ محليّةٌ رقيقةٌ حولَ الفحصِ الذي ينفّذُه `doc-gate-integrity` فعليّاً.
 *
 * المصدرُ الواحدُ للحقيقة هو `actionRefViolations()` في `tools/doc-gate/integrity.mjs`؛ لا نسخةَ
 * ثانيةً للقاعدةِ هنا، فلا تنحرفُ الأداةُ المحلّيّةُ عن الفحصِ الملزم.
 *
 * لماذا لا يكفي هذا الملفُّ وحده؟ لأنّه يُستدعى من الـPR فيستطيعُ الـPR تعديلَه. الفحصُ الملزمُ
 * يجري داخل `doc-gate-integrity` (workflow_run من فرعِ الأساس، يقرأُ الـPR كبياناتٍ فقط)، وهذا
 * الملفُّ أداةُ تشغيلٍ مبكّرةٍ للمطوّرِ لا حارسُ دمج.
 *
 * Usage
 *   node tools/doc-gate/action-pins.mjs --head <sha>     # فحصُ إصدارٍ (HEAD افتراضاً)
 *   node tools/doc-gate/action-pins.mjs --self-test      # الاختباراتُ السالبة (من المصدرِ المشترك)
 *
 * Exit: 0 نظيف · 1 مخالفة · 2 خطأ استخدام.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { actionRefViolations } from "./integrity.mjs";

const WORKFLOWS_DIR = ".github/workflows";
const PINS_PATH = "tools/doc-gate/WORKFLOW_PINS.json";

function git(args) {
	return execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
}

function readWorkflowsAt(rev) {
	const list = git(["ls-tree", "-r", "--name-only", rev, "--", WORKFLOWS_DIR])
		.split("\n")
		.filter((p) => /\.(ya?ml)$/.test(p));
	return list.map((path) => ({ path, text: git(["show", `${rev}:${path}`]) }));
}

const CASES = [
	["مرجعٌ متحرّك (وسم)", "      - uses: actions/checkout@v4\n", 1],
	["مرجعٌ على فرع", "      - uses: actions/setup-node@main\n", 1],
	["مرجعٌ بلا @", "      - uses: actions/checkout\n", 1],
	[
		"تثبيتٌ صحيح مع تعليق الوسم",
		"      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n",
		0,
	],
	["إجراءٌ محلّيّ", "      - uses: ./local/action\n", 0],
	["صورةُ حاويةٍ بلا digest", "    container:\n      image: node:20\n", 1],
	[
		"صورةُ حاويةٍ بـdigest",
		`    container:\n      image: node@sha256:${"a".repeat(64)}\n`,
		0,
	],
	[
		"خدمةٌ بصورةٍ بلا digest",
		"    services:\n      db:\n        image: postgres:17\n",
		1,
	],
	[
		"خدمةٌ بصورةٍ بـdigest",
		`    services:\n      db:\n        image: postgres:17@sha256:${"b".repeat(64)}\n`,
		0,
	],
	["docker:// بلا digest", "      - uses: docker://alpine:3.19\n", 1],
	[
		"docker:// بـdigest",
		`      - uses: docker://alpine@sha256:${"c".repeat(64)}\n`,
		0,
	],
	[
		"reusable workflow على فرع",
		"    uses: uxxxug/wasla-core/.github/workflows/x.yml@main\n",
		1,
	],
	[
		"reusable workflow على SHA",
		"    uses: uxxxug/wasla-core/.github/workflows/x.yml@3d3c42e5aac5ba805825da76410c181273ba90b1\n",
		0,
	],
];

function selfTest() {
	let bad = 0;
	for (const [name, text, expected] of CASES) {
		const got = actionRefViolations(text, "fixture.yml").length ? 1 : 0;
		const ok = got === expected;
		if (!ok) bad++;
		console.log(`${ok ? "✓" : "✗"} ${name} — متوقَّع ${expected} · ناتج ${got}`);
	}
	console.log(
		bad
			? `\n✗ ${bad} حالةٍ فشلت.`
			: `\n✓ الاختبارُ السالبُ نجح في ${CASES.length} حالة.`,
	);
	return bad ? 1 : 0;
}

function main(argv) {
	let head = "HEAD";
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--head") head = argv[++i];
		else if (argv[i] === "--self-test") return selfTest();
		else {
			console.error(`unknown argument: ${argv[i]}`);
			return 2;
		}
	}
	const pins = existsSync(PINS_PATH)
		? JSON.parse(readFileSync(PINS_PATH, "utf8"))
		: { pinned: {} };
	const files = readWorkflowsAt(head);
	if (!files.length) {
		console.error(`✗ لا سيرَ عملٍ في ${head} — لا نجاحَ على غيابِ الملفّات.`);
		return 1;
	}
	let scanned = 0;
	const bad = [];
	for (const f of files) {
		if (pins.pinned?.[f.path]) {
			console.log(
				`  · ${f.path} — محكومٌ ببصمةِ sha256 (تحقّق ١)، لا بفحصِ المرجع`,
			);
			continue;
		}
		scanned += f.text
			.split(/\r?\n/)
			.filter((l) => /\buses:|\bimage:/.test(l)).length;
		for (const v of actionRefViolations(f.text, f.path)) bad.push(v);
	}
	console.log(`الأسطرُ المفحوصة: ${scanned} في ${files.length} ملفاً (${head}).`);
	if (bad.length) {
		for (const v of bad) console.log(`  ✗ ${v}`);
		console.error(`\n✗ ${bad.length} مخالفة — التثبيتُ إلزاميّ.`);
		return 1;
	}
	console.log("✓ كلُّ المراجعِ البعيدةِ مثبَّتة.");
	return 0;
}

process.exit(main(process.argv.slice(2)));
