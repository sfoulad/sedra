/**
 * Provider sign-in (Apple, Google) is bound to the browser that opened the sign-in page, per authorization, and
 * production refuses sessions without SESSION_ENCRYPTION_KEY. Runs the real authorize handler (bundled with esbuild)
 * against an in-memory KV and a stubbed Sedra Core. Offline.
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
const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "login-binding-")), "authorize.mjs")
await build({ entryPoints: [path.join(here, "../src/authorize.ts")], bundle: true, format: "esm", platform: "neutral", outfile, logLevel: "silent" })
const { authorizeHandler } = await import(pathToFileURL(outfile).href)

const PROD = "https://mcp.sedra.one"
const KEY = "k".repeat(40)
const A = "stateA0123456789abcdefgh", B = "stateB0123456789abcdefgh"
function kv() {
  const m = new Map()
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) }, _m: m }
}
const authz = (extra = {}) => JSON.stringify({ oauthReq: { clientId: "c", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: [] }, client: { name: null, client_id: "c", metadata_host: null, verified_domain: null, verified_platform: null, redirect_loopback: false }, csrf: "x".repeat(32), ...extra })
const calls = []
const bodies = []
globalThis.fetch = async (url, init) => {
  const u = String(url)
  calls.push(u)
  if (init?.body) bodies.push({ url: u, body: JSON.parse(init.body) })
  if (u.endsWith("/sedra/app/auth/apple") || u.endsWith("/sedra/app/auth/google")) return Response.json({ access_token: "acc", refresh_token: "fos_rt_x", expires_in: 900 })
  if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_1" } })
  if (u.endsWith("/sedra/app/auth/logout")) return Response.json({ signed_out: true })
  return Response.json({ providers: [{ id: "apple" }, { id: "google" }], email: { available: true } })
}
async function setup(extraEnv = {}) {
  const env = { OAUTH_KV: kv(), PUBLIC_URL: PROD, ANON_DAILY_PER_IP: "100000", ANON_DAILY_BUDGET: "100000", FOULAD_API_URL: "https://api.sedra.test", APPLE_SERVICES_ID: "one.sedra.web", GOOGLE_WEB_CLIENT_ID: "123456789012-dummywebclientid000000000000000.apps.googleusercontent.com", SESSION_ENCRYPTION_KEY: KEY, ...extraEnv }
  await env.OAUTH_KV.put(`authz:${A}`, authz({ apple_nonce: "apple-raw-nonce-A", google_nonce: "googleNonceA0123456789abc" }))
  await env.OAUTH_KV.put(`authz:${B}`, authz({ apple_nonce: "apple-raw-nonce-B", google_nonce: "googleNonceB0123456789abc" }))
  // The page gives Google SHA-256(raw) (hex) and keys the lookup by it; the raw nonce stays in the state.
  await env.OAUTH_KV.put(`gnonce:${sha("googleNonceA0123456789abc")}`, A)
  await env.OAUTH_KV.put(`gnonce:${sha("googleNonceB0123456789abc")}`, B)
  return env
}
const crossSite = { "content-type": "application/x-www-form-urlencoded", origin: "https://appleid.apple.com", "sec-fetch-site": "cross-site" }
const post = (env, p, body, cookie) => authorizeHandler.fetch(new Request(PROD + p, { method: "POST", headers: { ...crossSite, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(body) }), env)
const sessionSet = (res) => /__Host-sedra_sid=[A-Za-z0-9_-]{30,}/.test(res.headers.get("set-cookie") ?? "")
const sha = (v) => createHash("sha256").update(v).digest("hex")
const idToken = (nonce) => `h.${Buffer.from(JSON.stringify({ nonce })).toString("base64url")}.sig`

/** The OAuth library's helpers, enough for GET /authorize to create an authorization. */
const provider = { parseAuthRequest: async () => ({ clientId: "c", redirectUri: "https://claude.ai/api/mcp/auth_callback", scope: ["sedra"], state: "x" }), describeConsent: async () => ({ clientName: "c", redirectIsLoopback: false }) }
const bindingOf = (res) => ((res.headers.get("set-cookie") ?? "").match(/__Host-sedra_login=([^;]*);[^,]*/) ?? [])[0] ?? ""

