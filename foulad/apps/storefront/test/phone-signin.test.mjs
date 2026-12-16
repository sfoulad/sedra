/**
 * Scripts only on the phone sign-in page (owner decision 2026-11-30, ADR 0018): sedra.one/account/signin/phone (GET)
 * gets a nonce-based policy with exact hosts; every other storefront and account route still sends script-src 'none'.
 * The Worker is bundled with esbuild and called directly; Core is stubbed (no network).
 */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"
import { phonePageCsp, isPhoneScriptPage, phonePageConfig, FIREBASE_JS_VERSION } from "../src/phone-signin.ts"

const dir = mkdtempSync(join(tmpdir(), "sf-csp-"))
const out = join(dir, "worker.mjs")
await build({ entryPoints: [new URL("../src/index.tsx", import.meta.url).pathname], bundle: true, format: "esm", platform: "neutral", external: ["node:*"], outfile: out, jsx: "automatic", jsxImportSource: "hono/jsx", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], logLevel: "silent" })
writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }))
const worker = (await import(pathToFileURL(out).href)).default

const CONFIG = { status: "production", countries: [{ iso2: "BH", dial_code: "+973", name: { en: "Bahrain", ar: "البحرين" } }], default_country: "BH", recaptcha: { site_key: "site-key-phone" } }
globalThis.fetch = async (url) => {
  const u = String(url)
  const body = u.includes("/auth/phone/config") ? CONFIG : u.includes("/auth/providers") ? { phone: true, email: true, apple: false, google: false } : {}
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}
const HUB_ENV = { MEDUSA_URL: "https://api.example.test", PUBLISHABLE_KEY: "", ROOT_HOST: "sedra.one", FIREBASE_WEB_API_KEY: "web-key", FIREBASE_WEB_APP_ID: "1:123:web:abc", FIREBASE_PROJECT_ID: "proj", FIREBASE_APP_CHECK_SITE_KEY: "ac-key" }
const STORE_ENV = { MEDUSA_URL: "https://api.example.test", PUBLISHABLE_KEY: "pk_test_00000000000000000000" }
const csp = (r) => r.headers.get("content-security-policy") ?? ""
const scriptSrc = (r) => (csp(r).split(";").map((s) => s.trim()).find((s) => s.startsWith("script-src")) ?? "")
const call = (url, env, init) => worker.fetch(new Request(url, init), env, { waitUntil() {} })

test("the phone page: nonce-based script-src with exact hosts, no unsafe-inline, the nonce on every script", async () => {
  const r = await call("https://sedra.one/account/signin/phone", HUB_ENV)
  assert.equal(r.status, 200)
  const s = scriptSrc(r)
  const nonce = /'nonce-([A-Za-z0-9_-]+)'/.exec(s)?.[1]
  assert.ok(nonce, s)
  assert.equal(s, `script-src 'nonce-${nonce}' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/ https://www.gstatic.com/firebasejs/${FIREBASE_JS_VERSION}/`)
  assert.ok(!s.includes("unsafe-inline") && !s.includes("unsafe-eval") && !s.includes("*"))
  const html = await r.text()
  const tags = html.match(/<script(?![^>]*type="application\/json")[^>]*>/g) ?? []
  assert.equal(tags.length, 4) // two Firebase files, the reCAPTCHA loader, the inline script
  for (const t of tags) assert.ok(t.includes(`nonce="${nonce}"`), t)
  // A new nonce per response.
  const r2 = await call("https://sedra.one/account/signin/phone", HUB_ENV)
  assert.notEqual(/'nonce-([^']+)'/.exec(scriptSrc(r2))?.[1], nonce)
})

test("every other account and storefront route still sends script-src 'none'", async () => {
  for (const [url, env, init] of [
    ["https://sedra.one/account/signin", HUB_ENV],
    ["https://sedra.one/account", HUB_ENV],
    ["https://sedra.one/account/signin/phone/verify", HUB_ENV, { method: "POST", body: new URLSearchParams({ verification_id: "pv_x", code: "123456" }), headers: { "content-type": "application/x-www-form-urlencoded" } }],
    ["https://sedra.one/account/signin/phone", HUB_ENV, { method: "POST", body: new URLSearchParams({ phone: "36000001" }), headers: { "content-type": "application/x-www-form-urlencoded" } }],
    ["https://shop.example.test/", STORE_ENV],
    ["https://shop.example.test/account", STORE_ENV],
    ["https://shop.example.test/account/signin/phone", STORE_ENV],
    ["https://shop.example.test/checkout", STORE_ENV],
  ]) {
    const r = await call(url, env, init)
    assert.equal(scriptSrc(r), "script-src 'none'", `${init?.method ?? "GET"} ${url}`)
  }
})

test("pure helpers", () => {
  assert.equal(isPhoneScriptPage("GET", "/account/signin/phone/"), true)
  assert.equal(isPhoneScriptPage("POST", "/account/signin/phone"), false)
  assert.equal(isPhoneScriptPage("GET", "/account/signin/phone/verify"), false)
  assert.match(phonePageCsp("abc"), /frame-ancestors 'none'/)
  assert.equal(phonePageConfig({ FIREBASE_WEB_API_KEY: "k" }, "s"), null) // incomplete configuration: no page
})

test("connect-src allows the App Check token exchange host the Firebase SDK uses", () => {
  // firebase 12.0.0 (@firebase/app-check 0.11.0) exchanges tokens at content-firebaseappcheck.googleapis.com.
  const connect = phonePageCsp("abc").split("; ").find((d) => d.startsWith("connect-src "))
  assert.ok(connect.split(" ").includes("https://content-firebaseappcheck.googleapis.com"), connect)
  assert.equal(FIREBASE_JS_VERSION, "12.0.0", "re-check the App Check host when the Firebase version changes")
})

test("hub pages keep a real Origin on same-origin form posts, and Origin null is still refused (sfoulad/sedra#181)", async () => {
  // no-referrer made browsers send `Origin: null` on the page's own form POST, which the CSRF check refuses.
  const page = await call("https://sedra.one/account/signin/phone", HUB_ENV)
  assert.equal(page.headers.get("referrer-policy"), "same-origin")
  const post = (origin) => call("https://sedra.one/account/signin/phone", HUB_ENV, { method: "POST", body: new URLSearchParams({ phone: "36000001" }), headers: { "content-type": "application/x-www-form-urlencoded", origin } })
  const nul = await post("null")
  assert.equal(nul.status, 403)
  assert.match(await nul.text(), /Cross-site request blocked/)
  const foreign = await post("https://evil.example")
  assert.equal(foreign.status, 403)
  assert.notEqual((await post("https://sedra.one")).status, 403)
})
