// Tests for the doc-gate integrity verifier. Identical in every Wasla repository.
// Run: node --test tools/doc-gate/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	sha256,
	stripYamlComments,
	jobNames,
	nameCouldBe,
	forgingPermissions,
	validatePins,
	evaluateStatic,
	evaluateDynamic,
	verdict,
	PINS_PATH,
	actionRefViolations,
	VERIFIER_PATHS,
} from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const GATE = ".github/workflows/doc-gate.yml";
const VERIFIER = ".github/workflows/doc-gate-integrity.yml";
const GOOD =
	"name: doc-gate\non: pull_request\njobs:\n  doc-gate:\n    runs-on: x\n";
const PINS = {
	pinned: { [GATE]: [sha256(GOOD)], [VERIFIER]: [sha256("v")] },
	genuine: { workflow: GATE, checks: ["doc-gate", "doc-gate-selftest"] },
	protectedNames: ["doc-gate", "doc-gate-selftest", "doc-gate-integrity"],
	verdictCheck: "doc-gate-integrity",
};
const untouched = {
	[GATE]: { touched: false, base: GOOD, mergeBase: GOOD, head: GOOD },
	[VERIFIER]: { touched: false, base: "v", mergeBase: "v", head: "v" },
};

// ── parsing ──
test("jobNames: ids, explicit names, quoting, comments, any indentation", () => {
	const y =
		"name: w\njobs:\n    a:\n        name: \"doc-gate\"   # c\n        steps: []\n    'b-c':\n        runs-on: x\n    d: { name: inline, runs-on: x }\non: push\n";
	assert.deepEqual(
		jobNames(y).map((j) => [j.id, j.name]),
		[
			["a", "doc-gate"],
			["b-c", "b-c"],
			["d", "inline"],
		],
	);
});
test("jobNames: nested `name:` of a step is not the job name", () => {
	const y =
		"jobs:\n  build:\n    steps:\n      - name: doc-gate\n        run: true\n";
	assert.deepEqual(
		jobNames(y).map((j) => j.name),
		["build"],
	);
});
test("jobNames: flow-style jobs and block-scalar names are treated as unknown (fail-closed)", () => {
	assert.equal(jobNames("jobs: { x: { runs-on: y } }\n")[0].name, "${{ * }}");
	assert.equal(
		jobNames("jobs:\n  x:\n    name: >-\n      doc-gate\n")[0].name,
		"${{ * }}",
	);
});
test("stripYamlComments keeps # inside quotes", () => {
	assert.equal(stripYamlComments("a: '#x' # y"), "a: '#x'");
});
test("nameCouldBe: literal, case, expressions", () => {
	assert.ok(nameCouldBe("doc-gate", "doc-gate"));
	assert.ok(nameCouldBe("Doc-Gate", "doc-gate"));
	assert.ok(nameCouldBe("${{ matrix.n }}", "doc-gate"));
	assert.ok(nameCouldBe("doc-${{ x }}", "doc-gate"));
	assert.ok(!nameCouldBe("doc-gate-selftest", "doc-gate"));
	assert.ok(!nameCouldBe("${{ inputs.mode }} on production", "doc-gate"));
	assert.ok(!nameCouldBe("verify gate integrity", "doc-gate-integrity"));
});
test("forgingPermissions: block, flow, write-all; ignores comments and read", () => {
	assert.equal(
		forgingPermissions("permissions:\n  statuses: write\n").length,
		1,
	);
	assert.equal(
		forgingPermissions("permissions: { checks: write }\n").length,
		1,
	);
	assert.equal(forgingPermissions("permissions: write-all\n").length, 1);
	assert.equal(
		forgingPermissions(
			"# checks: write\npermissions:\n  checks: read\n  contents: write\n",
		).length,
		0,
	);
});

// ── static verdicts ──
test("untouched pinned workflow + clean workflows → pass", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: { "ci.yml": "jobs:\n  test:\n    runs-on: x\n" },
	});
	assert.deepEqual(r.errors, []);
});
test("PROBE: PR edits doc-gate.yml to always pass → fail (hash not pre-approved)", () => {
	const evil = GOOD + "    steps:\n      - run: exit 0\n";
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: evil, base: GOOD, mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.match(r.errors.join("\n"), /not pre-approved/);
});
test("PR changes doc-gate.yml to a pre-approved hash → pass (two-step change)", () => {
	const next = GOOD + "# v2\n";
	const pins = {
		...PINS,
		pinned: { ...PINS.pinned, [GATE]: [sha256(GOOD), sha256(next)] },
	};
	const r = evaluateStatic({
		pins,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: next, base: GOOD, mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.deepEqual(r.errors, []);
});
test("pre-approved change but base moved since branch point → fail (rebase)", () => {
	const next = GOOD + "# v2\n";
	const pins = {
		...PINS,
		pinned: {
			...PINS.pinned,
			[GATE]: [sha256(GOOD), sha256(next), sha256("other")],
		},
	};
	const r = evaluateStatic({
		pins,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: next, base: "other", mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.match(r.errors.join("\n"), /rebase/);
});
test("PR deletes doc-gate.yml → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: null, base: GOOD, mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.match(r.errors.join("\n"), /deleted/);
});
test("PR adds another job named doc-gate / doc-gate-integrity → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: {
			".github/workflows/ci.yml":
				"jobs:\n  fake:\n    name: doc-gate\n    runs-on: x\n",
			".github/workflows/x.yml":
				"jobs:\n  doc-gate-integrity:\n    runs-on: x\n",
		},
	});
	assert.equal(r.errors.filter((e) => /impersonate/.test(e)).length, 2);
});
test("PR adds a workflow with statuses/checks write → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: {
			".github/workflows/x.yml":
				"permissions:\n  statuses: write\njobs:\n  a:\n    runs-on: x\n",
		},
	});
	assert.match(r.errors.join("\n"), /forged/);
});

