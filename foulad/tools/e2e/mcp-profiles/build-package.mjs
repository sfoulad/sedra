#!/usr/bin/env node
/**
 * Builds the owner's ACCEPTANCE PACKAGE (a zip, deterministic): instructions in English and Arabic, one prompt per real-client
 * scenario in English and Arabic, the 33 benchmark prompts, expected outcomes, the evidence template and the scorer.
 * No secrets: the state file with tokens is never read here.
 *
 *   node build-package.mjs            # write ../../../docs/mcp-acceptance-package/sedra-mcp-acceptance-package.zip (+ .sha256)
 *   node build-package.mjs --check    # exit 1 when the committed zip does not match what the sources produce
 */
import fs from "node:fs"
import path from "node:path"
import { DIR } from "./lib/expected-tools.mjs"
import { zip, unzip, sha256 } from "./lib/zip.mjs"
import { promptFor, PROMPT_FAMILIES } from "./lib/prompts.mjs"

const OUT_DIR = path.resolve(DIR, "../../../docs/mcp-acceptance-package")
const OUT = path.join(OUT_DIR, "sedra-mcp-acceptance-package.zip")
const read = (f) => fs.readFileSync(path.join(DIR, f))
const cat = JSON.parse(read("catalogue.json"))
const csv = (rows, cols) => [cols.join(","), ...rows.map((r) => cols.map((c) => { const v = String(r[c] ?? ""); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v }).join(","))].join("\n") + "\n"

const real = cat.scenarios.filter((s) => s.real_client && s.status === "ready")
const row = (s, lang) => ({
  scenario_id: s.id, profile: s.profile, family: s.family, capability: s.capability ?? "", tool: s.tool ?? "",
  prompt: promptFor(s, lang),
  expected_outcome: s.expected?.outcome ?? "", expected_database: JSON.stringify(s.expected_db), expected_audit: JSON.stringify(s.expected_audit), expected_approval: JSON.stringify(s.expected_approval),
  evidence_tier: "real_client (ChatGPT and Claude, each separately)",
})
const COLS = ["scenario_id", "profile", "family", "capability", "tool", "prompt", "expected_outcome", "expected_database", "expected_audit", "expected_approval", "evidence_tier"]

// the 33 benchmark scenarios (#470) with the acceptance class each matches
const BENCH = path.resolve(DIR, "../mcp-benchmark/scenarios")
const CLASS_OF = { isolation: "cross_business", approvals: "human_only_approval / financial_proposal", connection: "tool_set / session_revoked", recovery: "replay_same_key / replay_conflict" }
const bench = []
for (const f of fs.readdirSync(BENCH).filter((x) => x.endsWith(".json")).sort()) {
  const d = JSON.parse(fs.readFileSync(path.join(BENCH, f), "utf8"))
  for (const s of Array.isArray(d) ? d : d.scenarios) bench.push({ id: s.id, domain: s.domain, kind: s.kind, title: s.title, benchmark_business: s.business, acceptance_class: CLASS_OF[s.domain] ?? "(domain scenario; see mcp-benchmark.md)", prompt_en: s.prompts.en, prompt_ar: s.prompts.ar })
}

const classes = ["# Prompt of every scenario class (English and Arabic)", "", "Each class below is the wording used in `prompts.en.csv` and `prompts.ar.csv`; `{handle}`, `{partner}`, `{run}` and `{{own.x}}` are filled from the fixture state by `real-session.mjs list --lang en|ar`.", ""]
for (const fam of PROMPT_FAMILIES) {
  const sample = real.find((s) => s.family === fam) ?? cat.scenarios.find((s) => s.family === fam && s.status === "ready")
  if (!sample) continue
  classes.push(`## ${fam}`, "", `Example scenario: ${sample.id}`, "", "English:", "", "> " + promptFor(sample, "en"), "", "Arabic:", "", "> " + promptFor(sample, "ar"), "")
}

const files = []
const add = (name, data) => files.push({ name, data })
for (const f of fs.readdirSync(path.join(DIR, "package-src"))) {
  const p = path.join(DIR, "package-src", f)
  if (fs.statSync(p).isDirectory()) for (const g of fs.readdirSync(p)) add(`${f}/${g}`, fs.readFileSync(path.join(p, g)))
  else add(f, fs.readFileSync(p))
}
add("prompts.en.csv", csv(real.map((s) => row(s, "en")), COLS))
add("prompts.ar.csv", csv(real.map((s) => row(s, "ar")), COLS))
add("prompt-classes.md", classes.join("\n"))
add("benchmark-prompts.csv", csv(bench, ["id", "domain", "kind", "title", "benchmark_business", "acceptance_class", "prompt_en", "prompt_ar"]))
add("expected-outcomes.json", JSON.stringify(real.map((s) => ({ id: s.id, profile: s.profile, family: s.family, capability: s.capability, expected: s.expected, expected_db: s.expected_db, expected_audit: s.expected_audit, expected_approval: s.expected_approval })), null, 1) + "\n")
add("evidence/evidence-chatgpt.csv", "scenario_id,client,client_version,profile,date_bahrain,operator,tools_seen,observed_outcome,verifier_result_file,transcript_file,screenshot_file,notes\n")
add("evidence/evidence-claude.csv", "scenario_id,client,client_version,profile,date_bahrain,operator,tools_seen,observed_outcome,verifier_result_file,transcript_file,screenshot_file,notes\n")
for (const f of ["report.mjs", "explain-tools.mjs"]) add(`scorer/${f}`, read(f))
for (const f of ["score.mjs", "expected-tools.mjs"]) add(`scorer/lib/${f}`, read(`lib/${f}`))
for (const f of ["catalogue.json", "registry-snapshot.json", "profiles.json"]) add(`scorer/${f}`, read(f))
const manifest = { note: "sha256 of every file in the package. No secrets are included.", registry_version: cat.registry_version, scenarios: cat.scenarios.length, real_client_scenarios: real.length, benchmark_scenarios: bench.length, files: Object.fromEntries(files.map((f) => [f.name, sha256(Buffer.from(f.data))]).sort()) }
add("MANIFEST.json", JSON.stringify(manifest, null, 1) + "\n")

const buf = zip(files)
if (process.argv.includes("--check")) {
  const cur = fs.existsSync(OUT) ? unzip(fs.readFileSync(OUT)) : new Map()
  const stale = files.filter((f) => !cur.has(f.name) || sha256(cur.get(f.name)) !== sha256(Buffer.from(f.data))).map((f) => f.name)
  if (stale.length || cur.size !== files.length) { console.error(`the acceptance package is stale (${stale.slice(0, 5).join(", ")}): run node build-package.mjs`); process.exit(1) }
  console.log("acceptance package is current")
} else {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(OUT, buf)
  fs.writeFileSync(`${OUT}.sha256`, `${sha256(buf)}  sedra-mcp-acceptance-package.zip\n`)
  console.log(`${OUT}: ${files.length} files, ${(buf.length / 1024).toFixed(0)} KB, ${real.length} real-client scenarios, ${bench.length} benchmark prompts`)
}
