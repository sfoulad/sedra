/**
 * Incident 2026-11-30 16:44 UTC (ref 25DZ-TWA2-3700-D0HD): on Claude for iOS the owner's first Allow succeeded
 * (Core authorization 200), the callback to claude.ai did not visibly complete, and a SECOND POST /authorize/consent
 * 11 s later found the state consumed: 400 expired, reason state_not_found. The owner retried and got a second
 * connection.
 *
 * These tests drive the real authorize handler (bundled with esbuild) with an in-memory KV, the real AuthzClaim
 * Durable Object class (fake storage, serialized like a real object), a stubbed Sedra Core and a stubbed OAuth
 * library. They replay the incident and check that a repeated Allow gets the SAME outcome (never a second code or
 * connection) only in the same browser session, and that sign-in variants (session refresh, Google, the
 * empty-permissions re-render) never consume the state. Offline.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, createHmac } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consent-double-"))
// The OAuth library imports WorkerEntrypoint from the Workers runtime; outside it, a stand-in class is enough.
const workersStub = { name: "workers-stub", setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" })); b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}", loader: "js" })) } }
for (const m of ["authorize", "security", "claim", "activation", "release"]) await build({ entryPoints: [path.join(here, `../src/${m}.ts`)], bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], plugins: [workersStub], outfile: path.join(dir, `${m}.mjs`), logLevel: "silent" })
const { authorizeHandler } = await import(pathToFileURL(path.join(dir, "authorize.mjs")).href)
const { sealSession } = await import(pathToFileURL(path.join(dir, "security.mjs")).href)
const { AuthzClaim } = await import(pathToFileURL(path.join(dir, "claim.mjs")).href)
const { activateOnExchange } = await import(pathToFileURL(path.join(dir, "activation.mjs")).href)
const { releaseConnection } = await import(pathToFileURL(path.join(dir, "release.mjs")).href)

const PROD = "https://mcp.sedra.one"
const KEY = "k".repeat(40)
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback"
const LOOPBACK_CB = "http://127.0.0.1:43123/callback"
const GOOGLE = "123456789012-dummywebclientid000000000000000.apps.googleusercontent.com"
const sha = (s) => createHash("sha256").update(s).digest("hex")

/* ------------------------------------------------------------ stubs */

const core = { calls: [], authorizeDelay: 0, existing: [], refreshes: 0 }
let clock = 0 // ms added to Date.now() (the repeat window)
const realNow = Date.now
Date.now = () => realNow() + clock
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
globalThis.fetch = async (url, init) => {
  const u = String(url)
  const body = init?.body ? JSON.parse(init.body) : null
  core.calls.push({ path: new URL(u).pathname, body, headers: new Headers(init?.headers ?? {}) })
  if (u.endsWith("/sedra/app/auth/providers")) return Response.json({ providers: [{ id: "google" }], email: { available: true } })
  if (u.endsWith("/sedra/app/auth/refresh")) { core.refreshes++; return Response.json({ access_token: `acc_${core.refreshes}`, refresh_token: `fos_rt_${core.refreshes}`, expires_in: 900 }) }
  if (u.endsWith("/sedra/app/auth/google")) return Response.json({ access_token: "acc_g", refresh_token: "fos_rt_g", expires_in: 900 })
  if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_owner", name: "Owner" } })
  if (u.includes("/sedra/app/ai/authorization-options")) return Response.json({
    businesses: [{ tenant_id: "ten_store", name: "Foulad Store", can_authorize: true, role: "owner", existing_connections: core.existing }],
    access_levels: [{ key: "read_only", label: { en: "Read only", ar: "قراءة فقط" }, default: true, scopes: [{ scope: "catalog:read", en: "Read products", ar: "قراءة", group: "catalog" }] }, { key: "assistant", label: { en: "Assistant", ar: "مساعد" }, default: false, scopes: [{ scope: "catalog:read", en: "Read products", ar: "قراءة", group: "catalog" }] }],
    human_only: [],
  })
  if (u.endsWith("/sedra/app/ai/authorizations")) {
    if (core.authorizeDelay) await sleep(core.authorizeDelay)
    const n = core.calls.filter((c) => c.path === "/sedra/app/ai/authorizations").length
    return Response.json({ token: `sdr_ai_pending_${n}`, connection: { id: `apic_${n}`, name: "Claude", status: "pending", tenant: { id: "ten_store", name: "Foulad Store" } } })
  }
  // The catalog lookup the gateway made before this fix (identity of an already active credential).
  if (u.endsWith("/sedra/agent/capabilities")) return Response.json({ actor: { id: "apic_1", name: "Claude", scopes: [], memberships: {} }, capabilities: [] })
  if (u.endsWith("/sedra/agent/connect/activate")) return core.activate ?? Response.json({ id: "apic_1", status: "active" })
  if (u.endsWith("/sedra/agent/connect/release")) return Response.json({ id: body.id, status: "revoked" })
  return Response.json({})
}
const coreCalls = (p) => core.calls.filter((c) => c.path === p)

