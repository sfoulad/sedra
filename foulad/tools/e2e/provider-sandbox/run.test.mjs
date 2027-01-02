// Offline: node --test provider-sandbox/run.test.mjs (from foulad/tools/e2e). No network, no secrets, no provider contact.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import { spawnSync } from "node:child_process"
import { AREAS, SCENARIOS, resolve } from "./scenarios.mjs"
import { LIFECYCLES, NEED_REASONS, PROVIDER_SPECS } from "./providers.mjs"
import { PROVIDERS } from "./guard.mjs"
import { buildPlan, main, parseStandinOutput, standinResult, assertNoSecrets, summariseSuites } from "./run.mjs"

const SENTINEL_SECRET = "sk" + "_test_" + "SENTINEL0123456789"
const SENTINEL_PASS = ["Sentinel", "Password", "9f8e7d6c"].join("-")
const SENTINEL_RESOURCE = ["sentinel", "resource", "value", "01"].join("-")
const SENTINEL_PUB = "pk" + "_test_" + ["SENTINEL", "PUB", "0123"].join("")
const sandboxEnv = () => ({
  PATH: process.env.PATH, SEDRA_SANDBOX_ACCOUNT_MODE: "sandbox", SEDRA_SANDBOX_MERCHANTS: "qa-shop", SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "qa-shop",
  SANDBOX_TAP_SECRET_KEY: SENTINEL_SECRET, SANDBOX_TAP_PUBLISHABLE_KEY: SENTINEL_PUB,
  SANDBOX_CREDIMAX_MERCHANT_ID: "TESTSENTINEL01", SANDBOX_CREDIMAX_API_PASSWORD: SENTINEL_PASS,
  SANDBOX_BENEFIT_TRANPORTAL_ID: "sentinelid01", SANDBOX_BENEFIT_TRANPORTAL_PASSWORD: SENTINEL_PASS + "-b", SANDBOX_BENEFIT_RESOURCE_KEY: SENTINEL_RESOURCE,
})
/** Runs main() capturing everything written to the console. */
async function capture(argv, env, opts) {
  const out = []
  const l = console.log, e = console.error
  console.log = (...a) => out.push(a.join(" ")); console.error = (...a) => out.push(a.join(" "))
  try { const code = await main(argv, env, opts); return { code, text: out.join("\n") } } finally { console.log = l; console.error = e }
}

test("plan mode makes no network call of any kind", async () => {
  const calls = []
  const thrower = (name) => (...a) => { calls.push(name); throw new Error(`unexpected ${name}`) }
  const saved = { fetch: globalThis.fetch, h: http.request, hs: https.request, hg: http.get, c: net.connect, cc: net.createConnection, s: net.Socket.prototype.connect }
  globalThis.fetch = thrower("fetch"); http.request = thrower("http.request"); https.request = thrower("https.request"); http.get = thrower("http.get")
  net.connect = thrower("net.connect"); net.createConnection = thrower("net.createConnection"); net.Socket.prototype.connect = thrower("socket.connect")
  try {
    const r = await capture(["--mode=plan"], { PATH: process.env.PATH })
    assert.equal(r.code, 0)
    assert.match(r.text, /PLAN tap auth\.single_step_purchase: planned/)
  } finally { Object.assign(globalThis, { fetch: saved.fetch }); http.request = saved.h; https.request = saved.hs; http.get = saved.hg; net.connect = saved.c; net.createConnection = saved.cc; net.Socket.prototype.connect = saved.s }
  assert.deepEqual(calls, [])
})

test("plan mode with provider credentials present still contacts nothing and does not read them into evidence", async () => {
  const fetched = []
  const real = globalThis.fetch
  globalThis.fetch = async (u) => { fetched.push(String(u)); return new Response("{}") }
  try {
    const r = await capture(["--mode=plan"], sandboxEnv())
    assert.equal(r.code, 0)
  } finally { globalThis.fetch = real }
  assert.deepEqual(fetched, [])
})

