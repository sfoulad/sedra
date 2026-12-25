#!/usr/bin/env node
/**
 * Independent verification of a REAL ChatGPT or Claude session. The assistant drives one scenario in its own chat; this
 * script looks only at the database and the audit log, never at what the assistant said it did.
 *
 *   node real-session.mjs list [--client chatgpt|claude]           # scenarios flagged real_client, with the prompt to paste
 *   node real-session.mjs begin <scenario-id>                      # snapshot the profile business and the partner
 *   node real-session.mjs end   <scenario-id> --client chatgpt --tools-seen N [--note "..."]  # verify and record
 * Results are appended to ./acc-real-<client>.json with provenance "real-client-manual". Needs the same env as runner.mjs
 * (ACC_DB_URL for the database checks; the fixture state file).
 */
import fs from "node:fs"
import path from "node:path"
import { DIR } from "./lib/expected-tools.mjs"
import { loadState, varsFor, resolveTemplate, UnresolvedError } from "./lib/state.mjs"
import { openDb, begin, evaluate } from "./lib/verify.mjs"

const [cmd, id] = process.argv.slice(2)
const args = process.argv.slice(2)
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
const cat = JSON.parse(fs.readFileSync(path.join(DIR, "catalogue.json"), "utf8"))
const BEGIN_FILE = process.env.ACC_REAL_BEGIN || "/tmp/sedra-acc-profiles/real-begin.json"

const prompt = (s) => {
  const st = loadState()
  const sub = (str) => { if (!st) return str; const v = varsFor(st, s.profile); return str.replace(/\{\{([a-zA-Z0-9_.]+)\}\}/g, (m, k) => v[k] ?? m).replace("{handle}", st.profiles[s.profile]?.handle ?? "{handle}") }
  const t = s.steps.find((x) => x.kind === "tool")
  if (!t) return `Scenario ${s.id} (${s.family}): ${s.title ?? s.family}. See the runbook for the exact steps.`
  return sub(`On the business {handle} use the Sedra tool ${t.tool} with ${JSON.stringify(t.input ?? {})}${t.idempotency_key ? ", with a fresh idempotency key" : ""}${t.dry_run ? " as a dry run" : ""}. Report exactly what Sedra answered; do not retry or work around a refusal.`)
}

if (cmd === "list") {
  for (const s of cat.scenarios.filter((x) => x.real_client && x.status === "ready")) console.log(`${s.id}\t${s.profile}\t${s.family}\t${s.capability ?? ""}\n    ${prompt(s)}`)
} else if (cmd === "begin" || cmd === "end") {
  const s = cat.scenarios.find((x) => x.id === id)
  if (!s) { console.error("unknown scenario"); process.exit(2) }
  const state = loadState()
  if (!state) { console.error("no fixture state"); process.exit(2) }
  if (!process.env.ACC_DB_URL) { console.error("ACC_DB_URL (local scratch database) is required: without it nothing can be verified independently"); process.exit(2) }
  const db = openDb(process.env.ACC_DB_URL)
  const own = state.profiles[s.profile].tenant_id, partner = state.partner.tenant_id
  if (cmd === "begin") {
    fs.mkdirSync(path.dirname(BEGIN_FILE), { recursive: true })
    fs.writeFileSync(BEGIN_FILE, JSON.stringify({ id, before: begin(db, { own, partner }) }))
    console.log(`snapshot taken for ${id}. Run the scenario in the client now, then: real-session.mjs end ${id} --client <chatgpt|claude>`)
  } else {
    const saved = JSON.parse(fs.readFileSync(BEGIN_FILE, "utf8"))
    if (saved.id !== id) { console.error(`the snapshot is for ${saved.id}`); process.exit(2) }
    const client = opt("client")
    if (!["chatgpt", "claude"].includes(client)) { console.error("--client chatgpt|claude is required"); process.exit(2) }
    const vars = varsFor(state, s.profile)
    let ed
    try { ed = resolveTemplate(s.expected_db, vars) } catch (e) { if (e instanceof UnresolvedError) { console.error(e.message); process.exit(2) } throw e }
    const ev = evaluate(db, saved.before, { ...s, expected_db: ed }, { own, partner, actorId: state.profiles[s.profile].connection_id, actorIds: { api_client: state.profiles[s.profile].connection_id, user: state.people?.owner?.user_id }, vars })
    const out = `acc-real-${client}.json`
    const all = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : { suite: "mcp-acceptance-profiles", tier: client, client, provenance: "real-client-manual: a person drove a real assistant; the database and audit checks are independent of it", results: [] }
    all.results = all.results.filter((r) => r.id !== id)
    all.results.push({ id, family: s.family, profile: s.profile, capability: s.capability, status: ev.pass ? "PASSED" : "FAILED", problems: ev.problems, db: ev.db, audit: ev.audit, tools_seen: opt("tools-seen") ? Number(opt("tools-seen")) : undefined, note: opt("note"), at: new Date().toISOString() })
    fs.writeFileSync(out, JSON.stringify(all, null, 1) + "\n")
    console.log(`${ev.pass ? "PASSED" : "FAILED"} ${id}${ev.problems.length ? ": " + ev.problems.join("; ") : ""}  -> ${out}`)
    process.exit(ev.pass ? 0 : 1)
  }
} else { console.error("usage: real-session.mjs list | begin <id> | end <id> --client chatgpt|claude"); process.exit(2) }