test("only the GET /authorize that creates an authorization binds it, keeping another tab's binding", async () => {
  const env = { ...(await setup()), OAUTH_PROVIDER: provider }
  const res = await authorizeHandler.fetch(new Request(`${PROD}/authorize?client_id=c`, { headers: { cookie: `__Host-sedra_login=${B}` } }), env)
  assert.equal(res.status, 200)
  const created = [...env.OAUTH_KV._m.keys()].find((k) => k.startsWith("authz:") && ![`authz:${A}`, `authz:${B}`].includes(k)).slice(6)
  assert.match(bindingOf(res), new RegExp(`^__Host-sedra_login=${created}\\.${B}; Path=/; HttpOnly; Max-Age=600; SameSite=None; Secure$`))
})

test("pages that merely name an existing state never bind it (resume, consent without a session, sign-in errors)", async () => {
  const env = await setup()
  for (const p of [`/authorize/resume?s=${A}`, `/authorize/consent?s=${A}`, `/authorize/phone?s=${A}`]) {
    const res = await authorizeHandler.fetch(new Request(PROD + p, { headers: { cookie: `__Host-sedra_login=${B}`, "sec-fetch-site": "cross-site" } }), env)
    assert.equal(bindingOf(res), "", `${p} set a binding`)
  }
  const failed = await post(env, "/authorize/apple", { state: A, id_token: "x" })
  assert.equal(bindingOf(failed), "")
})

test("'Not you?' re-binds the authorization only for the browser whose own session was consenting to it", async () => {
  const env = await setup()
  const SID = "S".repeat(40)
  await env.OAUTH_KV.put(`authz:${A}`, authz({ apple_nonce: "apple-raw-nonce-A", sid: SID }))
  const signout = (cookie) => authorizeHandler.fetch(new Request(`${PROD}/authorize/signout`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: PROD, cookie }, body: new URLSearchParams({ s: A, csrf: "x".repeat(32) }) }), env)
  const mine = await signout(`__Host-sedra_sid=${SID}`)
  assert.equal(mine.status, 303)
  assert.match(bindingOf(mine), new RegExp(`^__Host-sedra_login=${A};`))
  const other = await signout(`__Host-sedra_sid=${"T".repeat(40)}`)
  assert.equal(other.status, 303)
  assert.equal(bindingOf(other), "")
  // Cross-site sign-out posts are refused outright.
  const cross = await authorizeHandler.fetch(new Request(`${PROD}/authorize/signout`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example", cookie: `__Host-sedra_sid=${SID}` }, body: new URLSearchParams({ s: A, csrf: "x".repeat(32) }) }), env)
  assert.equal(cross.status, 403)
})

test("Apple: a token posted for an authorization this browser did not open is refused", async () => {
  const env = await setup()
  for (const cookie of [undefined, `__Host-sedra_login=${B}`]) {
    const res = await post(env, "/authorize/apple", { state: A, id_token: "apple.id.token" }, cookie)
    assert.equal(res.status, 400)
    assert.equal(sessionSet(res), false)
  }
})

test("Apple: the browser that opened the authorization signs in; two tabs each work", async () => {
  const env = await setup()
  const cookie = `__Host-sedra_login=${A}.${B}`
  bodies.length = 0
  const a = await post(env, "/authorize/apple", { state: A, id_token: "apple.id.token" }, cookie)
  assert.equal(a.status, 303)
  assert.equal(sessionSet(a), true)
  // Core verifies the token against THIS authorization's nonce (and Apple's issuer and audience).
  assert.equal(bodies.find((x) => x.url.endsWith("/auth/apple")).body.nonce, "apple-raw-nonce-A")
  // The used binding is dropped; the other tab's stays.
  assert.match(a.headers.get("set-cookie") ?? "", new RegExp(`__Host-sedra_login=${B};`))
  const b = await post(env, "/authorize/apple", { state: B, id_token: "apple.id.token" }, `__Host-sedra_login=${B}`)
  assert.equal(b.status, 303)
})