test("no credential value reaches stdout, stderr or the evidence file (provider preflight and refusals)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-"))
  try {
    const out = path.join(dir, "ev.json")
    const ok = await capture(["--mode=provider", `--out=${out}`], sandboxEnv())
    assert.equal(ok.code, 0, ok.text)
    const evidence = fs.readFileSync(out, "utf8")
    for (const v of [SENTINEL_SECRET, SENTINEL_PASS, SENTINEL_RESOURCE, SENTINEL_PUB]) {
      assert.equal(ok.text.includes(v), false, "stdout/stderr")
      assert.equal(evidence.includes(v), false, "evidence")
    }
    const ev = JSON.parse(evidence)
    assert.equal(ev.target, "provider-sandbox")
    assert.equal(ev.provider_contacted, false)
    assert.equal(ev.credentials_present.SANDBOX_TAP_SECRET_KEY, true)
    assert.equal(ev.totals.passed, 0, "a preflight never reports a pass")
    // Refusal path: a live-prefixed key that also holds a sentinel must not be echoed.
    const bad = await capture(["--mode=provider"], { ...sandboxEnv(), SANDBOX_TAP_SECRET_KEY: "sk" + "_live_" + ["SENTINEL", "0123456789"].join("") })
    assert.equal(bad.code, 2)
    assert.equal(bad.text.includes("SENTINEL0123456789"), false)
    assert.match(bad.text, /REFUSED live_key_prefix: SANDBOX_TAP_SECRET_KEY/)
    assert.throws(() => assertNoSecrets(JSON.stringify({ x: SENTINEL_PASS }), sandboxEnv()), /secret material/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test("provider mode is refused in CI without contacting anything", async () => {
  const r = await capture(["--mode=provider"], { ...sandboxEnv(), CI: "true" })
  assert.equal(r.code, 2)
  assert.match(r.text, /REFUSED ci_forbidden/)
})

test("a non-allowlisted backend, missing marker, or real merchant stops the runner with exit 2", async () => {
  assert.equal((await capture(["--mode=standin"], { ...sandboxEnv(), SEDRA_SANDBOX_BACKEND_URL: "https://api.sedra.one" })).code, 2)
  assert.equal((await capture(["--mode=standin"], { ...sandboxEnv(), SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "" })).code, 2)
  assert.equal((await capture(["--mode=standin"], { ...sandboxEnv(), SEDRA_SANDBOX_MERCHANTS: "foulad-store", SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "foulad-store" })).code, 2)
  assert.equal((await capture(["--mode=bogus"], {})).code, 2)
})

test("every one of the eight owner areas has at least one scenario", () => {
  assert.equal(AREAS.length, 8)
  for (const a of AREAS) assert.ok(SCENARIOS.some((s) => s.area === a), a)
  for (const s of SCENARIOS) assert.ok(AREAS.includes(s.area) && s.steps.length && s.title && s.lifecycles.every((l) => l in LIFECYCLES), s.id)
  assert.equal(new Set(SCENARIOS.map((s) => s.id)).size, SCENARIOS.length)
})

test("every scenario and provider pair resolves to run or skip, and every skip has a non-empty reason", () => {
  const plan = buildPlan()
  assert.equal(plan.length, SCENARIOS.length * PROVIDERS.length)
  for (const e of plan) {
    assert.ok(e.decision === "run" || e.decision === "skip", `${e.scenario} ${e.provider}`)
    if (e.decision === "skip") assert.ok(typeof e.reason === "string" && e.reason.length > 10, `${e.scenario} ${e.provider}`)
    else assert.equal(e.reason, null)
  }
  for (const n of SCENARIOS.flatMap((s) => s.needs)) assert.ok(n in NEED_REASONS, `need ${n} has a reason`)
})

test("single-step providers skip authorise-then-capture scenarios and run the single-step ones", () => {
  const plan = buildPlan()
  for (const p of PROVIDERS) {
    assert.equal(PROVIDER_SPECS[p].lifecycle, "single_step")
    const a = plan.find((e) => e.provider === p && e.scenario === "auth.authorise_then_capture")
    assert.equal(a.decision, "skip")
    assert.match(a.reason, /single_step/)
    assert.equal(plan.find((e) => e.provider === p && e.scenario === "auth.single_step_purchase").decision, "run")
  }
})

test("a provider with an authorise-then-capture lifecycle runs those scenarios and skips the single-step one", () => {
  const spec = { lifecycle: "authorise_capture", capabilities: ["status_lookup", "authorise_capture_api", "refund_api", "refund_lookup"] }
  const get = (id) => resolve(SCENARIOS.find((s) => s.id === id), "hypothetical", spec, { lifecycles: LIFECYCLES, needs: NEED_REASONS })
  assert.equal(get("auth.authorise_then_capture").status, "run")
  assert.equal(get("auth.void_uncaptured").status, "run")
  assert.equal(get("auth.single_step_purchase").status, "skip")
  assert.match(get("auth.single_step_purchase").reason, /authorise_capture/)
})

test("capabilities the adapters lack are skipped with their reason: BENEFIT refunds and webhooks, all fees and settlements", () => {
  const plan = buildPlan()
  const get = (p, id) => plan.find((e) => e.provider === p && e.scenario === id)
  assert.equal(get("benefit", "refund.approved_partial").decision, "skip")
  assert.match(get("benefit", "refund.approved_partial").reason, /refund_api/)
  assert.equal(get("benefit", "webhook.bad_signature_rejected").decision, "skip")
  assert.equal(get("tap", "webhook.bad_signature_rejected").decision, "run")
  assert.equal(get("credimax", "webhook.bad_signature_rejected").decision, "run")
  for (const p of PROVIDERS) for (const id of ["fees.provider_fee_recorded", "settlement.report_matches_captures", "webhook.provider_delivery", "reversal.provider_side_visible", "vat.captured_order_ledger"]) assert.equal(get(p, id).decision, "skip", `${p} ${id}`)
  for (const p of PROVIDERS) assert.equal(get(p, "uncertain.unrecognised_status_pending").decision, "run", p) // every adapter holds an unrecognised status as pending
})

test("scenarios that need the payment capture choke point are marked conditional, never claimed as covered", () => {
  const conditional = buildPlan().filter((e) => e.conditional_on)
  assert.ok(conditional.length > 0)
  for (const e of conditional) { assert.equal(e.conditional_on, "pr_429"); assert.match(e.note, /#429/); assert.equal(e.standin_checks, 0) }
})

test("stand-in output maps to scenario results: pass, fail and not-covered are kept apart", () => {
  const text = [
    "Gateway sandbox acceptance against http://localhost:9000",
    "  ok   credimax: declined payment never completes the order",
    "  ok   credimax: success completes only after the provider confirms; amount must match",
    "  FAIL credimax: cancelled payment never completes the order: boom",
    "ok   tap sandbox account: live keys refused, connect, verify with the provider, enable",
  ].join("\n")
  const checks = parseStandinOutput(text)
  assert.equal(checks.length, 4)
  const s = (id) => SCENARIOS.find((x) => x.id === id)
  assert.equal(standinResult(s("fail.declined"), "credimax", checks).status, "passed")
  assert.equal(standinResult(s("fail.cancelled"), "credimax", checks).status, "failed")
  assert.equal(standinResult(s("fail.abandoned_expired"), "credimax", checks).status, "skipped") // not observed
  assert.equal(standinResult(s("dup.concurrent_capture"), "credimax", checks).status, "skipped") // no stand-in check
  // Results carry fixed wording only: a failure message from the suite is never copied into evidence.
  assert.equal(JSON.stringify(standinResult(s("fail.cancelled"), "credimax", checks)).includes("boom"), false)
})

test("the eight areas and their targets are reported in the evidence, labelled plan", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-"))
  try {
    const out = path.join(dir, "plan.json")
    assert.equal((await capture(["--mode=plan", `--out=${out}`], { PATH: process.env.PATH })).code, 0)
    const ev = JSON.parse(fs.readFileSync(out, "utf8"))
    assert.equal(ev.target, "plan")
    assert.equal(ev.schema, "provider-sandbox-evidence/1")
    assert.deepEqual(Object.keys(ev.areas), [...AREAS])
    assert.ok(Object.values(ev.areas).every((n) => n > 0))
    assert.equal(ev.totals.passed, 0)
    assert.equal(ev.totals.scenarios, SCENARIOS.length * PROVIDERS.length)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test("the command line in plan mode exits 0 with no environment at all", () => {
  const r = spawnSync(process.execPath, [new URL("./run.mjs", import.meta.url).pathname], { encoding: "utf8", env: { PATH: process.env.PATH } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /"target":"plan"/)
})

test("the two existing acceptance scripts keep their local-only restriction", () => {
  const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..")
  for (const f of ["gateways-acceptance.mjs", "gateways-sandbox-acceptance.mjs"]) {
    const t = fs.readFileSync(path.join(dir, f), "utf8")
    assert.match(t, /\^http:\\\/\\\/\(localhost\|127\\\.0\\\.0\\\.1\|\\\[::1\\\]\)/, f)
    assert.match(t, /process\.exit\(2\)/, f)
  }
})

const standinEnv = () => ({ ...sandboxEnv(), SEDRA_SANDBOX_BACKEND_URL: "http://localhost:9100" })
const okLine = (n) => ({ ok: true, name: n })
const goodSuites = () => [
  { script: "gateways-acceptance.mjs", status: 0, error: null, checks: [okLine("tap sandbox account: live keys refused, connect, verify with the provider, enable")] },
  { script: "gateways-sandbox-acceptance.mjs", status: 0, error: null, checks: [okLine("credimax: declined payment never completes the order"), okLine("cleanup: sandbox accounts removed")] },
]

test("stand-in mode: passing suites pass their scenarios, evidence lists suites and records qa-shop as the merchant that ran", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-"))
  try {
    const out = path.join(dir, "s.json")
    const r = await capture(["--mode=standin", `--out=${out}`], { ...standinEnv(), SEDRA_SANDBOX_MERCHANTS: "qa-shop,qa-market", SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "qa-shop,qa-market" }, { suiteRunner: () => goodSuites() })
    assert.equal(r.code, 0, r.text)
    const ev = JSON.parse(fs.readFileSync(out, "utf8"))
    assert.equal(ev.target, "local-standin")
    assert.deepEqual(ev.merchants, ["qa-shop"])
    assert.deepEqual(ev.merchants_requested, ["qa-shop", "qa-market"])
    assert.equal(ev.suites.rows.length, 2)
    assert.ok(ev.results.some((x) => x.scenario === "fail.declined" && x.provider === "credimax" && x.status === "passed"))
    assert.ok(ev.results.every((x) => x.provider !== "benefit" || x.scenario !== "fail.cancelled" || x.status === "skipped"))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test("stand-in mode exits non-zero when a suite fails to start, exits non-zero, times out, prints nothing or has an unmapped failure", async () => {
  const bad = {
    "non-zero exit": (s) => { s[0].status = 1 },
    "spawn error": (s) => { s[1].status = null; s[1].error = "ENOENT" },
    "timeout": (s) => { s[1].status = null; s[1].error = "ETIMEDOUT" },
    "no checks parsed": (s) => { s[0].checks = [] },
    "unmapped failure": (s) => { s[1].checks.push({ ok: false, name: "cleanup: sandbox accounts removed: boom" }) },
  }
  for (const [label, mutate] of Object.entries(bad)) {
    const suites = goodSuites(); mutate(suites)
    assert.equal((await capture(["--mode=standin"], standinEnv(), { suiteRunner: () => suites })).code, 1, label)
  }
  assert.equal(summariseSuites(goodSuites()).failed, false)
})

test("a failing mapped stand-in check fails the scenario and the run", async () => {
  const suites = goodSuites(); suites[1].checks[0] = { ok: false, name: "credimax: declined payment never completes the order: boom" }
  const r = await capture(["--mode=standin"], standinEnv(), { suiteRunner: () => suites })
  assert.equal(r.code, 1)
  assert.match(r.text, /STANDIN credimax fail\.declined: failed/)
})

test("mappings claim only what the stand-in checks exercise", () => {
  const s = (id) => SCENARIOS.find((x) => x.id === id)
  assert.deepEqual(s("fail.cancelled").standin.benefit, [])
  assert.deepEqual(s("fail.abandoned_expired").standin.benefit, [])
  assert.deepEqual(s("recovery.shopper_never_returns").standin.tap, [])
  assert.deepEqual(s("recovery.shopper_never_returns").standin.credimax, [])
  assert.equal(s("iso.live_refused").steps.length, 1)
})
