// node --test: the catalogue, the stub runner, the verifier rules and the report. No stack, no database, no network.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { DIR, loadSnapshot, loadProfiles } from "./lib/expected-tools.mjs"
import { makeStub } from "./lib/stub.mjs"
import { runScenario, matchExpect, classify } from "./lib/harness.mjs"
import { scoreCatalogue, countByProfile, STATUSES } from "./lib/score.mjs"
import { synth, deriveAlt } from "./lib/synth.mjs"
import { assertScratchDb, diffSnapshots, evaluate, begin } from "./lib/verify.mjs"
import { resolveTemplate, UnresolvedError } from "./lib/state.mjs"

const cat = JSON.parse(fs.readFileSync(path.join(DIR, "catalogue.json"), "utf8"))
const snap = loadSnapshot()

test("catalogue.json is current (build-catalogue --check)", () => {
  execFileSync("node", [path.join(DIR, "build-catalogue.mjs"), "--check"], { stdio: "pipe" })
})

test("catalogue was built from this registry snapshot and names only synthetic businesses", () => {
  assert.equal(cat.registry_version, snap.registry_version)
  const text = JSON.stringify(cat)
  for (const real of ["foulad-store", "midad-store", "sedra-marketplace", "foulad-market", "noqat", "arab-backup", "qa-shop", "qa-market"]) assert.ok(!text.includes(`"${real}"`), `catalogue mentions ${real}`)
})

test("every scenario has the fields the owner asked for", () => {
  for (const s of cat.scenarios) {
    for (const k of ["id", "family", "profile", "status", "expected_db", "expected_audit"]) assert.ok(k in s, `${s.id} lacks ${k}`)
    if (s.status === "ready") assert.ok(s.steps?.length, `${s.id} has no steps`)
    if (s.capability) assert.ok(s.policy && "approval_policy" in s.policy, `${s.id} lacks policy`)
  }
  assert.equal(new Set(cat.scenarios.map((s) => s.id)).size, cat.scenarios.length, "duplicate scenario ids")
})

test("the stub run passes every ready scenario (catalogue, harness and verifier agree)", async () => {
  const stub = makeStub(snap, loadProfiles())
  stub.env.execId = "t1"
  const bad = []
  for (const s of cat.scenarios.filter((x) => x.status === "ready")) {
    const r = await runScenario(s, stub.env)
    if (r.status !== "PASSED") bad.push(`${s.id}: ${r.problems?.[0] ?? r.note}`)
  }
  assert.deepEqual(bad.slice(0, 10), [])
})

test("the verifier catches a lie: a tool that claims success while the data did not change", async () => {
  const stub = makeStub(snap, loadProfiles())
  stub.env.execId = "t2"
  const s = cat.scenarios.find((x) => x.family === "allowed" && x.status === "ready" && x.expected_db.mode === "changed_own_only")
  assert.ok(s)
  // sabotage: the "server" reports success but never changes anything
  const real = stub.env.ops.snapshot
  stub.env.ops.snapshot = (db, tid) => ({ tables: { sim: { count: 0, hash: "0" } }, covered: ["sim"] })
  const r = await runScenario(s, stub.env)
  stub.env.ops.snapshot = real
  assert.equal(r.status, "FAILED")
  assert.match(r.problems.join(" "), /identical|expected the profile business to change/)
})

test("the verifier catches an unexpected change after a denial and a change of the partner business", () => {
  const ops = { snapshot: () => ({ tables: {}, covered: [] }), approvals: () => [], audit: () => [], payments: () => ({}), now: () => "0", check: () => ({}) }
  const before = begin({}, { own: "a", partner: "b" }, ops)
  let n = 0
  ops.snapshot = (_d, id) => ({ tables: { t: { count: 1, hash: id === "a" ? "x" : String(n++ ? 1 : 2) } }, covered: ["t"] })
  const ev = evaluate({}, before, { expected_db: { mode: "no_change" }, expected_audit: [] }, { own: "a", partner: "b", actorId: "z" }, ops)
  assert.equal(ev.pass, false)
})

test("expected audit counts and the 'none' marker are enforced", () => {
  const ops = { snapshot: () => ({ tables: {}, covered: [] }), approvals: () => [], payments: () => ({}), now: () => "0", check: () => ({}), audit: () => [{ capability: "x.y", status: "denied", actor_type: "api_client", error: "forbidden", tenant_id: "", idempotency_key: "" }] }
  const before = begin({}, { own: "a", partner: "b" }, ops)
  const ok = evaluate({}, before, { expected_db: { mode: "no_change" }, expected_audit: [{ capability: "x.y", status: "denied", actor_type: "api_client", count: 1 }] }, { own: "a", partner: "b", actorId: "z" }, ops)
  assert.equal(ok.pass, true)
  const none = evaluate({}, before, { expected_db: { mode: "no_change" }, expected_audit: [{ status: "none" }] }, { own: "a", partner: "b", actorId: "z" }, ops)
  assert.equal(none.pass, false)
})