test("Google: the ID token's nonce (SHA-256 of the raw nonce) names the authorization, which must be bound to this browser", async () => {
  const env = await setup()
  const HA = sha("googleNonceA0123456789abc")
  const g = (nonce, login) => post(env, "/authorize/google", { credential: idToken(nonce), g_csrf_token: "t" }, [`g_csrf_token=t`, login && `__Host-sedra_login=${login}`].filter(Boolean).join("; "))
  const foreign = await g(HA, B)
  assert.equal(foreign.status, 400)
  assert.equal(sessionSet(foreign), false)
  assert.equal((await g(HA, undefined)).status, 400)
  assert.equal((await g(sha("unknownNonce0123456789abcd"), A)).status, 400)
  // A token carrying the RAW nonce (old scheme) does not name any authorization.
  calls.length = 0
  assert.equal((await g("googleNonceA0123456789abc", A)).status, 400)
  assert.ok(!calls.some((u) => u.endsWith("/auth/google")))
  bodies.length = 0
  const ok = await g(HA, `${B}.${A}`)
  assert.equal(ok.status, 303)
  assert.equal(sessionSet(ok), true)
  // Core gets the RAW nonce (which the token does not contain) and checks token.nonce == SHA-256(raw).
  const sent = bodies.find((x) => x.url.endsWith("/auth/google")).body
  assert.equal(sent.nonce, "googleNonceA0123456789abc")
  assert.notEqual(sent.nonce, HA)
  // A token whose nonce belongs to another authorization of this browser cannot complete this one: it completes its own.
  assert.match(ok.headers.get("location") ?? "", new RegExp(`s=${A}$`))
  // The fixed login_uri takes no query string.
  assert.equal((await post(env, `/authorize/google?s=${A}`, { credential: idToken(HA), g_csrf_token: "t" }, `g_csrf_token=t; __Host-sedra_login=${A}`)).status, 403)
})

test("a successful Google or Apple sign-in uses up the authorization's nonces: no re-post, and fresh nonces afterwards", async () => {
  const env = await setup()
  const HA = sha("googleNonceA0123456789abc")
  const g = () => post(env, "/authorize/google", { credential: idToken(HA), g_csrf_token: "t" }, `g_csrf_token=t; __Host-sedra_login=${A}`)
  assert.equal((await g()).status, 303)
  // The lookup and both nonces are gone.
  assert.equal(await env.OAUTH_KV.get(`gnonce:${HA}`), null)
  const st = JSON.parse(await env.OAUTH_KV.get(`authz:${A}`))
  assert.equal(st.google_nonce, undefined)
  assert.equal(st.apple_nonce, undefined)
  // The same, still-valid Google token posted again (even with the binding restored, as after "Not you?") is refused
  // before Core is asked.
  calls.length = 0
  assert.equal((await g()).status, 400)
  assert.ok(!calls.some((u) => u.endsWith("/auth/google")))
  // Apple: the same for a re-posted Apple token.
  const a = () => post(env, "/authorize/apple", { state: A, id_token: "apple.id.token" }, `__Host-sedra_login=${A}`)
  assert.equal((await a()).status, 400)
  assert.ok(!calls.some((u) => u.endsWith("/auth/apple")))
  // The next sign-in page (e.g. after "Not you?") issues fresh nonces, which differ from the used ones.
  const page = await authorizeHandler.fetch(new Request(`${PROD}/authorize/resume?s=${A}`, { headers: { cookie: `__Host-sedra_login=${A}` } }), env)
  assert.equal(page.status, 200)
  const html = await page.text()
  const fresh = JSON.parse(await env.OAUTH_KV.get(`authz:${A}`))
  assert.ok(fresh.google_nonce && fresh.google_nonce !== "googleNonceA0123456789abc")
  assert.ok(fresh.apple_nonce && fresh.apple_nonce !== "apple-raw-nonce-A")
  assert.ok(html.includes(`data-nonce="${sha(fresh.google_nonce)}"`))
  assert.equal(await env.OAUTH_KV.get(`gnonce:${sha(fresh.google_nonce)}`), A)

  // Apple first, on the other authorization: its nonces and Google lookup are used up as well.
  const HB = sha("googleNonceB0123456789abc")
  assert.equal((await post(env, "/authorize/apple", { state: B, id_token: "apple.id.token" }, `__Host-sedra_login=${B}`)).status, 303)
  const stB = JSON.parse(await env.OAUTH_KV.get(`authz:${B}`))
  assert.equal(stB.apple_nonce, undefined)
  assert.equal(stB.google_nonce, undefined)
  assert.equal(await env.OAUTH_KV.get(`gnonce:${HB}`), null)
})

test("production without SESSION_ENCRYPTION_KEY refuses sign-in before calling Core (fail closed)", async () => {
  const env = await setup({ SESSION_ENCRYPTION_KEY: undefined })
  calls.length = 0
  const res = await post(env, "/authorize/apple", { state: A, id_token: "apple.id.token" }, `__Host-sedra_login=${A}`)
  assert.equal(res.status, 503)
  assert.equal(sessionSet(res), false)
  assert.ok(!calls.some((u) => u.includes("/auth/apple")), "no sign-in call reached Core")
  const email = await authorizeHandler.fetch(new Request(`${PROD}/authorize/email/start`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: PROD }, body: new URLSearchParams({ s: A, csrf: "x".repeat(32), email: "a@b.co" }) }), env)
  assert.equal(email.status, 503)
})