// ── dynamic verdicts ──

// ── the verifier's own source (verification 5) ──
const VSRC = "tools/doc-gate/integrity.mjs";
const VPOLICY = "tools/doc-gate/policy.json";
const verifierPins = {
	...PINS,
	verifier: { [VSRC]: [sha256("judge-v1")], [VPOLICY]: [sha256("policy-v1")] },
};
const verifierState = (over = {}) => ({
	...untouched,
	[VSRC]: { touched: false, base: "judge-v1", mergeBase: "judge-v1", head: "judge-v1" },
	[VPOLICY]: { touched: false, base: "policy-v1", mergeBase: "policy-v1", head: "policy-v1" },
	...over,
});

test("PROBE: weakened verifier + updated fingerprint + deleted test → fail (verifier's own source)", () => {
	const r = evaluateStatic({
		pins: verifierPins,
		pinnedState: verifierState({
			[VSRC]: {
				touched: true,
				base: "judge-v1",
				mergeBase: "judge-v1",
				head: "judge-weakened",
			},
		}),
		workflows: { [GATE]: GOOD, [VERIFIER]: "v", ".github/workflows/other.yml": "name: o\n" },
	});
	assert.ok(r.errors.length > 0);
	assert.ok(r.errors.filter((e) => /verifier's own source/.test(e)).length >= 1);
});

test("verifier source change to a pre-approved hash → pass (two-step upgrade)", () => {
	const pins = { ...verifierPins, verifier: { [VSRC]: [sha256("judge-v1"), sha256("judge-v2")], [VPOLICY]: [sha256("policy-v1")] } };
	const r = evaluateStatic({
		pins,
		pinnedState: verifierState({
			[VSRC]: { touched: true, base: "judge-v1", mergeBase: "judge-v1", head: "judge-v2" },
		}),
		workflows: { [GATE]: GOOD, [VERIFIER]: "v" },
	});
	assert.deepEqual(r.errors, []);
});

test("verifier source deleted → fail", () => {
	const r = evaluateStatic({
		pins: verifierPins,
		pinnedState: verifierState({ [VSRC]: { touched: true, deleted: true } }),
		workflows: { [GATE]: GOOD, [VERIFIER]: "v" },
	});
	assert.ok(r.errors.length > 0);
	assert.ok(r.errors.some((e) => /verifier's own source/.test(e)));
});

test("verifier map missing a component → configuration error", () => {
	const pins = { ...PINS, verifier: { [VSRC]: [sha256("judge-v1")] } };
	assert.ok(validatePins(pins).some((e) => /verifier/.test(e)));
});

test("no verifier map at all → configuration error", () => {
	assert.ok(validatePins(PINS).some((e) => /verifier/.test(e)));
});

const ok = (id, name, suite = 1) => ({
	id,
	name,
	status: "completed",
	conclusion: "success",
	app: { slug: "github-actions" },
	check_suite: { id: suite },
});
const genuineSuite = {
	1: { path: GATE, event: "pull_request", head_sha: "h".repeat(40) },
};
test("genuine successful runs → pass", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")],
		suiteRuns: genuineSuite,
		statuses: [],
	});
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, "success");
});
test("latest genuine doc-gate failed → fail even if an older one passed", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [
			ok(1, "doc-gate"),
			{ ...ok(5, "doc-gate"), conclusion: "failure" },
			ok(2, "doc-gate-selftest"),
		],
		suiteRuns: genuineSuite,
		statuses: [],
	});
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, "failure");
});
test("a `doc-gate` check run from another workflow → fail (impersonation)", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [
			ok(1, "doc-gate"),
			ok(2, "doc-gate-selftest"),
			ok(3, "doc-gate", 9),
		],
		suiteRuns: {
			...genuineSuite,
			9: { path: ".github/workflows/ci.yml", event: "pull_request" },
		},
		statuses: [],
	});
	assert.match(d.errors.join("\n"), /impersonation/);
});
test("a commit status named doc-gate (e.g. set by a user token) → fail", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")],
		suiteRuns: genuineSuite,
		statuses: [
			{ context: "doc-gate", state: "success", creator: { login: "someone" } },
		],
	});
	assert.match(d.errors.join("\n"), /commit status/);
});
test("no genuine run (gate workflow deleted or renamed) → fail", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [],
		suiteRuns: {},
		statuses: [],
	});
	assert.equal(d.errors.length, 2);
});
test("genuine run still in progress → pending (no success)", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [
			{ ...ok(7, "doc-gate"), status: "in_progress", conclusion: null },
			ok(2, "doc-gate-selftest"),
		],
		suiteRuns: genuineSuite,
		statuses: [],
	});
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, null);
});