function kv() {
  const m = new Map()
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) }, _m: m }
}
/** A Durable Object namespace running the real AuthzClaim class; requests to one object run one at a time. */
function claimNamespace() {
  const objects = new Map()
  return {
    idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) {
        const data = new Map()
        const storage = { get: async (k) => data.get(k), put: async (k, v) => { data.set(k, v) }, deleteAll: async () => data.clear(), setAlarm: async () => {} }
        objects.set(id, { obj: new AuthzClaim({ storage }), queue: Promise.resolve() })
      }
      const o = objects.get(id)
      return { fetch: (u, init) => { const run = o.queue.then(() => o.obj.fetch(new Request(u, init))); o.queue = run.catch(() => {}); return run } }
    },
  }
}
function oauthProvider(redirect) {
  const p = { completed: [] }
  p.parseAuthRequest = async (req) => { const q = new URL(req.url).searchParams; return { clientId: q.get("client_id"), redirectUri: q.get("redirect_uri") ?? redirect, scope: ["sedra"], state: "claude-state" } }
  p.describeConsent = async () => ({ clientName: "Claude", clientDomain: "claude.ai" })
  p.completeAuthorization = async (o) => { p.completed.push(o); return { redirectTo: `${o.request.redirectUri}?code=CODE_${p.completed.length}&state=claude-state` } }
  return p
}
async function env(redirect = CLAUDE_CB) {
  return { OAUTH_KV: kv(), AUTHZ_CLAIM: claimNamespace(), OAUTH_PROVIDER: oauthProvider(redirect), PUBLIC_URL: PROD, ANON_DAILY_PER_IP: "100000", ANON_DAILY_BUDGET: "100000", FOULAD_API_URL: "https://api.sedra.test", SESSION_ENCRYPTION_KEY: KEY, GOOGLE_WEB_CLIENT_ID: GOOGLE }
}
function reset() { core.calls.length = 0; core.authorizeDelay = 0; core.existing = []; core.refreshes = 0; core.activate = undefined; clock = 0 }

/** A browser: keeps cookies from Set-Cookie (Max-Age=0 removes) and sends them back. */
function browser(e) {
  const jar = new Map()
  const send = async (method, p, fields, headers = {}) => {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers }
    let body
    if (fields) {
      body = new URLSearchParams()
      for (const [k, v] of Array.isArray(fields) ? fields : Object.entries(fields)) body.append(k, v)
      h["content-type"] = "application/x-www-form-urlencoded"
      h.origin ??= PROD
      h["sec-fetch-site"] ??= "same-origin"
    }
    const res = await authorizeHandler.fetch(new Request(PROD + p, { method, headers: h, body }), e)
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [nv] = c.split(";"); const i = nv.indexOf("=")
      if (/Max-Age=0\b/.test(c)) jar.delete(nv.slice(0, i)); else jar.set(nv.slice(0, i), nv.slice(i + 1))
    }
    return { status: res.status, location: res.headers.get("location"), text: await res.text() }
  }
  return { jar, get: (p, h) => send("GET", p, null, h), post: (p, f, h) => send("POST", p, f, h) }
}
/** A signed-in browser session (as after an earlier sign-in): access token still cached, or expired with `stale`. */
async function signedIn(e, b, o = {}) {
  const sid = (o.sid ?? "s").repeat(40).slice(0, 40)
  const now = realNow()
  await e.OAUTH_KV.put(`sess:${sid}`, await sealSession({ refresh: "fos_rt_0", access: "acc_0", access_exp: o.stale ? now - 1000 : now + 240_000, user_id: "usr_owner", created_at: now, seen_at: now }, KEY))
  b.jar.set("__Host-sedra_sid", sid)
  return sid
}
const field = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1]
const authorizeUrl = (redirect = CLAUDE_CB) => `/authorize?${new URLSearchParams({ response_type: "code", client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirect_uri: redirect, state: "claude-state" })}`
/** Claude opens /authorize; the signed-in person lands on the consent page. */
async function openConsent(b, redirect) {
  const a = await b.get(authorizeUrl(redirect))
  assert.equal(a.status, 302, "signed in: straight to consent")
  const c = await b.get(new URL(a.location).pathname + new URL(a.location).search)
  assert.equal(c.status, 200)
  return { s: field(c.text, "s"), csrf: field(c.text, "csrf"), html: c.text }
}
const allow = (b, f, extra = []) => b.post("/authorize/consent", [["s", f.s], ["csrf", f.csrf], ["tenant", "ten_store"], ["access", "read_only"], ["scope", "catalog:read"], ["days", "90"], ["decision", "approve"], ...extra])
const codeIn = (r) => (r.location ?? r.text).match(/code=(CODE_\d+)/)?.[1] ?? null
async function logs(fn) {
  const lines = [], orig = console.log
  console.log = (...a) => { lines.push(a.join(" ")) }
  try { return { result: await fn(), lines } } finally { console.log = orig }
}
/**
 * The code an Allow answer leads to: a direct 302 to the callback, or (web callbacks, after this fix) a 303 to the
 * "Connected" page that continues to it.
 */
