/**
 * Google and Apple sign-in on the authorization page (CORE-030): which buttons render, the page CSP and referrer
 * policy, the configured public ids, and that both provider POST handlers fail closed. Runs the real authorize
 * handler (bundled with esbuild) against an in-memory KV and a stubbed Sedra Core. Offline.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { createHash } from "node:crypto"

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-signin-"))
await build({ entryPoints: [path.join(here, "../src/authorize.ts")], bundle: true, format: "esm", platform: "neutral", outfile: path.join(dir, "authorize.mjs"), logLevel: "silent" })
await build({ entryPoints: [path.join(here, "../src/security.ts")], bundle: true, format: "esm", platform: "neutral", outfile: path.join(dir, "security.mjs"), logLevel: "silent" })
const { authorizeHandler } = await import(pathToFileURL(path.join(dir, "authorize.mjs")).href)
const { googleWebClientId, appleServicesId, csp, referrerPolicy } = await import(pathToFileURL(path.join(dir, "security.mjs")).href)

const PROD = "https://mcp.sedra.one"
const GOOGLE = "123456789012-dummywebclientid000000000000000.apps.googleusercontent.com"
const APPLE = "com.example.dummy.web"
const S = "stateA0123456789abcdefgh"
const GNONCE = "googleNonceA0123456789abc" // raw, kept in the authorization state
const GHASH = createHash("sha256").update(GNONCE).digest("hex") // what Google receives and puts in the token

function kv() {
  const m = new Map()
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) }, _m: m }
}
const authz = (extra = {}) => JSON.stringify({ oauthReq: { clientId: "c", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [] }, client: { name: null, client_id: "c", metadata_host: null, verified_domain: null, verified_platform: null, redirect_loopback: false }, csrf: "x".repeat(32), ...extra })

/** Stubbed Sedra Core. `core.providers` is what /sedra/app/auth/providers lists; `core.reject` makes sign-in fail. */
const core = { providers: ["google", "apple"], reject: false, calls: [] }
globalThis.fetch = async (url, init) => {
  const u = String(url)
  core.calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : null })
  if (u.endsWith("/sedra/app/auth/providers")) return Response.json({ providers: core.providers.map((id) => ({ id })), email: { available: false } })
  if (u.endsWith("/sedra/app/auth/apple") || u.endsWith("/sedra/app/auth/google")) {
    return core.reject ? Response.json({ error: { code: "unauthenticated", message: "Invalid ID token" } }, { status: 401 }) : Response.json({ access_token: "acc", refresh_token: "fos_rt_x", expires_in: 900 })
  }
  if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_1" } })
  return Response.json({})
}
async function env(extra = {}) {
  const e = { OAUTH_KV: kv(), PUBLIC_URL: PROD, ANON_DAILY_PER_IP: "100000", ANON_DAILY_BUDGET: "100000", FOULAD_API_URL: "https://api.sedra.test", GOOGLE_WEB_CLIENT_ID: GOOGLE, APPLE_SERVICES_ID: APPLE, SESSION_ENCRYPTION_KEY: "k".repeat(40), ...extra }
  await e.OAUTH_KV.put(`authz:${S}`, authz({ apple_nonce: "apple-raw-nonce-A0123456", google_nonce: GNONCE }))
  await e.OAUTH_KV.put(`gnonce:${GHASH}`, S)
  return e
}
const resume = (e) => authorizeHandler.fetch(new Request(`${PROD}/authorize/resume?s=${S}`), e)
const cross = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" }
const post = (e, p, body, cookie) => authorizeHandler.fetch(new Request(PROD + p, { method: "POST", headers: { ...cross, origin: p.endsWith("apple") ? "https://appleid.apple.com" : "https://accounts.google.com", ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body) }), e)
const idToken = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
const sessionSet = (res) => /__Host-sedra_sid=[A-Za-z0-9_-]{30,}/.test(res.headers.get("set-cookie") ?? "")
const reset = () => { core.providers = ["google", "apple"]; core.reject = false; core.calls.length = 0 }

