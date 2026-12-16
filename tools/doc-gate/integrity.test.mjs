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
	headResolution,
	publishPlan,
	mergeGroupRef,
	expectedGateEvent,
	main,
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

// ── 1.2.1: head commit no longer reachable (PR rebased after its doc-gate run) ──

test("headResolution: present head → evaluate", () => {
	assert.deepEqual(
		headResolution({ headSha: "a", present: true, prNumber: 7, prHead: "b" }),
		{ evaluate: true },
	);
});

test("headResolution: unreachable head of a moved PR → failure verdict, names the new head", () => {
	const r = headResolution({ headSha: "a".repeat(40), present: false, prNumber: 7, prHead: "b".repeat(40) });
	assert.equal(r.evaluate, false);
	assert.equal(r.conclusion, "failure");
	assert.match(r.title, /superseded/);
	assert.ok(r.lines.some((l) => l.includes("b".repeat(40))));
});

test("headResolution: unreachable head with no PR ref → failure, never success", () => {
	const r = headResolution({ headSha: "a".repeat(40), present: false, prNumber: undefined, prHead: null });
	assert.equal(r.conclusion, "failure");
	assert.match(r.title, /unavailable/);
});

test("PROBE: main() on a rebased PR's old head publishes a failure verdict instead of crashing", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-superseded-"));
	const work = join(root, "work");
	mkdirSync(join(work, "tools/doc-gate"), { recursive: true });
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	copyFileSync(join(HERE, "WORKFLOW_PINS.json"), join(work, "tools/doc-gate/WORKFLOW_PINS.json"));
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	g(work, "checkout", "-qb", "pr");
	writeFileSync(join(work, "a.txt"), "old\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "old head");
	const oldHead = g(work, "rev-parse", "HEAD");
	g(work, "reset", "-q", "--hard", "main");
	writeFileSync(join(work, "a.txt"), "new\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "rebased head");
	const newHead = g(work, "rev-parse", "HEAD");
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	g(origin, "update-ref", "refs/pull/7/head", newHead);
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const logs = [];
	const orig = console.log;
	console.log = (m) => logs.push(String(m));
	let code;
	try {
		code = await main(["--dry-run", "--repo-dir", clone, "--repo", "o/r", "--pr", "7", "--head", oldHead, "--base", "main"]);
	} finally {
		console.log = orig;
	}
	assert.equal(code, 1, "failure verdict (dry-run exit 1), not a crash");
	const out = logs.join("\n");
	assert.match(out, /PR head superseded/);
	assert.ok(out.includes(newHead));
});

// ── 1.2.2: a pending verdict is never published; stale in-progress verdicts are completed ──

test("publishPlan: pending verdict publishes nothing (a missing required check blocks the same way)", () => {
	assert.deepEqual(
		publishPlan({ conclusion: null, existing: [{ id: 1, status: "in_progress", app: { slug: "github-actions" } }] }),
		{ create: false, complete: [] },
	);
});

test("publishPlan: completed verdict completes every stale GitHub Actions run of the same name", () => {
	const existing = [
		{ id: 1, status: "in_progress", app: { slug: "github-actions" } },
		{ id: 2, status: "completed", conclusion: "success", app: { slug: "github-actions" } },
		{ id: 3, status: "queued", app: { slug: "github-actions" } },
		{ id: 4, status: "in_progress", app: { slug: "some-other-app" } },
	];
	for (const conclusion of ["success", "failure"])
		assert.deepEqual(publishPlan({ conclusion, existing }), { create: true, complete: [1, 3] });
});

test("publishPlan: another app's run is never touched (it cannot be, and it is not ours to settle)", () => {
	assert.deepEqual(
		publishPlan({ conclusion: "success", existing: [{ id: 9, status: "in_progress", app: { slug: "evil" } }] }),
		{ create: true, complete: [] },
	);
});

test("PROBE: main() publishes a completed verdict and completes the stale in-progress run left on the head", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-stale-"));
	const work = join(root, "work");
	mkdirSync(join(work, "tools/doc-gate"), { recursive: true });
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	copyFileSync(join(HERE, "WORKFLOW_PINS.json"), join(work, "tools/doc-gate/WORKFLOW_PINS.json"));
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	g(work, "checkout", "-qb", "pr");
	writeFileSync(join(work, "a.txt"), "old\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "old head");
	const oldHead = g(work, "rev-parse", "HEAD");
	g(work, "reset", "-q", "--hard", "main");
	writeFileSync(join(work, "a.txt"), "new\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "rebased head");
	const newHead = g(work, "rev-parse", "HEAD");
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	g(origin, "update-ref", "refs/pull/7/head", newHead);
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
		const json = String(url).includes("/check-runs?check_name=")
			? { check_runs: [
					{ id: 41, name: "doc-gate-integrity", status: "in_progress", app: { slug: "github-actions" } },
					{ id: 42, name: "doc-gate-integrity", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
				] }
			: {};
		return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
	};
	const orig = console.log;
	console.log = () => {};
	let code;
	try {
		code = await main(["--repo-dir", clone, "--repo", "o/r", "--pr", "7", "--head", oldHead, "--base", "main"]);
	} finally {
		console.log = orig;
		globalThis.fetch = origFetch;
	}
	assert.equal(code, 0);
	const posts = calls.filter((c) => c.method === "POST");
	assert.equal(posts.length, 1, "exactly one verdict is created");
	assert.equal(posts[0].body.status, "completed");
	assert.equal(posts[0].body.conclusion, "failure", "an unreadable head is still fail-closed");
	const patches = calls.filter((c) => c.method === "PATCH");
	assert.deepEqual(patches.map((c) => c.url.replace(/^.*check-runs\//, "")), ["41"], "only the stale run is completed");
	assert.equal(patches[0].body.status, "completed");
	assert.equal(patches[0].body.conclusion, "failure");
	assert.ok(!("head_sha" in patches[0].body) && !("name" in patches[0].body));
	assert.ok(!calls.some((c) => c.body?.status === "in_progress"), "no in_progress check run is ever written");
});

test("SOURCE: the verifier never writes an in_progress check run", () => {
	const src = readFileSync(join(HERE, "integrity.mjs"), "utf8");
	assert.ok(!/status\s*=\s*"in_progress"|status:\s*"in_progress"/.test(src));
});

// ── 1.3.0: Merge Queue (merge_group) ──
const MG_BASE = "b".repeat(40);
const MG_REF = `gh-readonly-queue/main/pr-7-${MG_BASE}`;
test("mergeGroupRef: a merge-queue ref names its base and PR; anything else is null", () => {
	assert.deepEqual(mergeGroupRef(MG_REF), { baseRef: "main", prNumber: 7, baseSha: MG_BASE });
	assert.deepEqual(mergeGroupRef(`refs/heads/${MG_REF}`), { baseRef: "main", prNumber: 7, baseSha: MG_BASE });
	assert.deepEqual(mergeGroupRef(`gh-readonly-queue/release/x/pr-12-${MG_BASE}`).baseRef, "release/x");
	for (const bad of ["main", "feat/x", `gh-readonly-queue/main/pr-0-${MG_BASE}`, `gh-readonly-queue/main/pr-7-${"b".repeat(39)}`, `gh-readonly-queue/main/pr-7`, `x/gh-readonly-queue/main/pr-7-${MG_BASE}`, "", null, undefined])
		assert.equal(mergeGroupRef(bad), null, String(bad));
});
test("expectedGateEvent: pull_request stays pull_request; merge_group only on a merge-queue ref; others refused", () => {
	assert.deepEqual(expectedGateEvent({ event: "pull_request", headBranch: "feat/x" }), { event: "pull_request" });
	assert.deepEqual(expectedGateEvent({ event: undefined }), { event: "pull_request" });
	assert.equal(expectedGateEvent({ event: "merge_group", headBranch: MG_REF }).event, "merge_group");
	assert.match(expectedGateEvent({ event: "merge_group", headBranch: "feat/x" }).error, /not a merge-queue ref/);
	for (const e of ["push", "workflow_dispatch", "pull_request_target", "schedule"])
		assert.match(expectedGateEvent({ event: e, headBranch: MG_REF }).error, /fail-closed/, e);
});
const mgSuite = { 1: { path: GATE, event: "merge_group", head_sha: "h".repeat(40) } };
test("merge-group verdict: genuine merge_group runs of the pinned workflow → pass", () => {
	const d = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")], suiteRuns: mgSuite, statuses: [], gateEvent: "merge_group" });
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, "success");
});
test("PROBE: merge-group verdict refuses pull_request-run results, and a PR verdict refuses merge_group-run results", () => {
	const a = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")], suiteRuns: genuineSuite, statuses: [], gateEvent: "merge_group" });
	assert.equal(verdict({ errors: [], notes: [] }, a).conclusion, "failure");
	assert.match(a.errors.join("\n"), /does not come from a merge_group run/);
	const b = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")], suiteRuns: mgSuite, statuses: [] });
	assert.equal(verdict({ errors: [], notes: [] }, b).conclusion, "failure");
	assert.match(b.errors.join("\n"), /does not come from a pull_request run/);
});
test("PROBE: merge-group verdict — a doc-gate run from another workflow on the queue head → fail", () => {
	const d = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(3, "doc-gate", 9)], suiteRuns: { ...mgSuite, 9: { path: ".github/workflows/ci.yml", event: "merge_group", head_sha: "h".repeat(40) } }, statuses: [], gateEvent: "merge_group" });
	assert.match(d.errors.join("\n"), /impersonation/);
});

async function mergeGroupMain(suiteEvent, headBranchFn) {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-mq-"));
	const work = join(root, "work");
	const pins = JSON.parse(readFileSync(join(HERE, "WORKFLOW_PINS.json"), "utf8"));
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	for (const p of [PINS_PATH, ...Object.keys(pins.pinned), ...Object.keys(pins.verifier)]) {
		mkdirSync(dirname(join(work, p)), { recursive: true });
		copyFileSync(join(ROOT, p), join(work, p));
	}
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	const base = g(work, "rev-parse", "HEAD");
	writeFileSync(join(work, "a.txt"), "queued change\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "merge group");
	const head = g(work, "rev-parse", "HEAD");
	g(work, "reset", "-q", "--hard", base);
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	const headBranch = headBranchFn(base);
	g(work, "push", "-q", origin, `${head}:refs/heads/${headBranch}`);
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const u = String(url);
		calls.push({ url: u, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
		let json = {};
		if (u.includes("/check-runs?check_name=")) json = { check_runs: [] };
		else if (u.includes(`/commits/${head}/check-runs`)) json = { check_runs: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")] };
		else if (u.includes("/actions/runs?check_suite_id=1")) json = { workflow_runs: [{ path: GATE, event: suiteEvent, head_sha: head }] };
		else if (u.includes("/statuses")) json = [];
		return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
	};
	const orig = console.log, origErr = console.error;
	console.log = () => {};
	console.error = () => {};
	let code;
	try {
		code = await main(["--repo-dir", clone, "--repo", "o/r", "--head", head, "--event", "merge_group", "--head-branch", headBranch]);
	} finally {
		console.log = orig;
		console.error = origErr;
		globalThis.fetch = origFetch;
	}
	return { code, posts: calls.filter((c) => c.method === "POST"), calls };
}
test("PROBE: main() on a merge_group run publishes success on the queue head only for merge_group results", async () => {
	const good = await mergeGroupMain("merge_group", (b) => `gh-readonly-queue/main/pr-7-${b}`);
	assert.equal(good.code, 0);
	assert.equal(good.posts.length, 1);
	assert.equal(good.posts[0].body.conclusion, "success", JSON.stringify(good.posts[0].body.output));
	assert.ok(!good.calls.some((c) => /\/pulls\?state=open/.test(c.url)), "a queue head is never matched to an open PR by SHA");
	const forged = await mergeGroupMain("pull_request", (b) => `gh-readonly-queue/main/pr-7-${b}`);
	assert.equal(forged.posts.length, 1);
	assert.equal(forged.posts[0].body.conclusion, "failure");
});
test("PROBE: main() refuses a merge_group run on a branch that is not a merge-queue ref (no verdict, exit 2)", async () => {
	const r = await mergeGroupMain("merge_group", () => "feat/not-a-queue");
	assert.equal(r.code, 2);
	assert.equal(r.posts.length, 0);
});