async function doneCode(b, r) {
  if (r.status === 302) return { code: codeIn(r), html: "" }
  assert.equal(r.status, 303, `Allow answers 302 or 303 (${r.status})`)
  assert.match(r.location, /^\/authorize\/done\?s=/)
  const d = await b.get(r.location)
  assert.equal(d.status, 200)
  return { code: codeIn(d), html: d.text }
}

/* ------------------------------------------------------------ the incident */

test("incident replay: Allow, then Allow again 11 s later on the same page: the same redirect, one code, one Core authorization", async () => {
  reset()
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  const first = await allow(b, f)
  const one = await doneCode(b, first)
  assert.equal(one.code, "CODE_1")
  clock = 11_000 // the owner taps Allow again
  const { result: second, lines } = await logs(() => allow(b, f))
  assert.notEqual(second.status, 400, "before the fix: 400 expired (state_not_found)")
  const two = await doneCode(b, second)
  assert.equal(two.code, "CODE_1", "the same code, never a second one")
  assert.equal(e.OAUTH_PROVIDER.completed.length, 1, "one OAuth grant")
  assert.equal(coreCalls("/sedra/app/ai/authorizations").length, 1, "one Core authorization")
  assert.ok(lines.some((l) => l.includes('"event":"mcp_authorize_repeat"')), "the repeat is logged")
  assert.ok(!lines.some((l) => l.includes("mcp_authorize_error")), "no error page")
})

test("Allow shows Connected at once and continues to the registered redirect URI exactly (meta refresh, no script, a button)", async () => {
  reset()
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  const r = await allow(b, f)
  assert.equal(r.status, 303)
  const one = await doneCode(b, r)
  assert.ok(one.html.includes(`<meta http-equiv="refresh" content="0;url=${CLAUDE_CB}?code=CODE_1&amp;state=claude-state">`))
  assert.ok(one.html.includes(`<a class="button" href="${CLAUDE_CB}?code=CODE_1&amp;state=claude-state">Continue to Claude</a>`))
  assert.ok(one.html.includes("Do not approve again"))
  assert.ok(!one.html.includes("<script"))
})

test("double tap (concurrent POSTs): both get the same outcome; one Core authorization", async () => {
  reset()
  core.authorizeDelay = 120
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  const [x, y] = await Promise.all([allow(b, f), allow(b, f)])
  assert.equal((await doneCode(b, x)).code, "CODE_1")
  assert.equal((await doneCode(b, y)).code, "CODE_1")
  assert.equal(coreCalls("/sedra/app/ai/authorizations").length, 1)
  assert.equal(e.OAUTH_PROVIDER.completed.length, 1)
})

test("second POST while the first is still at Core: it waits for the first outcome instead of answering expired", async () => {
  reset()
  core.authorizeDelay = 400
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  const p1 = allow(b, f)
  await sleep(80) // the first has claimed and deleted the state; Core is still working
  const p2 = allow(b, f)
  const [x, y] = await Promise.all([p1, p2])
  assert.equal((await doneCode(b, x)).code, "CODE_1")
  assert.equal((await doneCode(b, y)).code, "CODE_1")
  assert.equal(coreCalls("/sedra/app/ai/authorizations").length, 1)
})

