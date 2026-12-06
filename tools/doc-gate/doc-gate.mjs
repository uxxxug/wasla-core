#!/usr/bin/env node
/**
 * doc-gate — enforces the Wasla governing rule:
 *   "No change is pushed or merged without the documentation it affects, in the same change."
 *
 * Canonical policy:  uxxxug/wasla-core · docs/governance/DOCUMENTATION_RULE.md
 * This engine file is byte-identical in every Wasla development repository
 * (wasla-core, wasla-market, wasla-move-pro). Repository-specific behaviour lives ONLY in
 * tools/doc-gate/policy.json. Do not fork this file per repository.
 *
 * Zero dependencies. Runs under Node >= 18 (and Bun).
 *
 * Usage:
 *   node tools/doc-gate/doc-gate.mjs --base <sha> --head <sha> [--body-file f] [--labels a,b]
 *        [--pr <number>] [--policy tools/doc-gate/policy.json] [--repo-dir .]
 *   In GitHub Actions (pull_request / pull_request_target) everything is read from
 *   $GITHUB_EVENT_PATH automatically.
 *
 * Exit codes: 0 pass · 1 gate failed · 2 configuration / usage error (fail-closed).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export const ENGINE_VERSION = "1.0.0";

// ───────────────────────────── helpers ─────────────────────────────

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // "**/" matches zero or more directories; "**" alone matches anything
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      const alts = glob.slice(i + 1, end).split(",").map((a) => a.replace(/[.+^$()|[\]\\]/g, "\\$&"));
      re += `(?:${alts.join("|")})`;
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const globCache = new Map();
export function matchAny(path, globs = []) {
  return globs.some((g) => {
    if (!globCache.has(g)) globCache.set(g, globToRegExp(g));
    return globCache.get(g).test(path);
  });
}

function git(repoDir, args) {
  return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Words that carry meaning: Latin/Arabic letters or digits, length >= 2, not markdown noise. */
export function meaningfulWords(line) {
  const stripped = line
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/`{3,}.*$/g, " ")
    .replace(/[#>*_`|~\-=+[\](){}:;,.!?"'\\/]+/g, " ")
    .replace(/[\u064B-\u065F\u0670]/g, ""); // Arabic diacritics do not make a word
  return stripped.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w) && [...w].length >= 2);
}

const FILLER = [
  /^\s*(todo|tbd|wip|fixme|n\/?a|none|placeholder|lorem ipsum|update(d)? docs?|docs? updated?)\s*\.?\s*$/i,
  /^\s*(سيُ?حدَّ?ث|يُحدَّث لاحقاً|لاحقاً|قيد الكتابة|تحديث الوثائق|تم التحديث)\s*\.?\s*$/,
];

const DEFERRAL = [
  /(docs?|documentation)\b.{0,40}\b(later|follow[- ]?up|next (pr|batch|change)|to follow|will be (added|updated|written))/i,
  /(التوثيق|الوثائق|وثائق|توثيق).{0,40}(لاحق|قادم|لاحقًا|لاحقاً|دفعة (قادمة|لاحقة|تالية)|طلب (دمج )?(آخر|لاحق))/,
  /(سيُ?وثَّ?ق|ستُ?وثَّ?ق|سنُ?وثّ?ق|سيتم توثيق|ستُحدَّث الوثائق|سنحدّث الوثائق)/,
];

// ───────────────────────────── PR body ─────────────────────────────

/**
 * The declaration block in the PR description:
 *
 *   <!-- doc-gate:begin -->
 *   Change-Type: contract-event, product-behavior
 *   Docs-Updated: docs/event-catalog.md, ROADMAP.md
 *   Rationale: why these documents are the right ones
 *   Doc-Exempt: (only for exemptable categories) the specific justification
 *   <!-- doc-gate:end -->
 */
export function parseDeclaration(body) {
  if (!body) return null;
  const m = body.match(/<!--\s*doc-gate:begin\s*-->([\s\S]*?)<!--\s*doc-gate:end\s*-->/i);
  if (!m) return null;
  const block = m[1].replace(/<!--[\s\S]*?-->/g, "");
  const field = (name) => {
    const r = new RegExp(`^[ \\t]*[-*]?[ \\t]*\\**${name}\\**[ \\t]*:[ \\t]*(.*)$`, "im");
    const f = block.match(r);
    return f ? f[1].trim() : "";
  };
  const list = (v) => v.split(/[,\s]+/).map((s) => s.replace(/^`|`$/g, "").trim()).filter(Boolean);
  return {
    raw: block,
    changeTypes: list(field("Change-Type")),
    docsUpdated: list(field("Docs-Updated")),
    rationale: field("Rationale"),
    exempt: field("Doc-Exempt"),
  };
}

