#!/usr/bin/env node
/**
 * Report and scorer. Reads the catalogue, the result files of each evidence tier and the evidence CSVs, and writes the
 * comparison. Tiers are never merged: offline (stub), live (scripted runner on a real stack), real client (ChatGPT and Claude
 * separately, each verified in the database and audit log AND backed by an evidence row).
 *
 *   node report.mjs [--offline acc-stub.json] [--live acc-run.json] [--chatgpt acc-real-chatgpt.json] [--claude acc-real-claude.json]
 *        [--evidence-chatgpt evidence-chatgpt.csv] [--evidence-claude evidence-claude.csv]
 *        [--dump-chatgpt tools.json --dump-claude tools.json --profile P3 [--server-list list.json]]
 *        [--out report.md] [--json scores.json]
 *   node report.mjs --template      # empty Guardian evidence report
 * Statuses: PASSED FAILED BLOCKED UNTESTED NOT_APPLICABLE. Exit 1 when any tier holds a FAILED scenario.
 */
import fs from "node:fs"
import path from "node:path"
import { DIR, loadSnapshot, loadProfiles, compareDumps } from "./lib/expected-tools.mjs"
import { STATUSES, TIERS, scoreCatalogue, countByProfile, differences, parseEvidenceCsv } from "./lib/score.mjs"

const args = process.argv.slice(2)
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
const readJson = (f) => (f ? JSON.parse(fs.readFileSync(f, "utf8")) : null)
const cat = readJson(path.join(DIR, "catalogue.json"))
const snap = loadSnapshot()

const LABEL = {
  offline: "OFFLINE validation (stub and registry; no server, no database; NOT acceptance evidence)",
  live: "LIVE server testing (scripted runner against a real local or QA stack; server behaviour only; no model, no ChatGPT or Claude)",
  chatgpt: "REAL CLIENT acceptance: ChatGPT (a person drove it; database and audit verified independently; transcript and screenshot kept)",
  claude: "REAL CLIENT acceptance: Claude (a person drove it; database and audit verified independently; transcript and screenshot kept)",
}

if (args.includes("--template")) {
  console.log(`# Sedra MCP acceptance evidence (Guardian)

Date (Bahrain time): ____    Operator: ____
Core commit / registry version: ____ / ${cat.registry_version}    Gateway deployed version: ____
Stack: local scratch / QA (circle). Never production, never a real business.

Five statuses per scenario and per tier: PASSED, FAILED, BLOCKED, UNTESTED, NOT_APPLICABLE. Tiers are never merged.

## 1. ${LABEL.offline}
Result file: acc-stub.json   PASSED __  FAILED __  BLOCKED __  UNTESTED __  NOT_APPLICABLE __

## 2. ${LABEL.live}
Result file: acc-run.json    PASSED __  FAILED __  BLOCKED __  UNTESTED __  NOT_APPLICABLE __

## 3. ${LABEL.chatgpt}
Client/version: ____   Result file: acc-real-chatgpt.json   Evidence: evidence-chatgpt.csv + transcripts/ + screenshots/
PASSED __  FAILED __  BLOCKED __  UNTESTED __  NOT_APPLICABLE __   tools/list count per profile: P1 __ P2 __ P3 __ P4 __ P5 __

## 4. ${LABEL.claude}
Client/version: ____   Result file: acc-real-claude.json    Evidence: evidence-claude.csv + transcripts/ + screenshots/
PASSED __  FAILED __  BLOCKED __  UNTESTED __  NOT_APPLICABLE __   tools/list count per profile: P1 __ P2 __ P3 __ P4 __ P5 __

## 5. ChatGPT vs Claude
Scenarios with different outcomes: ____ (each needs a cause: scope / role / business setting / deployed registry version / client behaviour)
Capability-count differences explained (report.mjs --dump-chatgpt ... --dump-claude ...): yes / no

## 6. Sign-off
"Verified" means: every real_client scenario is PASSED for BOTH assistants with a database/audit verdict and an evidence row, every BLOCKED item is listed with its owner action, and every difference in 5 is explained. Otherwise "partially verified".
Owner decision: ____
`)
  process.exit(0)
}