test("loopback and app-scheme callbacks keep the direct 302; a repeat never sends the code again", async () => {
  reset()
  const e = await env(LOOPBACK_CB), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b, LOOPBACK_CB)
  const x = await allow(b, f)
  assert.equal(x.status, 302)
  assert.equal(x.location, `${LOOPBACK_CB}?code=CODE_1&state=claude-state`)
  const y = await allow(b, f)
  assert.equal(y.status, 200)
  assert.equal(y.location, null)
  assert.equal(codeIn(y), null, "no code on a repeat")
  assert.ok(!y.text.includes(LOOPBACK_CB))
  assert.match(y.text, /This approval was already sent to Claude\. Return to Claude\. If it did not connect, start the connection again there\./)
  assert.equal(e.OAUTH_PROVIDER.completed.length, 1)
  assert.equal(coreCalls("/sedra/app/ai/authorizations").length, 1)
})

/* ------------------------------------------------------------ never weaker */

test("a repeat from another browser (other session), with a wrong CSRF token, a changed login binding, a signed-out session or after 60 s: expired, never the code", async () => {
  const cases = {
    "another browser": async (e, b, f) => { const other = browser(e); await signedIn(e, other, { sid: "o" }); other.jar.set("__Host-sedra_login", b.jar.get("__Host-sedra_login")); return allow(other, f) },
    "no session cookie": async (e, b, f) => { const other = browser(e); other.jar.set("__Host-sedra_login", b.jar.get("__Host-sedra_login")); return allow(other, f) },
    "wrong CSRF token": async (e, b, f) => allow(b, { ...f, csrf: "x".repeat(32) }),
    "changed login binding": async (e, b, f) => { b.jar.set("__Host-sedra_login", "otherStateA0123456789abcdefg"); return allow(b, f) },
    "signed out": async (e, b, f) => { await e.OAUTH_KV.delete(`sess:${b.jar.get("__Host-sedra_sid")}`); return allow(b, f) },
    "after 60 s": async (e, b, f) => { clock = 61_000; return allow(b, f) },
  }
  for (const [name, repeat] of Object.entries(cases)) {
    reset()
    const e = await env(), b = browser(e)
    await signedIn(e, b)
    const f = await openConsent(b)
    await doneCode(b, await allow(b, f))
    const { result: r, lines } = await logs(() => repeat(e, b, f))
    assert.equal(r.status, 400, `${name}: ${r.status}`)
    assert.equal(codeIn(r), null, `${name}: no code`)
    assert.ok(lines.some((l) => l.includes('"kind":"expired"') && l.includes('"reason":"state_not_found"')), `${name}: expired, state_not_found`)
    assert.equal(e.OAUTH_PROVIDER.completed.length, 1, `${name}: one grant`)
  }
})

test("the Connected page is only for the browser that approved, and only within the window", async () => {
  reset()
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  const r = await allow(b, f)
  const other = browser(e)
  await signedIn(e, other, { sid: "o" })
  other.jar.set("__Host-sedra_login", b.jar.get("__Host-sedra_login"))
  const stolen = await other.get(r.location)
  assert.equal(stolen.status, 400)
  assert.equal(codeIn(stolen), null)
  clock = 61_000
  const late = await b.get(r.location)
  assert.equal(late.status, 400)
  assert.equal(codeIn(late), null)
})

test("once the assistant exchanged the code, a repeat shows Connected without the code (a used code is never handed out again)", async () => {
  reset()
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  await doneCode(b, await allow(b, f))
  const grant = e.OAUTH_PROVIDER.completed[0]
  assert.equal(grant.props.activation, "pending")
  const out = await activateOnExchange(e, grant.props)
  assert.deepEqual(Object.keys(out.newProps).sort(), ["actorId", "actorName", "apiToken"])
  clock = 120_000 // even past the code window: the page only says it is connected
  const again = await doneCode(b, await allow(b, f))
  assert.equal(again.code, null)
  assert.match(again.html, /Claude is connected\. You can close this page and return to Claude\./)
  assert.ok(!again.html.includes("http-equiv"))
})

/* ------------------------------------------------------------ other candidates: none consumes the state */