// ───────────────────────────── diff reading ─────────────────────────────

export function readDiff(repoDir, base, head) {
  const mergeBase = git(repoDir, ["merge-base", base, head]).trim();
  const raw = git(repoDir, ["diff", "--name-status", "-M", "--no-color", `${mergeBase}..${head}`]).trim();
  const files = [];
  if (raw) {
    for (const line of raw.split("\n")) {
      const parts = line.split("\t");
      const status = parts[0][0];
      if (status === "R" || status === "C") files.push({ status, path: parts[2], from: parts[1] });
      else files.push({ status, path: parts[1] });
    }
  }
  const numstat = git(repoDir, ["diff", "--numstat", "-M", "--no-color", `${mergeBase}..${head}`]).trim();
  const lines = new Map();
  if (numstat) {
    for (const l of numstat.split("\n")) {
      const [a, d, ...p] = l.split("\t");
      const path = p.join("\t").replace(/^.*\{.* => (.*)\}.*$/, (s) => s); // best effort for renames
      lines.set(path, (a === "-" ? 0 : +a) + (d === "-" ? 0 : +d));
    }
  }
  return { mergeBase, files, lines };
}

/** Added/removed meaningful content of one document between base and head. */
export function docChange(repoDir, mergeBase, head, path) {
  let diff = "";
  try {
    diff = git(repoDir, ["diff", "-U0", "--no-color", `${mergeBase}..${head}`, "--", path]);
  } catch {
    return { addedWords: 0, addedLines: [], removedWords: 0 };
  }
  const added = [];
  const removed = new Set();
  let removedWords = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) added.push(l.slice(1));
    else if (l.startsWith("-")) {
      const t = l.slice(1).trim();
      removed.add(t.replace(/\s+/g, " "));
      removedWords += meaningfulWords(t).length;
    }
  }
  // Lines that were only moved / re-indented do not count as new documentation.
  const genuinelyAdded = added.filter((l) => {
    const t = l.trim().replace(/\s+/g, " ");
    if (!t) return false;
    if (removed.has(t)) return false;
    if (FILLER.some((r) => r.test(t.replace(/^[-*>#\s|]+|[|\s]+$/g, "")))) return false;
    return true;
  });
  const addedWords = genuinelyAdded.reduce((n, l) => n + meaningfulWords(l).length, 0);
  return { addedWords, addedLines: genuinelyAdded, removedWords };
}

// ───────────────────────────── evaluation ─────────────────────────────

/**
 * Pure evaluation. `ctx` = { files, lines, docChanges: Map(path -> docChange), declaration,
 *  labels, prNumber, overrideActor, overrideLedgerText, readFileAtHead(path) }.
 * Returns { ok, errors[], notes[], detected[], effective[] }.
 */
export function evaluate(policy, ctx) {
  const errors = [];
  const notes = [];
  const minWords = policy.minimumWords ?? 8;
  const isDoc = (p) => matchAny(p, policy.documentation) && !matchAny(p, policy.notDocumentation ?? []);
  const ignored = (p) => matchAny(p, policy.ignore ?? []);

  const docsChanged = ctx.files.filter((f) => isDoc(f.path));
  const substantiveDoc = (p) => {
    const c = ctx.docChanges.get(p);
    if (!c) return false;
    const f = ctx.files.find((x) => x.path === p);
    if (f && f.status === "D") return c.removedWords >= minWords; // deleting an obsolete document
    return c.addedWords >= minWords;
  };

  const nonDoc = ctx.files.filter((f) => !isDoc(f.path) && !ignored(f.path));
  const byId = Object.fromEntries(policy.categories.map((c) => [c.id, c]));

  // 1. detect
  const detected = new Map(); // category id -> files[]
  for (const f of nonDoc) {
    const paths = [f.path, ...(f.from ? [f.from] : [])];
    let hit = false;
    for (const c of policy.categories) {
      if (!c.paths) continue;
      if (paths.some((p) => matchAny(p, c.paths) && !matchAny(p, c.exclude ?? []))) {
        if (!detected.has(c.id)) detected.set(c.id, []);
        detected.get(c.id).push(f.path);
        hit = true;
      }
    }
    if (!hit) {
      const d = policy.defaultCategory;
      if (!d || !byId[d]) {
        errors.push(`الملف \`${f.path}\` لا يطابق أي تصنيف في policy.json، ولا يوجد تصنيف افتراضي. أضف التصنيف إلى السياسة (راجع tools/doc-gate/README.md).`);
        continue;
      }
      if (!detected.has(d)) detected.set(d, []);
      detected.get(d).push(f.path);
    }
  }

  // Doc-only change: nothing to enforce beyond substance of what was touched.
  if (detected.size === 0) {
    notes.push("التغيير وثائقي فقط (لا ملفات تنفيذية) — لا يلزم إعلان.");
    return { ok: errors.length === 0, errors, notes, detected: [], effective: [] };
  }

  // 2. override (owner-approved, recorded in the ledger in the same PR)
  const ov = policy.override ?? {};
  if (ov.label && ctx.labels.includes(ov.label)) {
    const approvers = ov.approvers ?? [];
    const ledgerChanged = ctx.files.some((f) => f.path === ov.ledger);
    const entry = (ctx.docChanges.get(ov.ledger)?.addedLines ?? []).join("\n");
    const mentionsPr = ctx.prNumber && new RegExp(`#${ctx.prNumber}\\b`).test(entry);
    if (!ctx.overrideActor || !approvers.includes(ctx.overrideActor)) {
      errors.push(`الوسم \`${ov.label}\` لا يُقبل إلا إذا وضعه أحد المعتمدين (${approvers.join(", ")}). واضعه: ${ctx.overrideActor ?? "غير معروف"}.`);
    } else if (!ledgerChanged || !mentionsPr || meaningfulWords(entry).length < 15) {
      errors.push(`الاستثناء يتطلب قيداً في \`${ov.ledger}\` في الطلب نفسه يذكر #${ctx.prNumber ?? "<PR>"} والسبب والمعتمِد ونطاق الاستثناء وتاريخ انتهائه (15 كلمة على الأقل).`);
    } else {
      notes.push(`استثناء مالك معتمد من ${ctx.overrideActor} ومسجّل في ${ov.ledger}.`);
      return { ok: true, errors, notes, detected: [...detected.keys()], effective: [], overridden: true };
    }
  }

  // 3. declaration
  const decl = ctx.declaration;
  if (!decl) {
    errors.push("وصف الطلب لا يحتوي كتلة الإعلان `<!-- doc-gate:begin --> … <!-- doc-gate:end -->`. استخدم قالب PR في `.github/pull_request_template.md`.");
    return { ok: false, errors, notes, detected: [...detected.keys()], effective: [] };
  }
  const declarable = Object.values(byId).filter((c) => c.declarable !== false).map((c) => c.id);
  for (const t of decl.changeTypes) {
    if (!byId[t]) errors.push(`تصنيف غير معروف في Change-Type: \`${t}\`. المتاح: ${declarable.join(", ")}.`);
    else if (byId[t].declarable === false) errors.push(`\`${t}\` تصنيف كشف فقط ولا يُعلن؛ أعلن طبيعته الفعلية من: ${(byId[t].resolvesTo ?? []).join(" | ")}.`);
  }
  if (DEFERRAL.some((r) => r.test(decl.raw))) errors.push("الإعلان يذكر تأجيل التوثيق إلى دفعة لاحقة. هذا ممنوع: الوثائق تُحدَّث في الطلب نفسه.");

  // 4. resolve detected -> effective categories
  const effective = new Set(decl.changeTypes.filter((t) => byId[t] && byId[t].declarable !== false));
  for (const [id, files] of detected) {
    const c = byId[id];
    const accepted = c.resolvesTo ?? [id];
    if (!accepted.some((a) => effective.has(a))) {
      errors.push(`ملفات من نوع «${c.title}» تغيّرت (${files.slice(0, 5).map((f) => `\`${f}\``).join(", ")}${files.length > 5 ? ` و${files.length - 5} غيرها` : ""}) ويجب أن يُعلن Change-Type واحداً على الأقل من: ${accepted.join(" | ")}.`);
    }
  }

  // 5. exemption
  const nonExemptable = [...effective].filter((t) => !byId[t]?.exemptable);
  if (decl.exempt) {
    const ex = policy.exemption ?? {};
    const words = meaningfulWords(decl.exempt).length;
    const generic = /^(n\/?a|none|no docs?( needed)?|trivial|minor|refactor|cleanup|chore|لا يلزم|بسيط|تنظيف)\.?$/i.test(decl.exempt.trim());
    if (nonExemptable.length) errors.push(`Doc-Exempt غير مسموح لهذه التصنيفات: ${nonExemptable.join(", ")}. هذه التغييرات تستلزم تحديث وثائقها.`);
    if (generic || words < (ex.minimumWords ?? 12)) errors.push(`تبرير Doc-Exempt عام أو قصير (${words} كلمة). المطلوب ${ex.minimumWords ?? 12} كلمة على الأقل تشرح لماذا لا يتغير أي سلوك أو عقد أو بيانات أو تشغيل.`);
    const codeLines = nonDoc.reduce((n, f) => n + (ctx.lines.get(f.path) ?? 0), 0);
    if (ex.maxFiles && nonDoc.length > ex.maxFiles) errors.push(`الاستثناء محدود بـ${ex.maxFiles} ملفاً تنفيذياً؛ هذا الطلب يغيّر ${nonDoc.length}. قسّم الطلب أو حدّث الوثائق.`);
    if (ex.maxLines && codeLines > ex.maxLines) errors.push(`الاستثناء محدود بـ${ex.maxLines} سطراً متغيّراً؛ هذا الطلب يغيّر ${codeLines}.`);
  }

  if (!decl.exempt && effective.size > 0 && nonExemptable.length === 0 && [...effective].some((t) => byId[t].requiresExemption)) {
    errors.push(`التصنيف ${[...effective].filter((t) => byId[t].requiresExemption).join(", ")} يستلزم حقل Doc-Exempt يشرح لماذا لا يتغيّر سلوك ولا عقد ولا بيانات ولا تشغيل — أو أعلن التصنيف الفعلي وحدّث وثائقه.`);
  }

  // 6. requirements per effective category
  const usedDocs = new Set();
  const exempted = decl.exempt && nonExemptable.length === 0;
  if (!exempted) {
    for (const t of effective) {
      const c = byId[t];
      for (const group of c.requires ?? []) {
        const globs = Array.isArray(group) ? group : group.paths;
        const label = Array.isArray(group) ? globs.join(" | ") : group.label ?? globs.join(" | ");
        const hits = docsChanged.filter((d) => matchAny(d.path, globs) && substantiveDoc(d.path));
        if (hits.length === 0) {
          const touched = docsChanged.filter((d) => matchAny(d.path, globs));
          errors.push(
            touched.length
              ? `«${c.title}»: الوثيقة ${touched.map((d) => `\`${d.path}\``).join(", ")} تغيّرت تغييراً شكلياً (أقل من ${minWords} كلمات جديدة ذات معنى). المطلوب تحديث حقيقي لـ: ${label}`
              : `«${c.title}» يستلزم تحديث: ${label}`,
          );
        } else hits.forEach((h) => usedDocs.add(h.path));
      }
      // relevance: the doc must name what changed (e.g. the event)
      for (const m of c.mentions ?? []) {
        const re = new RegExp(m.when);
        for (const f of detected.get(t) ?? nonDoc.map((x) => x.path).filter((p) => re.test(p))) {
          const mm = f.match(re);
          if (!mm) continue;
          let token = mm.groups?.name ?? mm[1];
          if (m.stripVersion) token = token.replace(/\.v\d+$/, "");
          const inDocs = docsChanged.filter((d) => matchAny(d.path, m.in));
          const found = inDocs.some((d) => (ctx.docChanges.get(d.path)?.addedLines ?? []).some((l) => l.includes(token)));
          if (!found) errors.push(`«${c.title}»: تغيّر \`${f}\` لكن لا سطر جديد في ${m.in.join(" | ")} يذكر \`${token}\`. حدّث مدخل هذا العنصر تحديداً.`);
        }
      }
    }
  }

  // 7. ledger (roadmap / status / task log) — always for non-exempt code changes
  const led = policy.ledger;
  if (led && !(exempted && led.skipWhenExempt)) {
    const hit = docsChanged.find((d) => matchAny(d.path, led.paths) && substantiveDoc(d.path));
    if (!hit) errors.push(`${led.label ?? "سجل الحالة"}: يجب تحديث واحد من ${led.paths.join(" | ")} بإدخال حقيقي في الطلب نفسه.`);
    else usedDocs.add(hit.path);
  }

  // 8. Docs-Updated must be truthful and complete; rationale required
  const changedSet = new Set(ctx.files.map((f) => f.path));
  for (const d of decl.docsUpdated) if (!changedSet.has(d)) errors.push(`Docs-Updated يذكر \`${d}\` لكنه لم يتغيّر في هذا الطلب.`);
  for (const u of usedDocs) if (!decl.docsUpdated.includes(u)) errors.push(`الوثيقة \`${u}\` استُخدمت لاستيفاء الشرط لكنها غير مذكورة في Docs-Updated.`);
  if (!exempted && meaningfulWords(decl.rationale).length < (policy.rationaleMinimumWords ?? 6)) {
    errors.push("حقل Rationale فارغ أو قصير: اشرح لماذا هذه الوثائق هي الصحيحة لهذا التغيير.");
  }

  return { ok: errors.length === 0, errors, notes, detected: [...detected.keys()], effective: [...effective], usedDocs: [...usedDocs] };
}

