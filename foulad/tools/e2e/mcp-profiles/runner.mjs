#!/usr/bin/env node
/**
 * Executes the acceptance catalogue through the MCP gateway with a SCRIPTED client, and verifies every scenario against the
 * database and the audit log (lib/verify.mjs). No model is involved and no Claude or OpenAI API is called: this proves
 * SERVER behaviour only. Real ChatGPT and Claude acceptance is separate evidence (real-session.mjs, report.mjs --template).
 *
 *   node runner.mjs --stub [filters]                      # offline, in-process stand-in: catalogue/runner self-test (CI-safe)
 *   GATEWAY=http://localhost:8790 BASE_URL=http://localhost:9188 DEV_AUTH_SECRET=... ACC_DB_URL=postgres://...sedra_qa_run \
 *     node runner.mjs [filters]                           # against a LOCAL stack set up by fixtures.mjs
 * filters: --family a,b  --profile P1,P3  --id <substring>  --capability <substring>  --status ready (default)  --limit N
 * output:  --out report.json (default ./acc-run.json)  --dump-dir <dir> (tools/list of each profile, for explain-tools.mjs)
 * Result statuses: PASSED, FAILED, BLOCKED, NOT_APPLICABLE (a scenario that was not executed is UNTESTED in the report). The result file is
 * tier "offline" with --stub and tier "live" otherwise; the tiers are never merged (lib/score.mjs).
 * Exit codes: 0 no scenario failed, 1 a scenario failed, 2 refused to run, 3 nothing passed.
 */
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { DIR, loadProfiles, loadSnapshot } from "./lib/expected-tools.mjs"
import { runScenario } from "./lib/harness.mjs"
import { makeStub } from "./lib/stub.mjs"

const args = process.argv.slice(2)
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
const has = (k) => args.includes(`--${k}`)
const list = (k) => opt(k)?.split(",").filter(Boolean)

const catalogue = JSON.parse(fs.readFileSync(path.join(DIR, "catalogue.json"), "utf8"))
const snapshot = loadSnapshot()
const profilesJson = loadProfiles()
if (catalogue.registry_version !== snapshot.registry_version) { console.error("catalogue.json was built from another registry version: run build-catalogue.mjs"); process.exit(2) }

let env, label, provenance
if (has("stub")) {
  const stub = makeStub(snapshot, profilesJson)
  env = stub.env; label = "stub"; provenance = "stub (catalogue self-test; NOT evidence about the real server)"
} else {
  const { assertLocalTargets, coreClient, gatewayClient } = await import("../lib/mcp-client.mjs")
  const { installWriteGuard } = await import("../qa-allowlist.mjs")
  const { loadState } = await import("./lib/state.mjs")
  const { openDb } = await import("./lib/verify.mjs")
  const GW = (process.env.GATEWAY || "http://localhost:8790").replace(/\/$/, "")
  const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
  try { assertLocalTargets(GW, BASE) } catch (e) { console.error(e.message); process.exit(2) }
  installWriteGuard({ base: BASE, also: [GW] })
  const state = loadState()
  if (!state) { console.error("no fixture state: run fixtures.mjs setup first"); process.exit(2) }
  const gw = gatewayClient(GW)
  const core = coreClient(BASE)
  const cache = {}
  const session = async (pid) => {
    if (cache[pid]) return cache[pid]
    try { cache[pid] = { ok: true, session: await gw.session(state.profiles[pid].access_token) } } catch (e) { cache[pid] = { ok: false, error: String(e.message).slice(0, 120) } }
    return cache[pid]
  }
  env = { state, session, core, gw, GW, humans: state.people ?? {}, db: process.env.ACC_DB_URL ? openDb(process.env.ACC_DB_URL) : null, profiles: profilesJson.profiles, snapshot }
  label = "scripted"; provenance = "scripted runner against a local stack (server behaviour only; no model, no real ChatGPT or Claude)"
}
env.execId = crypto.randomBytes(4).toString("hex")

const f = { family: list("family"), profile: list("profile"), id: opt("id"), cap: opt("capability"), status: opt("status") ?? "all", limit: Number(opt("limit") ?? 0) }
let todo = catalogue.scenarios.filter((s) => (!f.family || f.family.includes(s.family)) && (!f.profile || f.profile.includes(s.profile)) && (!f.id || s.id.includes(f.id)) && (!f.cap || (s.capability ?? "").includes(f.cap)) && (f.status === "all" || s.status === f.status))
if (f.limit) todo = todo.slice(0, f.limit)

const results = []
const started = new Date().toISOString()
for (const s of todo) {
  const r = await runScenario(s, env)
  results.push(r)
  if (!has("quiet") && r.status !== "PASSED" && r.status !== "NOT_APPLICABLE") console.log(`${r.status.padEnd(8)} ${r.id}${r.problems?.length ? ": " + r.problems.slice(0, 2).join("; ") : r.note ? ": " + r.note : ""}`)
}
const summary = results.reduce((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {})
const report = { suite: "mcp-acceptance-profiles", tier: has("stub") ? "offline" : "live", client: label, provenance, registry_version: snapshot.registry_version, catalogue_scenarios: catalogue.scenarios.length, executed: results.length, started, finished: new Date().toISOString(), summary, results }
const out = opt("out") ?? "acc-run.json"
fs.writeFileSync(out, JSON.stringify(report, null, 1) + "\n")
if (opt("dump-dir")) {
  fs.mkdirSync(opt("dump-dir"), { recursive: true })
  for (const pid of Object.keys(profilesJson.profiles)) { const s = await env.session(pid); if (s?.ok) fs.writeFileSync(path.join(opt("dump-dir"), `server-tools-${pid}.json`), JSON.stringify((await s.session.list()).map((t) => t.name).sort(), null, 1)) }
}
console.log(`${label}: ${results.length} scenario(s): ${Object.entries(summary).map(([k, v]) => `${v} ${k}`).join(", ")}  -> ${out}`)
process.exit(summary.FAILED ? 1 : results.length && !summary.PASSED ? 3 : 0)