test("matchExpect and classify read results as the catalogue defines them", () => {
  assert.equal(matchExpect({ outcome: "denied", code: "forbidden" }, { outcome: "denied", error_any_of: ["forbidden", "not_found"] }), null)
  assert.match(matchExpect({ outcome: "allowed" }, { outcome: "denied" }), /expected denied/)
  assert.equal(classify({ status: 200, body: { ok: true, status: "pending_approval", approval_id: "a1" } }).outcome, "approval_created")
  assert.equal(classify({ status: 200, body: { ok: true, status: "replayed" } }).outcome, "idempotent_replay")
  assert.equal(classify({ status: 401, raw: {} }).outcome, "auth_failed")
})

test("the verifier talks only to a local scratch database", () => {
  assertScratchDb("postgres://u:p@localhost:5432/sedra_qa_run")
  assert.throws(() => assertScratchDb("postgres://u:p@db.example.com:5432/sedra_qa_run"))
  assert.throws(() => assertScratchDb("postgres://u:p@localhost:5432/medusa"))
  assert.throws(() => assertScratchDb("postgres://u:p@localhost:5432/sedra_qa_run; drop"))
})

test("templates resolve, pad and report every missing variable", () => {
  assert.deepEqual(resolveTemplate({ a: "x-{{run}}", b: { $pad: { item: "i", count: 2 } } }, { run: "r1" }), { a: "x-r1", b: ["i-0", "i-1"] })
  assert.throws(() => resolveTemplate("{{own.nope}} {{x.nope2}}", {}), (e) => e instanceof UnresolvedError && e.names.size === 2)
})

test("diffSnapshots lists changed tables", () => {
  assert.deepEqual(diffSnapshots({ tables: { a: { count: 1, hash: "h" } } }, { tables: { a: { count: 2, hash: "g" } } }).map((d) => d.table), ["a"])
})

test("report: the stub run is the OFFLINE tier only; the template carries the three evidence tiers", () => {
  const f = "/tmp/acc-test-run.json"
  fs.writeFileSync(f, JSON.stringify({ provenance: "stub (catalogue self-test; NOT evidence about the real server)", results: [{ id: "x", profile: "P1", status: "PASSED" }] }))
  const o = execFileSync("node", [path.join(DIR, "report.mjs"), "--offline", f], { encoding: "utf8" })
  assert.match(o, /OFFLINE validation/)
  assert.match(o, /LIVE server testing/)
  assert.match(o, /REAL CLIENT acceptance: ChatGPT/)
  assert.throws(() => execFileSync("node", [path.join(DIR, "report.mjs"), "--live", f], { stdio: "pipe" }), /stub/)
  const t = execFileSync("node", [path.join(DIR, "report.mjs"), "--template"], { encoding: "utf8" })
  assert.match(t, /PASSED, FAILED, BLOCKED, UNTESTED, NOT_APPLICABLE/)
  assert.match(t, /REAL CLIENT acceptance: Claude/)
  fs.rmSync(f, { force: true })
})

test("no scenario is pending: every scenario is ready, blocked (with a reason and an unblock step) or genuinely not applicable (with a substitute)", () => {
  for (const s of cat.scenarios) {
    assert.ok(["ready", "blocked", "not_applicable"].includes(s.status), `${s.id} has status ${s.status}`)
    if (s.status === "blocked") { assert.ok(s.blocked?.kind && s.blocked.reason && s.blocked.unblock, `${s.id} blocked without kind, reason and unblock`); assert.notEqual(s.tiers.live, "NOT_APPLICABLE") }
    if (s.status === "not_applicable") { assert.ok(s.reason && s.evidence_substitute, `${s.id} n/a without reason and substitute`); assert.equal(s.tiers.live, "NOT_APPLICABLE") }
    assert.ok(s.tiers && "offline" in s.tiers && "live" in s.tiers && s.tiers.real_client, `${s.id} lacks tiers`)
  }
  assert.ok(!JSON.stringify(cat).includes("pending_input"))
})

test("a feature that is off, a provider or other work missing is BLOCKED, never not applicable, unless the owner excluded it", () => {
  const ex = JSON.parse(fs.readFileSync(path.join(DIR, "owner-exclusions.json"), "utf8"))
  assert.deepEqual(ex.applied, [])
  for (const s of cat.scenarios.filter((x) => x.status === "not_applicable")) assert.ok(!/feature|flag|provider|erp|accounting/i.test(s.reason), `${s.id}: ${s.reason}`)
  for (const cap of ["accounting.setup_configure", "domains.check", "media.import_url"]) assert.ok(cat.scenarios.some((s) => s.capability === cap && s.family === "allowed" && s.status === "blocked"), cap)
})

