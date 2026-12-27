/**
 * Merchant phone sign-in on mcp.sedra.one through Core-sent SMS (ADR 0018): the page loads no Firebase Auth, the
 * gateway asks Core to send the code (with the reCAPTCHA token pair and the App Check token) and Core checks the code
 * (provider "sedra"). Runs the real authorize handler (bundled with esbuild) against an in-memory KV and a stubbed
 * Sedra Core. Offline.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "phone-core-")), "authorize.mjs")
await build({ entryPoints: [path.join(here, "../src/authorize.ts")], bundle: true, format: "esm", platform: "neutral", outfile, logLevel: "silent" })
const { authorizeHandler, PHONE_JS } = await import(pathToFileURL(outfile).href)

const PROD = "https://mcp.sedra.one"
const S = "statePH0123456789abcdefgh"
const CSRF = "x".repeat(32)
const kv = () => { const m = new Map(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) } } }
const authz = JSON.stringify({ oauthReq: { clientId: "c", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [] }, client: { name: null, client_id: "c", metadata_host: null, verified_domain: null, verified_platform: null, redirect_loopback: false }, csrf: CSRF })
const CONFIG = { status: "production", recaptcha: { version: "enterprise", site_key: "rk-key", action: "sendVerificationCode", assessment_action: "sedra_phone_start" }, app_check: { required: true, header: "X-Firebase-AppCheck", web: { api_key: "web-key", app_id: "1:123:web:abc", project_id: "proj", site_key: "ac-key" } } }
let config = CONFIG
const calls = []
globalThis.fetch = async (url, init) => {
  const u = String(url)
  calls.push({ url: u, headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : null })
  if (u.endsWith("/sedra/app/auth/providers")) return Response.json({ providers: [], phone: { available: true, production: true, config: "/sedra/app/auth/phone/config", start: "/sedra/app/auth/phone/start", verify: "/sedra/app/auth/phone/verify" } })
  if (u.endsWith("/sedra/app/auth/phone/config")) return Response.json(config)
  if (u.endsWith("/sedra/app/auth/phone/start")) return Response.json({ verification_id: "pv_abc12345", phone_masked: "*******0001" })
  if (u.endsWith("/sedra/app/auth/phone/verify")) return Response.json({ access_token: "acc", refresh_token: "fos_rt_x", expires_in: 900 })
  if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_1" } })
  return Response.json({})
}
async function env() {
  const e = { OAUTH_KV: kv(), PUBLIC_URL: PROD, ANON_DAILY_PER_IP: "100000", ANON_DAILY_BUDGET: "100000", FOULAD_API_URL: "https://api.sedra.test", SESSION_ENCRYPTION_KEY: "k".repeat(40) }
  await e.OAUTH_KV.put(`authz:${S}`, authz)
  return e
}
const form = { "content-type": "application/x-www-form-urlencoded", origin: PROD, "sec-fetch-site": "same-origin" }

test("the phone page: no Firebase Auth, App Check and reCAPTCHA only, config from Core", async () => {
  const r = await authorizeHandler.fetch(new Request(`${PROD}/authorize/phone?s=${S}`), await env())
  assert.equal(r.status, 200)
  const html = await r.text()
  assert.doesNotMatch(html, /firebase-auth|signInWithPhoneNumber|RecaptchaVerifier/)
  assert.match(html, /firebase-app-check-compat\.js/)
  assert.match(html, /recaptcha\/enterprise\.js\?render=rk-key/)
  assert.match(html, /data-app-check-key="ac-key"/)
  assert.doesNotMatch(PHONE_JS, /auth\(\)|signInWithPhoneNumber/)
  assert.match(PHONE_JS, /sendVerificationCode/)
  assert.match(PHONE_JS, /sedra_phone_start/)
  const csp = r.headers.get("content-security-policy") ?? ""
  assert.doesNotMatch(csp, /identitytoolkit|securetoken|firebaseapp\.com/)
})

test("no page when Core's merchant phone config is off or lacks App Check (fail closed)", async () => {
  for (const c of [{ ...CONFIG, status: "off" }, { ...CONFIG, app_check: { required: true, header: "X-Firebase-AppCheck", web: null } }]) {
    config = c
    const r = await authorizeHandler.fetch(new Request(`${PROD}/authorize/phone?s=${S}`), await env())
    const html = await r.text()
    assert.doesNotMatch(html, /id="phone-app"/)
    assert.match(html, /Phone sign-in is not available yet/)
  }
  config = CONFIG
})

test("start: Core sends the code (token pair, App Check header); verify: Core's verify endpoint with the code", async () => {
  const e = await env()
  calls.length = 0
  const r1 = await authorizeHandler.fetch(new Request(`${PROD}/authorize/phone/start`, { method: "POST", headers: form, body: new URLSearchParams({ s: S, csrf: CSRF, phone: "+97336000001", recaptcha_token: "t1".repeat(20), assessment_token: "t2".repeat(20), app_check: "ac.token.value" }) }), e)
  assert.equal(r1.status, 200)
  assert.match(await r1.text(), /name="verification_id" value="pv_abc12345"/)
  const start = calls.find((c) => c.url.endsWith("/sedra/app/auth/phone/start"))
  assert.deepEqual(start.body, { phone: "+97336000001", locale: "en", recaptcha: { token: "t1".repeat(20), assessment_token: "t2".repeat(20), version: "enterprise", client: "web" } })
  assert.equal(start.headers["x-firebase-appcheck"], "ac.token.value")
  const r2 = await authorizeHandler.fetch(new Request(`${PROD}/authorize/phone`, { method: "POST", headers: form, body: new URLSearchParams({ s: S, csrf: CSRF, verification_id: "pv_abc12345", code: "123456", app_check: "ac.token.value" }) }), e)
  assert.ok([200, 302, 303].includes(r2.status), String(r2.status))
  const verify = calls.find((c) => c.url.endsWith("/sedra/app/auth/phone/verify"))
  assert.deepEqual({ ...verify.body, device_name: undefined }, { verification_id: "pv_abc12345", code: "123456", device_name: undefined })
  assert.equal(verify.headers["x-firebase-appcheck"], "ac.token.value")
  assert.ok(!calls.some((c) => /identitytoolkit|securetoken/.test(c.url)))
})

test("start without the form's CSRF token is refused before Core", async () => {
  calls.length = 0
  const r = await authorizeHandler.fetch(new Request(`${PROD}/authorize/phone/start`, { method: "POST", headers: form, body: new URLSearchParams({ s: S, csrf: "wrong", phone: "+97336000001" }) }), await env())
  assert.notEqual(r.status, 200)
  assert.ok(!calls.some((c) => c.url.endsWith("/sedra/app/auth/phone/start")))
})