test("the sign-in page renders both buttons with the configured ids, and the CSP allows exactly their scripts", async () => {
  reset()
  const res = await resume(await env())
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.match(html, /<script src="https:\/\/accounts\.google\.com\/gsi\/client" async><\/script>/)
  assert.ok(html.includes(`data-client_id="${GOOGLE}"`))
  assert.ok(html.includes(`data-login_uri="${PROD}/authorize/google"`))
  assert.ok(html.includes('data-ux_mode="redirect"'))
  assert.ok(html.includes(`data-nonce="${GHASH}"`))
  assert.ok(!html.includes(GNONCE), "the raw Google nonce never reaches the page")
  assert.match(html, /<script src="https:\/\/appleid\.cdn-apple\.com\/appleauth\/static\/jsapi\/appleid\/1\/en_US\/appleid\.auth\.js" async><\/script>/)
  assert.ok(html.includes(`<meta name="appleid-signin-client-id" content="${APPLE}">`))
  assert.ok(html.includes(`<meta name="appleid-signin-redirect-uri" content="${PROD}/authorize/apple">`))
  assert.ok(html.includes(`<meta name="appleid-signin-state" content="${S}">`))
  // Apple receives SHA-256(raw nonce); Core compares the token's nonce claim with SHA-256 of the raw nonce it is sent.
  const { createHash } = await import("node:crypto")
  assert.ok(html.includes(`<meta name="appleid-signin-nonce" content="${createHash("sha256").update("apple-raw-nonce-A0123456").digest("hex")}">`))
  assert.ok(html.includes('id="appleid-signin"'))
  const policy = res.headers.get("content-security-policy")
  assert.match(policy, /script-src https:\/\/accounts\.google\.com\/gsi\/client https:\/\/appleid\.cdn-apple\.com\/appleauth\/static\/jsapi\/appleid\/1\/en_US\/appleid\.auth\.js(;|$)/)
  assert.match(policy, /frame-src https:\/\/accounts\.google\.com\/gsi\/(;|$)/)
  assert.match(policy, /connect-src 'self' https:\/\/accounts\.google\.com\/gsi\/(;|$)/)
  assert.match(policy, /style-src 'unsafe-inline' https:\/\/fonts\.bunny\.net https:\/\/accounts\.google\.com\/gsi\/style(;|$)/)
  assert.match(policy, /frame-ancestors 'none'/)
  // Google checks the page origin of its button iframe: only the origin, never the path or query, leaves the page.
  assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin")
})

test("each button needs a well-formed public id AND Core verifying that provider (fail closed)", async () => {
  reset()
  const cases = [
    [{ GOOGLE_WEB_CLIENT_ID: undefined, APPLE_SERVICES_ID: undefined }, ["google", "apple"], false, false],
    [{ GOOGLE_WEB_CLIENT_ID: "", APPLE_SERVICES_ID: "" }, ["google", "apple"], false, false],
    [{ GOOGLE_WEB_CLIENT_ID: "REPLACE_ME", APPLE_SERVICES_ID: "REPLACE_ME" }, ["google", "apple"], false, false],
    // The iOS App ID is not a Services ID: Apple refuses web sign-in for it.
    [{ APPLE_SERVICES_ID: "com.sedra.app" }, ["google", "apple"], true, false],
    [{}, ["google"], true, false],
    [{}, ["apple"], false, true],
    [{}, [], false, false],
    [{ APPLE_SERVICES_ID: undefined }, ["google", "apple"], true, false],
  ]
  for (const [extra, providers, g, a] of cases) {
    core.providers = providers
    const res = await resume(await env(extra))
    const html = await res.text()
    const policy = res.headers.get("content-security-policy")
    const label = JSON.stringify({ extra, providers })
    assert.equal(html.includes("accounts.google.com/gsi/client"), g, `google button ${label}`)
    assert.equal(policy.includes("accounts.google.com/gsi/client"), g, `google CSP ${label}`)
    assert.equal(html.includes("appleid.auth.js"), a, `apple button ${label}`)
    assert.equal(policy.includes("appleid.auth.js"), a, `apple CSP ${label}`)
    assert.equal(res.headers.get("referrer-policy"), g ? "strict-origin-when-cross-origin" : "same-origin", `referrer ${label}`)
  }
})

test("Google POST fails closed: no binding, bad token, missing g_csrf_token, Core rejection, or no configured id", async () => {
  reset()
  const e = await env()
  const ok = { credential: idToken({ nonce: GHASH }), g_csrf_token: "t" }
  const cookie = `g_csrf_token=t; __Host-sedra_login=${S}`
  for (const [body, c] of [
    [{ credential: "not-a-jwt", g_csrf_token: "t" }, cookie],
    [{ credential: idToken({ nonce: "x" }), g_csrf_token: "t" }, cookie],
    [{ credential: idToken({}), g_csrf_token: "t" }, cookie],
    [{ credential: idToken({ nonce: GNONCE }), g_csrf_token: "t" }, cookie], // the raw nonce is never in a genuine token
    [ok, "g_csrf_token=t"],
  ]) {
    const res = await post(e, "/authorize/google", body, c)
    assert.equal(res.status, 400)
    assert.equal(sessionSet(res), false)
  }
  for (const [body, c] of [[{ credential: ok.credential }, cookie], [ok, `__Host-sedra_login=${S}`], [{ ...ok, g_csrf_token: "u" }, cookie]]) {
    const res = await post(e, "/authorize/google", body, c)
    assert.equal(sessionSet(res), false)
    assert.match(await res.text(), /Google sign-in could not be verified/)
  }
  assert.ok(!core.calls.some((x) => x.url.endsWith("/auth/google")), "Core is never asked before the browser checks pass")
  core.reject = true
  const rejected = await post(e, "/authorize/google", ok, cookie)
  assert.equal(rejected.status, 200)
  assert.equal(sessionSet(rejected), false)
  assert.match(await rejected.text(), /Invalid ID token/)
  const sent = core.calls.find((x) => x.url.endsWith("/auth/google")).body
  assert.equal(sent.nonce, GNONCE) // raw to Core; the token holds only GHASH
  assert.equal(sent.id_token, ok.credential)
  // Without a configured Google id the endpoint is closed even for an otherwise valid post.
  reset()
  const off = await post(await env({ GOOGLE_WEB_CLIENT_ID: undefined }), "/authorize/google", ok, cookie)
  assert.equal(off.status, 400)
  assert.ok(!core.calls.some((x) => x.url.endsWith("/auth/google")))
})