test("after a Sedra session refresh (16:43:34) the session id is unchanged and Allow succeeds", async () => {
  reset()
  const e = await env(), b = browser(e)
  const sid = await signedIn(e, b, { stale: true })
  const f = await openConsent(b)
  assert.equal(core.refreshes, 1, "the consent page refreshed the Sedra session")
  assert.equal(b.jar.get("__Host-sedra_sid"), sid, "same gateway session id")
  assert.equal(JSON.parse(e.OAUTH_KV._m.get(`authz:${f.s}`)).sid, sid, "the state stays bound to it")
  assert.equal((await doneCode(b, await allow(b, f))).code, "CODE_1")
})

test("after a Google sign-in redirect (login binding used up) Allow succeeds, and a repeat too", async () => {
  reset()
  const e = await env(), b = browser(e)
  const a = await b.get(authorizeUrl())
  assert.equal(a.status, 200, "sign-in page")
  const s = field(a.text, "s")
  const gnonce = JSON.parse(e.OAUTH_KV._m.get(`authz:${s}`)).google_nonce
  b.jar.set("g_csrf_token", "gcsrf")
  const token = `h.${Buffer.from(JSON.stringify({ nonce: sha(gnonce) })).toString("base64url")}.sig`
  const g = await b.post("/authorize/google", { credential: token, g_csrf_token: "gcsrf" }, { origin: "https://accounts.google.com", "sec-fetch-site": "cross-site" })
  assert.equal(g.status, 303)
  assert.ok(b.jar.get("__Host-sedra_sid"), "session cookie set")
  const c = await b.get(g.location)
  assert.equal(c.status, 200)
  const f = { s: field(c.text, "s"), csrf: field(c.text, "csrf") }
  assert.equal((await doneCode(b, await allow(b, f))).code, "CODE_1")
  assert.equal((await doneCode(b, await allow(b, f))).code, "CODE_1")
})

test("after the empty-permissions re-render (#87) the state is intact and Allow succeeds", async () => {
  reset()
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  const none = await b.post("/authorize/consent", [["s", f.s], ["csrf", f.csrf], ["tenant", "ten_store"], ["access", "read_only"], ["days", "90"], ["decision", "approve"]])
  assert.equal(none.status, 400)
  assert.ok(e.OAUTH_KV._m.has(`authz:${f.s}`), "state kept")
  assert.equal(coreCalls("/sedra/app/ai/authorizations").length, 0)
  assert.equal((await doneCode(b, await allow(b, f))).code, "CODE_1")
})

/* ------------------------------------------------------------ Core contract */

test("Allow asks Core for one pending connection per authorization (idempotency key) and replaces by default", async () => {
  reset()
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  await allow(b, f)
  const body = coreCalls("/sedra/app/ai/authorizations")[0].body
  assert.equal(body.idempotency_key, sha(`mcp-authz:${f.s}`))
  assert.equal(body.activate_on_exchange, true)
  assert.equal(body.connection_mode, "replace")
  assert.ok(!("replace_connection_id" in body))
  // No capability call before the code exists: the pending credential cannot call Sedra yet.
  assert.equal(coreCalls("/sedra/agent/capabilities").length, 0)
  const grant = e.OAUTH_PROVIDER.completed[0]
  assert.match(grant.userId, /^apic_1\.[A-Za-z0-9_-]{22}$/, "signed grant user id (grant-id.ts)")
  assert.deepEqual({ activation: grant.props.activation, authz: grant.props.authz, apiToken: grant.props.apiToken }, { activation: "pending", authz: f.s, apiToken: "sdr_ai_pending_1" })
})

test("the consent page offers Replace (default) or Add when this app is already connected, in English and Arabic", async () => {
  reset()
  core.existing = [{ id: "apic_old", name: "Claude", access: "read_only", connected_at: "2026-11-30T16:44:42Z", authorized_by_me: true }]
  for (const [lang, replace, add] of [["en", "Replace the existing connection", "Add another connection"], ["ar", "استبدال الربط الحالي", "إضافة ربط آخر"]]) {
    const e = await env(), b = browser(e)
    await signedIn(e, b)
    const a = await b.get(`${authorizeUrl()}&ui_locales=${lang}`)
    const c = await b.get(new URL(a.location).pathname + new URL(a.location).search)
    assert.ok(c.text.includes(`<input type="radio" name="connection" value="replace" checked><span>${replace}`), `${lang} replace`)
    assert.ok(c.text.includes(`<input type="radio" name="connection" value="add"><span>${add}`), `${lang} add`)
  }
  const e = await env(), b = browser(e)
  await signedIn(e, b)
  const f = await openConsent(b)
  await allow(b, f, [["connection", "add"]])
  assert.equal(coreCalls("/sedra/app/ai/authorizations").at(-1).body.connection_mode, "add")
})

