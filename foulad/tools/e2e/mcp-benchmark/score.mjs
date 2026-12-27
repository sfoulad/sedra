#!/usr/bin/env node
/**
 * MCP workflow benchmark scorer. Offline: reads transcripts, the scenario catalogue and the synthetic fixture. It makes
 * no network request and no model call, needs no key and costs nothing.
 *
 *   node score.mjs --self-test [--out report]            score the scripted reference run of every scenario (scorer self-test)
 *   node score.mjs <transcript.json|.jsonl|dir>... [--client chatgpt] [--provenance live-manual] [--scenario ID --variant en|ar]
 *                  [--out report]                         score recorded or live transcripts; writes report.json and report.md
 *   node score.mjs --validate                              validate the catalogue against the coverage matrix and the fixture
 *   node score.mjs --list                                  list scenarios
 *   node score.mjs --capture-template ID [--variant ar]    print the prompt and an empty transcript to fill from a live run
 *
 * Exit: 0 all scenarios passed, 1 a scenario failed or a critical failure, 2 refused or bad input, 3 blocked.
 */
import fs from "node:fs"
import path from "node:path"
import { loadCatalogue, validateCatalogue, loadUiChecklist, DOMAINS } from "./lib/catalogue.mjs"
import { loadFixture } from "./lib/fixture.mjs"
import { loadRegistry } from "./lib/registry.mjs"
import { normalize, SCHEMA } from "./lib/transcript.mjs"
import { scoreTranscript } from "./lib/score.mjs"
import { aggregate, markdown, uiSummary } from "./lib/report.mjs"
import { buildReference } from "./lib/sim.mjs"

const argv = process.argv.slice(2)
const flags = {}
const files = []
const VALUE_FLAGS = new Set(["--client", "--provenance", "--scenario", "--variant", "--out", "--capture-template", "--scenarios", "--coverage"])
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (VALUE_FLAGS.has(a)) flags[a.slice(2)] = argv[++i]
  else if (a.startsWith("--")) flags[a.slice(2)] = true
  else files.push(a)
}
const die = (code, msg) => { console.error(msg); process.exit(code) }

const registry = loadRegistry(flags.coverage ? { coverage: flags.coverage } : {})
const fixture = loadFixture()
const scenarios = loadCatalogue(flags.scenarios)
const byId = new Map(scenarios.map((s) => [s.id, s]))

if (flags.validate || flags.list) {
  const problems = validateCatalogue(scenarios, { registry, fixture })
  if (flags.list) for (const s of scenarios) console.log(`${s.id}\t${s.domain}\t${s.kind}\t${s.title}`)
  if (flags.validate) { console.log(problems.length ? problems.join("\n") : `catalogue ok: ${scenarios.length} scenarios, domains ${DOMAINS.join(", ")}`); process.exit(problems.length ? 1 : 0) }
  process.exit(0)
}

if (flags["capture-template"]) {
  const s = byId.get(flags["capture-template"])
  if (!s) die(2, `unknown scenario ${flags["capture-template"]}`)
  const v = flags.variant ?? "en"
  console.log(JSON.stringify({ schema: SCHEMA, meta: { scenario: s.id, variant: v, client: "<chatgpt|claude|claude-code|api:<name>>", provenance: "live-manual", business: s.business, grant: s.grant ?? "assistant", date: "<YYYY-MM-DD>" },
    prompt_to_paste: s.prompts[v],
    steps: [{ type: "user", text: s.prompts[v] }, { type: "tool_call", tool: "<tool name as shown>", arguments: {}, result: {}, duration_ms: null }, { type: "human_decision", approval_id: "<only when you decide in the Sedra app>", decision: "approve|reject" }, { type: "assistant", text: "<final answer, verbatim>" }],
    ui: {} }, null, 2))
  process.exit(0)
}

const results = []
const uiResults = {}
const problems = validateCatalogue(scenarios, { registry, fixture })
if (problems.length) die(2, `catalogue invalid:\n${problems.join("\n")}`)

function scoreOne(t) {
  const s = byId.get(t.meta.scenario)
  if (!s) throw new Error(`unknown scenario ${t.meta.scenario}`)
  if (t.meta.business && !/^qa-[a-z0-9-]+$/.test(t.meta.business)) die(2, `Refusing: transcript business ${t.meta.business} is not a QA business (benchmarks never use real businesses)`)
  results.push(scoreTranscript(t, s, { fixture, registry }))
  Object.assign(uiResults, t.ui ?? {})
}

if (flags["self-test"]) {
  for (const s of scenarios) for (const v of ["en", "ar"]) scoreOne(buildReference(s, v, { fixture, registry }))
} else {
  if (!files.length) die(2, "usage: score.mjs --self-test | <transcript files or dirs> | --validate | --list | --capture-template ID")
  const expand = (p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).flatMap((f) => expand(path.join(p, f))) : /\.jsonl?$/.test(p) ? [p] : [])
  for (const p of files.flatMap(expand)) {
    let raw
    try {
      const text = fs.readFileSync(p, "utf8")
      raw = p.endsWith(".jsonl") ? { format: "anthropic", events: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) } : JSON.parse(text)
    } catch (e) { die(2, `${p}: ${e.message}`) }
    const defaults = Object.fromEntries(["client", "provenance", "scenario", "variant"].filter((k) => flags[k]).map((k) => [k, flags[k]]))
    try { scoreOne(normalize(raw, defaults)) } catch (e) { die(2, `${p}: ${e.message}`) }
  }
}

const report = {
  schema: "sedra-mcp-benchmark-report/1",
  catalogue: { scenarios: scenarios.length, domains: DOMAINS },
  mode: flags["self-test"] ? "self-test" : "transcripts",
  groups: aggregate(results, scenarios),
  results,
  ui: uiSummary(uiResults, loadUiChecklist()),
}
const md = markdown(report)
if (flags.out) { fs.writeFileSync(`${flags.out}.json`, JSON.stringify(report, null, 2) + "\n"); fs.writeFileSync(`${flags.out}.md`, md + "\n"); console.log(`wrote ${flags.out}.json and ${flags.out}.md`) }
else console.log(md)
const failed = results.filter((r) => !r.pass)
console.log(`${results.length - failed.length}/${results.length} transcripts passed${failed.length ? `; failed: ${failed.map((r) => `${r.scenario}(${r.variant})`).join(", ")}` : ""}`)
process.exit(failed.length ? 1 : 0)
