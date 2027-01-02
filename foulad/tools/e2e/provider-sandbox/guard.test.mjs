// Offline: node --test provider-sandbox/guard.test.mjs (from foulad/tools/e2e). No network, no secrets.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { evaluateEnvironment, hostRefusal, installNetworkGuard, isLoopbackUrl, loadEnvFile, parseEnvFile, providerOfHost } from "./guard.mjs"

// Fake keys are built from parts so no secret scanner mistakes this file for a leaked key.
const LIVE = "sk" + "_live_" + "abcdef123456"
const TEST_KEY = "sk" + "_test_" + "abcdef123456"
const TEST_PUB = "pk" + "_test_" + "abcdef123456"
const codes = (r) => r.refusals.map((x) => x.code)
const provider = (extra = {}) => ({
  SEDRA_SANDBOX_ACCOUNT_MODE: "sandbox", SEDRA_SANDBOX_MERCHANTS: "qa-shop", SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "qa-shop",
  SANDBOX_TAP_SECRET_KEY: TEST_KEY, SANDBOX_TAP_PUBLISHABLE_KEY: TEST_PUB,
  SANDBOX_CREDIMAX_MERCHANT_ID: "TESTQA000001", SANDBOX_CREDIMAX_API_PASSWORD: "qa-pass-1234",
  SANDBOX_BENEFIT_TRANPORTAL_ID: "qatp01", SANDBOX_BENEFIT_TRANPORTAL_PASSWORD: "qa-pass-1234", SANDBOX_BENEFIT_RESOURCE_KEY: "qa-resource-key-1234",
  ...extra,
})

test("a complete sandbox environment passes in provider mode", () => {
  const r = evaluateEnvironment({ env: provider(), mode: "provider" })
  assert.deepEqual(r.refusals, [])
  assert.equal(r.ok, true)
})

test("plan mode needs no credentials and defaults to the qa-shop and qa-market fixtures", () => {
  const r = evaluateEnvironment({ env: {}, mode: "plan" })
  assert.equal(r.ok, true)
  assert.deepEqual(r.merchants, ["qa-shop", "qa-market"])
})

test("allowlisted test hosts are accepted", () => {
  assert.equal(hostRefusal("tap", "https://api.tap.company/v2/charges"), null)
  assert.equal(hostRefusal("credimax", "https://credimax.gateway.mastercard.com/api/rest/version/100/merchant/TESTQA/session"), null)
  assert.equal(hostRefusal("benefit", "https://www.test.benefit-gateway.bh/payment/tranPipe.htm"), null)
  assert.equal(providerOfHost("https://www.test.benefit-gateway.bh/x"), "benefit")
})

test("a host that is not on the allowlist is refused, including lookalikes", () => {
  const bad = [
    ["tap", "https://api.tap.company.evil.example/v2/charges"],
    ["tap", "https://evil.example/api.tap.company"],
    ["tap", "https://api.tap.company@evil.example/"],
    ["tap", "https://user:pw@api.tap.company/"],
    ["tap", "http://api.tap.company/v2/charges"],
    ["tap", "https://api.tap.company./v2/charges"],
    ["tap", `https://api.tap.company:${4000 + 4443}/v2/charges`],
    ["tap", "https://sub.api.tap.company/"],
    ["credimax", "https://x.gateway.mastercard.com.evil.example/"],
    ["credimax", "https://gateway.mastercard.com/"],
    ["credimax", "https://a.b.gateway.mastercard.com/"],
    ["credimax", "https://evilgateway.mastercard.com/"],
    ["credimax", "https://x.gateway.mastercard.com@evil.example/"],
    ["benefit", "https://www.benefit-gateway.bh/payment/tranPipe.htm"],
    ["benefit", "https://www.test.benefit-gateway.bh.evil.example/"],
    ["benefit", "http://www.test.benefit-gateway.bh/"],
    ["benefit", "not a url"],
    ["unknown", "https://api.tap.company/"],
  ]
  for (const [p, u] of bad) assert.equal(hostRefusal(p, u)?.code === "host_not_allowlisted" || hostRefusal(p, u)?.code === "provider_unknown", true, `${p} ${u}`)
  assert.equal(providerOfHost("https://www.benefit-gateway.bh/"), null)
  assert.equal(providerOfHost("https://example.com/"), null)
})

