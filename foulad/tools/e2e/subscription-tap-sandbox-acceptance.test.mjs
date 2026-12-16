// Offline: node --test subscription-tap-sandbox-acceptance.test.mjs (from foulad/tools/e2e). No network, no secrets.
import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"

const script = new URL("./subscription-tap-sandbox-acceptance.mjs", import.meta.url).pathname
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } })

test("--dry-run lists every step a-k, touches nothing and exits 0 without any env", () => {
  const r = run("--dry-run")
  assert.equal(r.status, 0, r.stderr)
  for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]) assert.match(r.stdout, new RegExp(`DRY-RUN ${id} `))
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").pop()).tenant, "qa-shop")
})

test("--steps selects and orders steps; an unknown step is refused", () => {
  const r = run("--dry-run", "--steps=b,a")
  const out = JSON.parse(r.stdout.trim().split("\n").pop())
  assert.deepEqual(out.steps, ["a", "b"])
  assert.equal(run("--dry-run", "--steps=z").status, 2)
})

test("a real run refuses without TARGET_URL, and never on a business other than qa-shop", () => {
  assert.equal(run().status, 2)
  const r = spawnSync(process.execPath, [script], { encoding: "utf8", env: { PATH: process.env.PATH, SEDRA_BILLING_TAP_MODE: "sandbox", TARGET_URL: "http://localhost:9", TENANT: "foulad-store", DEV_AUTH_SECRET: "x", QA_EMAIL: "qa-sedra-suite-x@example.com" } })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /qa-shop fixture only/)
})