const sources = { offline: readJson(opt("offline")), live: readJson(opt("live")), chatgpt: readJson(opt("chatgpt")), claude: readJson(opt("claude")) }
const evidence = {}
for (const c of ["chatgpt", "claude"]) {
  const f = opt(`evidence-${c}`)
  evidence[c] = new Map(f ? parseEvidenceCsv(fs.readFileSync(f, "utf8")).map((r) => [r.scenario_id, r]) : [])
}
if (sources.offline && !/^stub/.test(sources.offline.provenance ?? "stub")) { console.error("the --offline file is not a stub run"); process.exit(2) }
if (sources.live && /^stub/.test(sources.live.provenance ?? "")) { console.error("the --live file is a stub run; pass it as --offline"); process.exit(2) }

const rows = scoreCatalogue(cat, sources, evidence)
const out = []
const w = (s = "") => out.push(s)
w("# Sedra MCP acceptance report"); w()
w(`Catalogue: ${cat.scenarios.length} scenarios, registry version ${cat.registry_version}. Tiers are reported separately and never merged into one pass.`); w()
const profiles = Object.keys(loadProfiles().profiles)
for (const t of TIERS) {
  w(`## ${LABEL[t]}`)
  if (!sources[t]) w("No result file provided: every applicable scenario is UNTESTED (or BLOCKED / NOT_APPLICABLE from the catalogue).")
  else w(`Provenance: ${sources[t].provenance ?? "unavailable"}`)
  const c = countByProfile(rows, t, { requiredOnly: t === "chatgpt" || t === "claude" })
  w(); w(`| profile | ${STATUSES.join(" | ")} |`); w(`|---|${STATUSES.map(() => "---").join("|")}|`)
  const total = Object.fromEntries(STATUSES.map((s) => [s, 0]))
  for (const p of profiles) { const r = c[p]; if (!r) continue; for (const s of STATUSES) total[s] += r[s]; w(`| ${p} | ${STATUSES.map((s) => r[s]).join(" | ")} |`) }
  w(`| all | ${STATUSES.map((s) => total[s]).join(" | ")} |`)
  if (t === "chatgpt" || t === "claude") w("Real-client counts cover the scenarios flagged real_client (the curated set a person can run).")
  const failed = rows.filter((r) => r.tiers[t] === "FAILED")
  if (failed.length) { w(); w("FAILED (first 40):"); for (const f of failed.slice(0, 40)) w(`- ${f.id}: ${f.notes[t] ?? ""}`) }
  w()
}
w("## BLOCKED by reason (live and real-client tiers)")
const blocked = cat.scenarios.filter((s) => s.status === "blocked")
const groups = {}
for (const s of blocked) { const k = `${s.blocked.kind}: ${s.blocked.reason}`; (groups[k] ??= new Set()).add(s.capability) }
w("| kind and reason | capabilities | owner action |"); w("|---|---|---|")
for (const [k, caps] of Object.entries(groups)) w(`| ${k} | ${[...caps].join(", ")} | ${blocked.find((s) => `${s.blocked.kind}: ${s.blocked.reason}` === k).blocked.unblock} |`)
w()
if (sources.chatgpt && sources.claude) {
  const d = differences(rows)
  w("## ChatGPT vs Claude (same expected database outcomes)")
  w(`Scenarios with different real-client outcomes: ${d.length}.`)
  for (const r of d.slice(0, 60)) w(`- ${r.id}: ChatGPT ${r.tiers.chatgpt} / Claude ${r.tiers.claude}`)
  w()
}
const dg = opt("dump-chatgpt"), dc = opt("dump-claude"), pid = opt("profile")
if (dg && dc && pid) {
  w(`## Tool-count difference, profile ${pid} (explained by scope, role, business settings, release flags and the deployed registry version)`)
  const cmp = compareDumps(readJson(dg), readJson(dc), loadProfiles().profiles[pid], snap, { serverList: opt("server-list") ? readJson(opt("server-list")) : null, labels: ["ChatGPT", "Claude"] })
  w("```"); w(JSON.stringify(cmp, null, 1)); w("```"); w()
}
const text = out.join("\n")
if (opt("out")) { fs.writeFileSync(opt("out"), text + "\n"); console.log(`report written to ${opt("out")}`) } else console.log(text)
if (opt("json")) fs.writeFileSync(opt("json"), JSON.stringify({ registry_version: cat.registry_version, tiers: Object.fromEntries(TIERS.map((t) => [t, countByProfile(rows, t)])), rows }, null, 1) + "\n")
process.exit(rows.some((r) => TIERS.some((t) => r.tiers[t] === "FAILED")) ? 1 : 0)
