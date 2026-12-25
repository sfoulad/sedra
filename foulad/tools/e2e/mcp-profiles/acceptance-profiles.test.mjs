// node --test: the catalogue, the stub runner, the verifier rules and the report. No stack, no database, no network.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { DIR, loadSnapshot, loadProfiles } from "./lib/expected-tools.mjs"
import { makeStub } from "./lib/stub.mjs"
import { runScenario, matchExpect, classify } from "./lib/harness.mjs"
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
    if (r.status !== "pass") bad.push(`${s.id}: ${r.problems?.[0] ?? r.note}`)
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
  assert.equal(r.status, "fail")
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

test("report: stub run is flagged as not evidence; template carries the evidence labels", () => {
  const f = "/tmp/acc-test-run.json"
  fs.writeFileSync(f, JSON.stringify({ provenance: "stub (catalogue self-test; NOT evidence about the real server)", results: [{ id: "x", profile: "P1", status: "pass" }] }))
  const o = execFileSync("node", [path.join(DIR, "report.mjs"), "--scripted", f], { encoding: "utf8" })
  assert.match(o, /STUB self-test/)
  const t = execFileSync("node", [path.join(DIR, "report.mjs"), "--template"], { encoding: "utf8" })
  assert.match(t, /SCRIPTED \(server behaviour only/)
  assert.match(t, /REAL CLIENT: ChatGPT/)
  fs.rmSync(f, { force: true })
})