test("the script names no real business and holds no secret-shaped value", () => {
  const src = fs.readFileSync(script, "utf8")
  assert.doesNotMatch(src, /sk_(test|live)_[A-Za-z0-9]{8,}|pk_(test|live)_[A-Za-z0-9]{8,}/)
  assert.doesNotMatch(src, /["'`](foulad-store|midad-store|foulad-market)["'`]/)
})

test("the order puts the idempotency and chargeback evidence last and --steps=f,j keeps the refund before its probe", () => {
  const all = JSON.parse(run("--dry-run").stdout.trim().split("\n").pop()).steps
  assert.deepEqual(all, ["a", "c", "d", "b", "f", "g", "h", "e", "i", "j", "k"])
  assert.deepEqual(JSON.parse(run("--dry-run", "--steps=j,f").stdout.trim().split("\n").pop()).steps, ["f", "j"])
})

test("the script never names a Tap URL, a key variable value or a card number", () => {
  const src = fs.readFileSync(script, "utf8")
  assert.doesNotMatch(src, /api\.tap\.company/)
  assert.doesNotMatch(src, /\b\d{13,19}\b/)
  assert.match(src, /subscription-tap-sandbox-summary-/)
})

test("a real run refuses unless SEDRA_BILLING_TAP_MODE=sandbox, before any request, and never prints a key", () => {
  for (const mode of [undefined, "live", "LIVE", "", "Sandbox "]) {
    const env = { PATH: process.env.PATH, TARGET_URL: "http://127.0.0.1:9", DEV_AUTH_SECRET: "x", QA_EMAIL: "qa-sedra-suite-x@example.com", SEDRA_BILLING_TAP_SECRET_KEY: "sk_test_" + "z".repeat(24), ...(mode === undefined ? {} : { SEDRA_BILLING_TAP_MODE: mode }) }
    const r = spawnSync(process.execPath, [script, "--steps=j"], { encoding: "utf8", env })
    assert.equal(r.status, 2, `mode ${JSON.stringify(mode)}`)
    assert.match(r.stderr, /SEDRA_BILLING_TAP_MODE=sandbox/)
    assert.doesNotMatch(r.stdout + r.stderr, /sk_test_|zzzz/)
  }
})

/** A local stand-in for the backend under test: sign-in, the sandbox gate and the QA idempotency probe. Records every request path. */
async function standIn(probe) {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${body}`)
      const send = (j, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(j)) }
      if (req.url === "/sedra/app/auth/dev") return send({ access_token: "tok_standin" })
      if (req.method === "GET" && req.url.endsWith("/subscription")) return send({ charging_live: false, mode: "sandbox", available_providers: [{ id: "tap", live: false, available: true }] })
      if (req.url.endsWith("/subscription/qa/idempotency-probe")) return send(probe(JSON.parse(body || "{}")))
      send({}, 404)
    })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() }
}
const runAsync = (args, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...env } })
  let out = "", err = ""
  child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d))
  child.on("close", (code) => resolve({ code, out, err }))
})
const base = (url, dir) => ({ SEDRA_BILLING_TAP_MODE: "sandbox", TARGET_URL: url, DEV_AUTH_SECRET: "standin", QA_EMAIL: "qa-sedra-suite-x@example.com", EVIDENCE_DIR: dir, SEDRA_BILLING_TAP_SECRET_KEY: "sk_test_" + "q".repeat(24) })

test("step j records same_id for the duplicated charge and the duplicated refund when Tap honours the reference", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subj-"))
  const s = await standIn(() => ({ charge: { first: "chg_1", second: "chg_1", same: true, verdict: "same_id" }, refund: { ours: "re_1", tap_returned: "re_1", same: true, verdict: "same_id" } }))
  try {
    // Step f would set the refund id; with only j the refund half is not exercised, so the stand-in is asked with no refund_id and still answers a refund.
    const r = await runAsync(["--steps=j"], base(s.url, dir))
    assert.equal(r.code, 0, r.out + r.err)
    assert.match(r.out, /PASS j: Tap returns the SAME charge id/)
    assert.match(r.out, /PASS j: Tap returns the SAME refund id/)
    assert.match(r.out, /duplicated charge request, Tap returned same_id/)
    assert.match(r.out, /duplicated refund request, Tap returned same_id/)
    const summary = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.includes("summary"))), "utf8"))
    assert.deepEqual(summary.evidence.idempotency_verdicts, { charge: "same_id", refund: "same_id" })
    assert.doesNotMatch(r.out + r.err + JSON.stringify(summary), /sk_test_|qqqq|standin/)
  } finally { s.close() }
})

test("step j FAILS and records new_id when Tap creates another charge or refund for the same reference", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subj-"))
  const s = await standIn(() => ({ charge: { first: "chg_1", second: "chg_2", same: false, verdict: "new_id" }, refund: { ours: "re_1", tap_returned: "re_2", same: false, verdict: "new_id" } }))
  try {
    const r = await runAsync(["--steps=j"], base(s.url, dir))
    assert.equal(r.code, 1, r.out + r.err)
    assert.match(r.out, /FAIL j: Tap returns the SAME charge id/)
    assert.match(r.out, /FAIL j: Tap returns the SAME refund id/)
    const summary = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.includes("summary"))), "utf8"))
    assert.deepEqual(summary.evidence.idempotency_verdicts, { charge: "new_id", refund: "new_id" })
    assert.equal(summary.journeys_and_idempotency_pass, false)
  } finally { s.close() }
})

test("step j is BLOCKED (exit 3), not passed, when the refund half cannot be exercised (no refund from step f)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subj-"))
  const s = await standIn(() => ({ charge: { first: "chg_1", second: "chg_1", same: true, verdict: "same_id" } }))
  try {
    const r = await runAsync(["--steps=j"], base(s.url, dir))
    assert.equal(r.code, 3, r.out + r.err)
    assert.match(r.err, /BLOCKED j: .*--steps=f,j/)
    assert.match(r.out, /PASS j: Tap returns the SAME charge id/)
    const summary = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.includes("summary"))), "utf8"))
    assert.equal(summary.results.find((x) => x.step === "j").status, "BLOCKED")
    assert.equal(summary.journeys_and_idempotency_pass, false)
  } finally { s.close() }
})