// ───────────────────────────── CLI ─────────────────────────────

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) { a[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") ? "true" : argv[i + 1]; if (!argv[i + 1]?.startsWith("--")) i++; }
  }
  return a;
}

async function labelActor(repo, pr, label, token) {
  if (!repo || !pr || !token) return null;
  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${pr}/events?per_page=100`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!res.ok) return null;
  const events = await res.json();
  const last = events.filter((e) => e.event === "labeled" && e.label?.name === label).pop();
  return last?.actor?.login ?? null;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const repoDir = resolve(args["repo-dir"] ?? ".");
  const policyPath = resolve(repoDir, args.policy ?? "tools/doc-gate/policy.json");
  if (!existsSync(policyPath)) { console.error(`doc-gate: policy not found: ${policyPath}`); return 2; }
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  if (policy.engineVersion !== ENGINE_VERSION) {
    console.error(`doc-gate: policy.engineVersion=${policy.engineVersion} but engine is ${ENGINE_VERSION}. Sync tools/doc-gate/doc-gate.mjs from wasla-core.`);
    return 2;
  }

  let event = {};
  if (process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)) event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const pr = event.pull_request;
  const base = args.base ?? pr?.base?.sha;
  const head = args.head ?? pr?.head?.sha ?? "HEAD";
  if (!base) { console.error("doc-gate: no --base and no pull_request event. Fail-closed."); return 2; }
  const body = args["body-file"] ? readFileSync(args["body-file"], "utf8") : pr?.body ?? "";
  const labels = args.labels ? args.labels.split(",").filter(Boolean) : (pr?.labels ?? []).map((l) => l.name);
  const prNumber = args.pr ?? pr?.number;

  let diff;
  try { diff = readDiff(repoDir, base, head); } catch (e) { console.error(`doc-gate: cannot read diff ${base}..${head}: ${e.message}. Fail-closed (use fetch-depth: 0).`); return 2; }
  const docChanges = new Map();
  const isDoc = (p) => matchAny(p, policy.documentation) && !matchAny(p, policy.notDocumentation ?? []);
  for (const f of diff.files) if (isDoc(f.path)) docChanges.set(f.path, docChange(repoDir, diff.mergeBase, head, f.path));

  let overrideActor = args["override-actor"] ?? null;
  if (!overrideActor && policy.override?.label && labels.includes(policy.override.label)) {
    overrideActor = await labelActor(process.env.GITHUB_REPOSITORY, prNumber, policy.override.label, process.env.GITHUB_TOKEN);
  }

  const result = evaluate(policy, { files: diff.files, lines: diff.lines, docChanges, declaration: parseDeclaration(body), labels, prNumber, overrideActor });

  const out = [];
  out.push(`doc-gate ${ENGINE_VERSION} · ${policy.repository} · ${diff.files.length} ملفاً متغيّراً`);
  out.push(`التصنيفات المكتشفة: ${result.detected.join(", ") || "—"} · المعلنة/الفعالة: ${result.effective.join(", ") || "—"}`);
  for (const n of result.notes) out.push(`ℹ ${n}`);
  if (result.ok) out.push(`✅ بوابة التوثيق ناجحة. الوثائق المحتسبة: ${(result.usedDocs ?? []).join(", ") || "—"}`);
  else { out.push("❌ بوابة التوثيق فشلت — لا يُدمج هذا الطلب قبل:"); result.errors.forEach((e, i) => out.push(`  ${i + 1}. ${e}`)); out.push("المرجع: tools/doc-gate/README.md · wasla-core/docs/governance/DOCUMENTATION_RULE.md"); }
  console.log(out.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { (await import("node:fs")).appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## doc-gate\n\n\`\`\`\n${out.join("\n")}\n\`\`\`\n`); } catch {}
  }
  if (!result.ok && process.env.GITHUB_ACTIONS) for (const e of result.errors) console.log(`::error title=doc-gate::${e.replace(/\n/g, " ")}`);
  return result.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

