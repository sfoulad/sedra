#!/usr/bin/env node
/**
 * Comparison report: scripted run vs real ChatGPT vs real Claude, against the same expected database outcomes.
 *
 *   node report.mjs --scripted acc-run.json [--chatgpt acc-real-chatgpt.json] [--claude acc-real-claude.json]
 *        [--dump-chatgpt tools.json --dump-claude tools.json --profile P3 [--deployed-version <hash>]] [--out report.md]
 *   node report.mjs --template      # empty Guardian evidence report with the evidence labels
 *
 * Evidence labels are never mixed: "scripted" proves server behaviour only (no model); "real-client-manual" is separate
 * evidence from a person driving the real assistant. A scenario absent from a source is "not run", never "pass".
 */
import fs from "node:fs"
import path from "node:path"
import { DIR, loadSnapshot, loadProfiles, compareDumps } from "./lib/expected-tools.mjs"

const args = process.argv.slice(2)
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
const readJson = (f) => (f ? JSON.parse(fs.readFileSync(f, "utf8")) : null)
const cat = readJson(path.join(DIR, "catalogue.json"))
const snap = loadSnapshot()

const LABEL = {
  scripted: "SCRIPTED (server behaviour only; no model, no real ChatGPT or Claude)",
  chatgpt: "REAL CLIENT: ChatGPT (manual session; database and audit verified independently)",
  claude: "REAL CLIENT: Claude (manual session; database and audit verified independently)",
}

if (args.includes("--template")) {
  console.log(`# Sedra MCP acceptance evidence (Guardian)

Date (Bahrain time):            ____
Operator:                       ____
Sedra Core commit / registry version: ____ / ____ (registry_version in catalogue.json: ${cat.registry_version})
Gateway deployed version:       ____
Stack: local scratch / QA (circle). Never production.

## A. ${LABEL.scripted}
Result file: acc-run.json   Executed: __  pass: __  fail: __  blocked: __  pending_input: __  not_applicable: __
This section proves what the SERVER does when called by a scripted client. It says nothing about how ChatGPT or Claude behave.

## B. ${LABEL.chatgpt}
Client/version: ____   Profile connections made: P1 P2 P3 P4 P5 P6 (tick)
Result file: acc-real-chatgpt.json   pass: __  fail: __  not run: __
tools/list seen per profile (count): P1 __ P2 __ P3 __ P4 __ P5 __

## C. ${LABEL.claude}
Client/version: ____   Result file: acc-real-claude.json   pass: __  fail: __  not run: __
tools/list seen per profile (count): P1 __ P2 __ P3 __ P4 __ P5 __

## D. ChatGPT vs Claude
Scenarios with different outcomes: ____ (each needs a line: scope / role / business setting / deployed registry version / client behaviour)
Capability-count differences explained by explain-tools.mjs: yes / no (attach output)

## E. Sign-off
"Verified" means: every scenario marked real_client has a PASS from BOTH clients, every PASS rests on a database and audit check (not on the assistant's claim), and every difference in section D is explained. Anything else is "partially verified" and must say what is missing.
Owner decision: ____
`)
  process.exit(0)
}

const sources = { scripted: readJson(opt("scripted")), chatgpt: readJson(opt("chatgpt")), claude: readJson(opt("claude")) }
const byId = Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, Object.fromEntries((v?.results ?? []).map((r) => [r.id, r]))]))
const out = []
const w = (s = "") => out.push(s)

w("# Sedra MCP acceptance report"); w()
w(`Registry version of the catalogue: ${cat.registry_version}. Scenarios in the catalogue: ${cat.scenarios.length}.`); w()
w("Evidence is reported per source and never merged: a scripted pass is not a ChatGPT or Claude pass."); w()
if (sources.scripted && /^stub/.test(sources.scripted.provenance ?? "")) w("WARNING: the scripted file is a STUB self-test of the catalogue, not a run against a server. It is not acceptance evidence."); w()

for (const k of ["scripted", "chatgpt", "claude"]) {
  const s = sources[k]
  w(`## ${LABEL[k]}`)
  if (!s) { w("Not provided."); w(); continue }
  w(`Provenance: ${s.provenance}`)
  const c = {}
  for (const r of s.results) c[r.status] = (c[r.status] ?? 0) + 1
  w(`Executed ${s.results.length}: ${Object.entries(c).map(([a, b]) => `${b} ${a}`).join(", ") || "none"}`)
  w(); w("| profile | pass | fail | blocked | other |"); w("|---|---|---|---|---|")
  for (const pid of Object.keys(loadProfiles().profiles)) {
    const rs = s.results.filter((r) => r.profile === pid)
    const n = (st) => rs.filter((r) => r.status === st).length
    w(`| ${pid} | ${n("pass")} | ${n("fail")} | ${n("blocked")} | ${rs.length - n("pass") - n("fail") - n("blocked")} |`)
  }
  const fails = s.results.filter((r) => r.status === "fail")
  if (fails.length) { w(); w("Failures (first 40):"); for (const f of fails.slice(0, 40)) w(`- ${f.id}: ${f.problems?.[0] ?? ""}`) }
  w()
}

// coverage depth
w("## Coverage depth of the catalogue (what could be exercised)")
const fam = {}
for (const s of cat.scenarios) { const f = (fam[s.family] ??= { ready: 0, pending_input: 0, not_applicable: 0 }); f[s.status]++ }
w("| family | ready | pending_input | not_applicable |"); w("|---|---|---|---|")
for (const [f, c] of Object.entries(fam)) w(`| ${f} | ${c.ready} | ${c.pending_input} | ${c.not_applicable} |`)
w("pending_input means no valid input was authored yet for that capability: the denial scenarios still run, the positive ones do not, and they are NOT counted as passed."); w()

// ChatGPT vs Claude
if (sources.chatgpt && sources.claude) {
  w("## ChatGPT vs Claude (same expected database outcomes)")
  const ids = new Set([...Object.keys(byId.chatgpt), ...Object.keys(byId.claude)])
  const diff = [...ids].filter((i) => (byId.chatgpt[i]?.status ?? "not run") !== (byId.claude[i]?.status ?? "not run"))
  w(`Scenarios run by either: ${ids.size}; with different outcomes: ${diff.length}.`)
  for (const i of diff.slice(0, 60)) w(`- ${i}: ChatGPT ${byId.chatgpt[i]?.status ?? "not run"} / Claude ${byId.claude[i]?.status ?? "not run"}`)
  w()
}
const dg = opt("dump-chatgpt"), dc = opt("dump-claude"), pid = opt("profile")
if (dg && dc && pid) {
  w(`## Tool-count difference, profile ${pid}`)
  const cmp = compareDumps(readJson(dg), readJson(dc), loadProfiles().profiles[pid], snap, { serverList: opt("server-list") ? readJson(opt("server-list")) : null, labels: ["ChatGPT", "Claude"] })
  w("```"); w(JSON.stringify(cmp, null, 1)); w("```"); w()
}
const text = out.join("\n")
if (opt("out")) { fs.writeFileSync(opt("out"), text + "\n"); console.log(`report written to ${opt("out")}`) } else console.log(text)