test("tiers are scored separately: a stub pass never becomes a live or real-client pass; a real pass needs an evidence row", () => {
  const stub = makeStub(snap, loadProfiles())
  const one = cat.scenarios.find((s) => s.status === "ready" && s.tiers.real_client.required)
  const src = { offline: { results: [{ id: one.id, status: "PASSED" }] }, chatgpt: { results: [{ id: one.id, status: "PASSED" }] } }
  const rows = scoreCatalogue(cat, src, { chatgpt: new Map(), claude: new Map() })
  const r = rows.find((x) => x.id === one.id)
  assert.equal(r.tiers.offline, "PASSED")
  assert.equal(r.tiers.live, "UNTESTED")
  assert.equal(r.tiers.chatgpt, "UNTESTED", "verifier pass without evidence")
  const rows2 = scoreCatalogue(cat, src, { chatgpt: new Map([[one.id, { transcript_file: "t.txt" }]]), claude: new Map() })
  assert.equal(rows2.find((x) => x.id === one.id).tiers.chatgpt, "PASSED")
  assert.equal(rows2.find((x) => x.id === one.id).tiers.claude, "UNTESTED")
  const c = countByProfile(rows, "offline")
  assert.equal(Object.values(c).reduce((n, p) => n + STATUSES.reduce((m, s) => m + p[s], 0), 0), cat.scenarios.length)
  assert.ok(stub)
})

test("synth builds valid minimal values and an alternative payload that differs", () => {
  const schema = { type: "object", properties: { id: { type: "string" }, note: { type: "string", maxLength: 50 }, kind: { type: "string", enum: ["a", "b"] }, n: { type: "integer", minimum: 3 } }, required: ["id", "kind", "n"] }
  const v = synth(schema)
  assert.equal(v.kind, "a"); assert.equal(v.n, 3)
  const alt = deriveAlt(v, schema)
  assert.ok(alt && JSON.stringify(alt) !== JSON.stringify(v))
  assert.equal(alt.kind, "a", "an enumeration is never altered")
})

test("every fixture variable a ready scenario uses is produced by the seed plan (or is a proposal-only stand-in)", async () => {
  const { PLAN, PROPOSAL_ONLY_FALLBACKS } = await import("./seed-plan.mjs")
  const produced = new Set(Object.keys(PROPOSAL_ONLY_FALLBACKS).concat(["customer_email", "customer_phone"]))
  for (const e of PLAN) for (const sfxCopy of e.copies) for (const st of e.steps) {
    for (const k of Object.keys(st.capture ?? {})) produced.add(k.replace("{sfx}", sfxCopy))
    for (const k of Object.keys(st.set ?? {})) produced.add(k)
  }
  const used = new Set()
  for (const s of cat.scenarios.filter((x) => x.status === "ready")) for (const m of JSON.stringify(s).matchAll(/\{\{own\.([a-z0-9_#]+)\}\}/g)) used.add(m[1])
  const missing = [...used].filter((v) => !produced.has(v))
  assert.deepEqual(missing, [])
})

test("the shared-business mode refuses real and non-permanent businesses", () => {
  assert.throws(() => execFileSync("node", [path.join(DIR, "fixtures.mjs"), "setup", "--business", "foulad-store", "--partner", "qa-market"], { stdio: "pipe", env: { ...process.env, GATEWAY: "http://localhost:8790", BASE_URL: "http://localhost:9000" } }), /refusing/)
})

test("the acceptance package and the runbook tables are current, and the package holds no secret", () => {
  execFileSync("node", [path.join(DIR, "build-package.mjs"), "--check"], { stdio: "pipe" })
  execFileSync("node", [path.join(DIR, "runbook.mjs"), "--check"], { stdio: "pipe" })
  const zipPath = path.resolve(DIR, "../../../docs/mcp-acceptance-package/sedra-mcp-acceptance-package.zip")
  return import("./lib/zip.mjs").then(({ unzip }) => {
    const files = unzip(fs.readFileSync(zipPath))
    for (const need of ["OWNER-INSTRUCTIONS.md", "OWNER-INSTRUCTIONS.ar.md", "prompts.en.csv", "prompts.ar.csv", "benchmark-prompts.csv", "evidence/evidence-template.csv", "scorer/report.mjs", "MANIFEST.json"]) assert.ok(files.has(need), need)
    for (const [name, data] of files) assert.ok(!/(eyJ[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|Bearer [A-Za-z0-9._-]{20,}|DEV_AUTH_SECRET=\S+)/.test(data.toString()), `secret-like text in ${name}`)
    const en = files.get("prompts.en.csv").toString().trim().split("\n").length - 1
    assert.ok(en >= 111)
    assert.ok(/[\u0600-\u06ff]/.test(files.get("prompts.ar.csv").toString()))
  })
})