test("the network guard throws for a non-allowlisted host and allows only the loopback backend", async () => {
  const seen = []
  const target = { fetch: async (u) => { seen.push(String(u)); return "real" } }
  const release = installNetworkGuard({ backend: "http://localhost:9000", providers: ["benefit"] }, target)
  assert.equal(await target.fetch("http://localhost:9000/health"), "real")
  assert.equal(await target.fetch("https://www.test.benefit-gateway.bh/x"), "real")
  for (const u of ["https://www.benefit-gateway.bh/x", "https://api.tap.company/x", "http://localhost:9001/x", "https://evil.example/", "garbage"]) await assert.rejects(() => target.fetch(u), /network guard refused/)
  assert.equal(seen.length, 2)
  release()
  assert.equal(await target.fetch("https://anything.example/"), "real")
})

test("a live key prefix anywhere in the environment is refused, naming the variable and never the value", () => {
  for (const mode of ["plan", "standin", "provider"]) {
    const r = evaluateEnvironment({ env: provider({ SOME_OTHER_VAR: LIVE }), mode })
    assert.ok(codes(r).includes("live_key_prefix"), mode)
    assert.ok(r.refusals.some((x) => x.subject === "SOME_OTHER_VAR"))
    assert.equal(JSON.stringify(r).includes(LIVE), false)
  }
  const r = evaluateEnvironment({ env: provider({ SANDBOX_TAP_SECRET_KEY: LIVE }), mode: "provider" })
  assert.ok(codes(r).includes("live_key_prefix") && codes(r).includes("not_test_credential"))
})

test("a CrediMax merchant id without the TEST prefix and a non-test Tap publishable key are refused", () => {
  assert.ok(codes(evaluateEnvironment({ env: provider({ SANDBOX_CREDIMAX_MERCHANT_ID: "QA000001" }), mode: "provider" })).includes("not_test_credential"))
  assert.ok(codes(evaluateEnvironment({ env: provider({ SANDBOX_TAP_PUBLISHABLE_KEY: "pk_abc12345" }), mode: "provider" })).includes("not_test_credential"))
})

test("a production-looking backend URL is refused, and so is any non-loopback backend", () => {
  for (const [n, v, code] of [
    ["BASE_URL", "https://api.sedra.one", "backend_production_url"],
    ["SEDRA_SANDBOX_BACKEND_URL", "https://core.up.railway.app", "backend_production_url"],
    ["TARGET_URL", "https://api.sedra.one@localhost.evil.example", "backend_production_url"],
    ["SEDRA_PUBLIC_API_URL", "https://staging.example.com", "backend_not_loopback"],
    ["BACKEND_URL", "http://localhost@evil.example", "backend_not_loopback"],
  ]) {
    const r = evaluateEnvironment({ env: provider({ [n]: v }), mode: "plan" })
    assert.ok(r.refusals.some((x) => x.code === code && x.subject === n), `${n}=${v}`)
  }
  assert.equal(isLoopbackUrl("http://127.0.0.1:9000"), true)
  assert.equal(isLoopbackUrl("http://[::1]:9000"), true)
  assert.equal(isLoopbackUrl("http://localhost.evil.example"), false)
})

test("production secrets and live-payment switches are refused", () => {
  for (const n of ["SEDRA_SECRETS_KEY", "SEDRA_LIVE_PAYMENTS_ENABLED", "SEDRA_LIVE_PAYMENTS_BUSINESSES", "SEDRA_LIVE_PAYMENT_MAX", "RAILWAY_TOKEN", "BENEFIT_LIVE_HOST"]) {
    const r = evaluateEnvironment({ env: { [n]: "x" }, mode: "plan" })
    assert.ok(r.refusals.some((x) => x.code === "production_variable_present" && x.subject === n), n)
  }
})