test("token endpoint: a pending connection is activated at code exchange; refused or unreachable fails the exchange", async () => {
  reset()
  const e = await env()
  assert.equal(await activateOnExchange(e, { apiToken: "sdr_ai_x" }), undefined, "nothing to activate")
  assert.equal(coreCalls("/sedra/agent/connect/activate").length, 0)
  core.activate = Response.json({ error: { code: "conflict" } }, { status: 409 })
  await assert.rejects(activateOnExchange(e, { apiToken: "sdr_ai_x", activation: "pending" }), (err) => err.code === "invalid_grant" || /invalid_grant/.test(String(err.error ?? err.code ?? err.message)))
  core.activate = new Response("down", { status: 503 })
  await assert.rejects(activateOnExchange(e, { apiToken: "sdr_ai_x", activation: "pending" }), (err) => /temporarily_unavailable/.test(String(err.code ?? err.error ?? err.message)))
  const call = coreCalls("/sedra/agent/connect/activate")[0]
  assert.equal(call.body && JSON.stringify(call.body), "{}")
})

/* ------------------------------------------------------------ review of #88 */

test("activation carries the token endpoint caller's IP, signed like every gateway call to Core", async () => {
  reset()
  const e = { ...(await env()), MCP_GATEWAY_SHARED_SECRET: "g".repeat(40), REQUEST_CLIENT_IP: "203.0.113.9" }
  await activateOnExchange(e, { apiToken: "sdr_ai_x", activation: "pending" })
  const h = coreCalls("/sedra/agent/connect/activate")[0].headers
  assert.equal(h.get("x-sedra-client-ip"), "203.0.113.9")
  assert.match(h.get("x-sedra-client-ip-ts"), /^\d{10}$/)
  const want = createHmac("sha256", "g".repeat(40)).update(`203.0.113.9.${h.get("x-sedra-client-ip-ts")}`).digest("base64url")
  assert.equal(h.get("x-sedra-client-ip-sig"), want)
})

test("release: signed, 5 s timeout, and a failure is logged with a reference and no secrets", async () => {
  reset()
  const SECRET = "g".repeat(40)
  const e = { ...(await env()), MCP_GATEWAY_SHARED_SECRET: SECRET }
  assert.equal(await releaseConnection(e, "apic_7"), true)
  const [call] = coreCalls("/sedra/agent/connect/release")
  assert.deepEqual(call.body, { id: "apic_7" })
  const ts = call.headers.get("x-sedra-release-ts")
  assert.equal(call.headers.get("x-sedra-release-sig"), createHmac("sha256", SECRET).update(`release:apic_7.${ts}`).digest("base64url"))
  assert.equal(await releaseConnection(await env(), "apic_7"), false, "without the shared secret nothing is sent")
  assert.equal(coreCalls("/sedra/agent/connect/release").length, 1)
  const realFetch = globalThis.fetch
  let signal
  globalThis.fetch = async (_u, init) => { signal = init.signal; throw Object.assign(new Error("connect failed"), { name: "TypeError" }) }
  try {
    const { result, lines } = await logs(() => releaseConnection(e, "apic_8"))
    assert.equal(result, false)
    assert.ok(signal instanceof AbortSignal, "the release call has a timeout signal")
    const line = lines.map((l) => JSON.parse(l)).find((x) => x.event === "mcp_grant_release_failed")
    assert.ok(line, "failure logged")
    assert.match(line.ref, /^[0-9a-f-]{36}$/)
    assert.equal(line.connection_id, "apic_8")
    for (const secret of [SECRET, "x-sedra-release-sig"]) assert.ok(!lines.join("\n").includes(secret), `no ${secret} in logs`)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("activation refused by Core (409, e.g. revoked at the same moment) fails the token exchange with invalid_grant", async () => {
  reset()
  const e = await env()
  core.activate = Response.json({ error: { code: "conflict", details: { reason: "revoked" } } }, { status: 409 })
  await assert.rejects(activateOnExchange(e, { apiToken: "sdr_ai_x", activation: "pending", authz: "stateA0123456789abcdefgh" }), (err) => err.code === "invalid_grant")
})