// ── this repository ──
test(`${PINS_PATH}: valid, and the workflows in this tree are pinned`, () => {
	const pins = JSON.parse(readFileSync(join(ROOT, PINS_PATH), "utf8"));
	assert.deepEqual(validatePins(pins), []);
	for (const [p, list] of Object.entries(pins.pinned)) {
		assert.ok(existsSync(join(ROOT, p)), `${p} exists`);
		assert.ok(
			list.includes(sha256(readFileSync(join(ROOT, p), "utf8"))),
			`${p} content is pinned — add its sha256 to ${PINS_PATH} in an earlier PR`,
		);
	}
});
test("no workflow in this repository can impersonate a protected check or forge a result", () => {
	const pins = JSON.parse(readFileSync(join(ROOT, PINS_PATH), "utf8"));
	const dir = join(ROOT, ".github/workflows");
	const workflows = {};
	for (const f of readdirSync(dir))
		if (/\.ya?ml$/.test(f))
			workflows[`.github/workflows/${f}`] = readFileSync(join(dir, f), "utf8");
	// Pinned gate workflows are governed by verification 1 (exact sha256), not by ref format.
	const state = Object.fromEntries(
		Object.keys(pins.pinned).map((p) => [
			p,
			{
				touched: false,
				base: workflows[p],
				mergeBase: workflows[p],
				head: workflows[p],
			},
		]),
	);
	for (const p of VERIFIER_PATHS) {
		const body = readFileSync(join(ROOT, p), "utf8");
		state[p] = { touched: false, base: body, mergeBase: body, head: body };
	}
	assert.deepEqual(
		evaluateStatic({ pins, pinnedState: state, workflows }).errors,
		[],
	);
});

// ── action pinning (verification 4): negative cases that prove the check bites ──
test("actionRefViolations: moving refs, branches, digests, reusable workflows, local actions", () => {
	const D = (c) => "a".repeat(64).replace(/a/g, c);
	assert.equal(
		actionRefViolations("      - uses: actions/checkout@v4\n").length,
		1,
	);
	assert.equal(
		actionRefViolations(
			"      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n",
		).length,
		0,
	);
	assert.equal(
		actionRefViolations("      - uses: actions/setup-node@main\n").length,
		1,
	);
	assert.equal(actionRefViolations("      - uses: ./local/action\n").length, 0);
	assert.equal(
		actionRefViolations("    container:\n      image: node:20\n").length,
		1,
	);
	assert.equal(
		actionRefViolations(`    container:\n      image: node@sha256:${D("b")}\n`)
			.length,
		0,
	);
	assert.equal(
		actionRefViolations(
			"    services:\n      db:\n        image: postgres:17\n",
		).length,
		1,
	);
	assert.equal(
		actionRefViolations(
			`    services:\n      db:\n        image: postgres:17@sha256:${D("c")}\n`,
		).length,
		0,
	);
	assert.equal(
		actionRefViolations("      - uses: docker://alpine:3.19\n").length,
		1,
	);
	assert.equal(
		actionRefViolations(`      - uses: docker://alpine@sha256:${D("d")}\n`)
			.length,
		0,
	);
	assert.equal(
		actionRefViolations(
			"    uses: uxxxug/wasla-core/.github/workflows/x.yml@main\n",
		).length,
		1,
	);
	assert.equal(
		actionRefViolations(
			"    uses: uxxxug/wasla-core/.github/workflows/x.yml@3d3c42e5aac5ba805825da76410c181273ba90b1\n",
		).length,
		0,
	);
	assert.equal(
		actionRefViolations("      - uses: actions/checkout\n").length,
		1,
	);
});
test("actionRefViolations: a workflow cannot hide an unpinned ref from the verdict", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: {
			".github/workflows/ci.yml":
				"jobs:\n  t:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@v4\n",
		},
	});
	assert.ok(
		r.errors.some((e) => e.includes("تحقّق ٤")),
		"unpinned ref must fail the static verdict",
	);
});
