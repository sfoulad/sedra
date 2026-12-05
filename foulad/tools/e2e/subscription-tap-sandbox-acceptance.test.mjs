// Offline: node --test subscription-tap-sandbox-acceptance.test.mjs (from foulad/tools/e2e). No network, no secrets.
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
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
  const r = spawnSync(process.execPath, [script], { encoding: "utf8", env: { PATH: process.env.PATH, TARGET_URL: "http://localhost:9", TENANT: "foulad-store", DEV_AUTH_SECRET: "x", QA_EMAIL: "qa-sedra-suite-x@example.com" } })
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