test("real businesses are refused as merchants, and a synthetic marker is required outside plan mode", () => {
  for (const h of ["foulad-store", "midad-store", "sedra-marketplace", "foulad-market", "noqat", "arab-backup", "some-real-shop"]) {
    const r = evaluateEnvironment({ env: provider({ SEDRA_SANDBOX_MERCHANTS: h, SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: h }), mode: "provider" })
    assert.ok(r.refusals.some((x) => x.code === "merchant_not_synthetic" && x.subject === h), h)
  }
  const missing = evaluateEnvironment({ env: provider({ SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "" }), mode: "provider" })
  assert.ok(missing.refusals.some((x) => x.code === "synthetic_marker_missing" && x.subject === "qa-shop"))
  assert.ok(codes(evaluateEnvironment({ env: provider({ SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "qa-market" }), mode: "standin" })).includes("synthetic_marker_missing"))
  assert.ok(codes(evaluateEnvironment({ env: provider({ SEDRA_SANDBOX_MERCHANTS: "", SEDRA_SANDBOX_SYNTHETIC_MERCHANTS: "" }), mode: "provider" })).includes("merchant_missing"))
})

test("provider mode is refused in CI and needs the sandbox account mode", () => {
  assert.ok(codes(evaluateEnvironment({ env: provider({ CI: "true" }), mode: "provider" })).includes("ci_forbidden"))
  assert.ok(codes(evaluateEnvironment({ env: provider({ GITHUB_ACTIONS: "true" }), mode: "provider" })).includes("ci_forbidden"))
  assert.ok(codes(evaluateEnvironment({ env: provider({ SEDRA_SANDBOX_ACCOUNT_MODE: "live" }), mode: "provider" })).includes("account_mode_not_sandbox"))
  const noMode = provider(); delete noMode.SEDRA_SANDBOX_ACCOUNT_MODE
  assert.ok(codes(evaluateEnvironment({ env: noMode, mode: "provider" })).includes("account_mode_not_sandbox"))
})

test("missing credentials are refused by variable name; host overrides are stand-in only", () => {
  const e = provider(); delete e.SANDBOX_BENEFIT_RESOURCE_KEY
  assert.ok(evaluateEnvironment({ env: e, mode: "provider" }).refusals.some((x) => x.code === "credential_missing" && x.subject === "SANDBOX_BENEFIT_RESOURCE_KEY"))
  assert.ok(codes(evaluateEnvironment({ env: provider({ TAP_API_URL: "http://localhost:9311" }), mode: "provider" })).includes("standin_override_outside_standin"))
  assert.equal(evaluateEnvironment({ env: provider({ TAP_API_URL: "http://localhost:9311" }), mode: "standin" }).ok, true)
  assert.ok(codes(evaluateEnvironment({ env: provider({ TAP_API_URL: "https://api.tap.company" }), mode: "standin" })).includes("host_not_allowlisted"))
})

test("the local env file accepts only sandbox variable names and must be git-ignored", () => {
  const p = parseEnvFile(`# c\nSANDBOX_TAP_SECRET_KEY="${TEST_KEY}"\nSEDRA_SECRETS_KEY=abc\nbad line\n`)
  assert.equal(p.values.SANDBOX_TAP_SECRET_KEY, TEST_KEY)
  assert.deepEqual(p.refusals.map((r) => r.code).sort(), ["env_file_malformed", "env_file_name_not_allowed"])
  assert.equal(JSON.stringify(p.refusals).includes(TEST_KEY), false)
  const dir = path.dirname(new URL(import.meta.url).pathname)
  const ignored = path.join(dir, ".env.provider-sandbox"), tracked = path.join(dir, "sandbox-test-unignored.env.txt")
  try {
    fs.writeFileSync(ignored, `SANDBOX_TAP_SECRET_KEY=${TEST_KEY}\n`)
    fs.writeFileSync(tracked, `SANDBOX_TAP_SECRET_KEY=${TEST_KEY}\n`)
    assert.deepEqual(loadEnvFile(ignored).refusals, [])
    assert.ok(loadEnvFile(tracked).refusals.some((r) => r.code === "env_file_not_ignored"))
    assert.ok(loadEnvFile(path.join(os.tmpdir(), "definitely-missing.env")).refusals.some((r) => r.code === "env_file_missing"))
  } finally { fs.rmSync(ignored, { force: true }); fs.rmSync(tracked, { force: true }) }
})