test("Apple POST fails closed: cancel and errors never reach Core; Core rejection signs nobody in", async () => {
  reset()
  const e = await env()
  const cookie = `__Host-sedra_login=${S}`
  const cancelled = await post(e, "/authorize/apple", { state: S, error: "user_cancelled_authorize" }, cookie)
  assert.equal(sessionSet(cancelled), false)
  assert.match(await cancelled.text(), /Apple sign-in was cancelled/)
  const empty = await post(e, "/authorize/apple", { state: S }, cookie)
  assert.equal(sessionSet(empty), false)
  assert.ok(!core.calls.some((x) => x.url.endsWith("/auth/apple")))
  core.reject = true
  const rejected = await post(e, "/authorize/apple", { state: S, id_token: "bad.apple.token" }, cookie)
  assert.equal(sessionSet(rejected), false)
  assert.match(await rejected.text(), /Invalid ID token/)
  // No configured Services ID: closed before anything else.
  reset()
  const off = await post(await env({ APPLE_SERVICES_ID: undefined }), "/authorize/apple", { state: S, id_token: "apple.id.token" }, cookie)
  assert.equal(off.status, 400)
  assert.ok(!core.calls.some((x) => x.url.endsWith("/auth/apple")))
})

test("id validators and policies", () => {
  assert.equal(googleWebClientId(GOOGLE), GOOGLE)
  assert.equal(googleWebClientId(` ${GOOGLE} `), GOOGLE)
  for (const bad of [undefined, null, "", "g.apps.googleusercontent.com", "123-abc.apps.googleusercontent.com.evil.com", `${GOOGLE}"><script>`, "GOCSPX-secret"]) assert.equal(googleWebClientId(bad), null, String(bad))
  assert.equal(appleServicesId("com.sedra.web"), "com.sedra.web")
  for (const bad of [undefined, "", "com.sedra.app", "COM.SEDRA.APP", "sedra", "com.sedra.web\"><x", "com..sedra"]) assert.equal(appleServicesId(bad), null, String(bad))
  assert.equal(referrerPolicy("none"), "same-origin")
  assert.equal(referrerPolicy("apple"), "same-origin")
  assert.equal(referrerPolicy("phone"), "same-origin")
  assert.equal(referrerPolicy("google_apple"), "strict-origin-when-cross-origin")
  // Apple's own form post is a cross-site navigation and Apple JS only navigates: no Apple frame or connect source.
  assert.ok(!/frame-src[^;]*apple/.test(csp("apple", PROD)) && !/connect-src[^;]*apple/.test(csp("apple", PROD)))
  assert.match(csp("apple", PROD), /form-action 'self' https:\/\/appleid\.apple\.com/)
})

test("wrangler.jsonc: provider ids are public, well-formed vars (never secrets), Apple optional", () => {
  const raw = fs.readFileSync(path.join(here, "../wrangler.jsonc"), "utf8")
  const json = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"))
  const vars = json.vars ?? {}
  assert.equal(vars.PUBLIC_URL, "https://mcp.sedra.one")
  if ("GOOGLE_WEB_CLIENT_ID" in vars) assert.equal(googleWebClientId(vars.GOOGLE_WEB_CLIENT_ID), vars.GOOGLE_WEB_CLIENT_ID, "GOOGLE_WEB_CLIENT_ID must be a Web client id")
  if ("APPLE_SERVICES_ID" in vars) assert.equal(appleServicesId(vars.APPLE_SERVICES_ID), vars.APPLE_SERVICES_ID, "APPLE_SERVICES_ID must be a Services ID, not the App ID")
  for (const k of Object.keys(vars)) assert.ok(!/SECRET|PRIVATE|KEY$/i.test(k), `${k} must not be a var`)
  assert.ok(!/GOCSPX-|BEGIN PRIVATE KEY/.test(raw), "no client secret or private key in wrangler.jsonc")
})
