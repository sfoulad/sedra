/**
 * Token refresh works immediately and revocation takes effect immediately (owner requirement, after acceptance run
 * 46497127961 failed M6 and M7 following #88).
 *
 * Root cause: Workers KV caches a read in each location for at least 60 s. A put or delete drops the local copy, but
 * central storage changes a moment later; a read in that moment fetches the OLD value and keeps it for 60 s. The OAuth
 * library keeps grants and tokens only in KV, so in one location:
 *  - a refresh right after the code exchange can see the pre-exchange grant: invalid_grant "Invalid refresh token"
 *    (M6). #88's grant guard made this certain: it read the grant right after the library's write;
 *  - a revoked access token, or a revoked grant, can still be accepted for up to a minute (M7), and a replayed code
 *    can even be accepted again.
 *
 * Fix (consistent-kv.ts): the library's grant and token records are also kept in one Durable Object per connection,
 * written first and read first; KV serves only records written before that existed.
 *
 * These tests run the real OAuth library (@cloudflare/workers-oauth-provider) against a KV that behaves as above,
 * with no waiting between requests. A control test shows the same sequence failing on plain KV. Offline.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consistent-kv-"))
const workersStub = { name: "workers-stub", setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" })); b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}", loader: "js" })) } }
await build({ stdin: { contents: 'export { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider"', resolveDir: path.join(here, "..") }, bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], plugins: [workersStub], outfile: path.join(dir, "oauth.mjs"), logLevel: "silent" })
for (const m of ["consistent-kv", "claim", "session-binding", "bearer-check", "refresh-rotation"]) await build({ entryPoints: [path.join(here, `../src/${m}.ts`)], bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], plugins: [workersStub], outfile: path.join(dir, `${m}.mjs`), logLevel: "silent" })
const { OAuthAuthorizationServer } = await import(pathToFileURL(path.join(dir, "oauth.mjs")).href)
const { withConsistentKv } = await import(pathToFileURL(path.join(dir, "consistent-kv.mjs")).href)
const { AuthzClaim } = await import(pathToFileURL(path.join(dir, "claim.mjs")).href)
const { tokenEndpointGate } = await import(pathToFileURL(path.join(dir, "bearer-check.mjs")).href)
const { withRotation } = await import(pathToFileURL(path.join(dir, "refresh-rotation.mjs")).href)
const { bindSessions } = await import(pathToFileURL(path.join(dir, "session-binding.mjs")).href)
/** A Sedra connection id as Core makes them: "apic_" + a ULID. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const connId = () => `apic_${[...randomBytes(26)].map((b) => CROCKFORD[b % 32]).join("")}`

const ORIGIN = "https://mcp.sedra.one", MCP = `${ORIGIN}/mcp`, REDIRECT = "http://127.0.0.1:43123/callback"
const PROPAGATION_MS = 40, CACHE_TTL_MS = 60_000
let offset = 0
const realNow = Date.now
Date.now = () => realNow() + offset
const advance = (ms) => { offset += ms }
const b64u = (b) => Buffer.from(b).toString("base64url")

/**
 * Workers KV as seen from one location. Central storage applies a write PROPAGATION_MS after it is made; a get that
 * misses the local cache reads central storage as it is at that moment and caches the result for CACHE_TTL_MS; a
 * put or delete drops the local copy. `list` reads central storage and never touches the cache.
 */
function edgeKv() {
  const versions = new Map(), cache = new Map()
  const central = (k, now = Date.now()) => (versions.get(k) ?? []).filter((x) => x.visibleAt <= now).at(-1)?.value ?? null
  const live = (x) => (x && (!x.expires || x.expires > Date.now()) ? x.v : null)
  const write = (k, value, o) => {
    cache.delete(k)
    const expires = o?.expirationTtl ? Date.now() + o.expirationTtl * 1000 : o?.expiration ? o.expiration * 1000 : null
    versions.set(k, [...(versions.get(k) ?? []), { value: value === null ? null : { v: value, expires }, visibleAt: Date.now() + PROPAGATION_MS }])
  }
  return {
    get: async (k, o) => {
      let c = cache.get(k)
      if (!c || c.until <= Date.now()) { c = { value: central(k), until: Date.now() + CACHE_TTL_MS }; cache.set(k, c) }
      const v = live(c.value)
      if (v === null) return null
      return (typeof o === "string" ? o : o?.type) === "json" ? JSON.parse(v) : v
    },
    put: async (k, v, o) => write(k, String(v), o),
    delete: async (k) => write(k, null),
    list: async ({ prefix = "" } = {}) => ({ keys: [...versions.keys()].filter((k) => k.startsWith(prefix) && live(central(k)) !== null).sort().map((name) => ({ name })), list_complete: true }),
  }
}
/** Durable Objects running the real AuthzClaim class (serialized per object); `runAlarms` fires due alarms. */
function claimNamespace(envRef) {
  const objects = new Map()
  return {
    objects,
    idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) {
        const data = new Map()
        const o = { data, alarmAt: null, queue: Promise.resolve(), down: false }
        const storage = {
          get: async (k) => data.get(k), put: async (k, v) => { data.set(k, v) },
          delete: async (k) => { for (const x of [].concat(k)) data.delete(x) }, deleteAll: async () => { data.clear(); o.alarmAt = null },
          list: async ({ prefix = "" } = {}) => new Map([...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
          setAlarm: async (t) => { o.alarmAt = t },
        }
        o.obj = new AuthzClaim({ storage }, envRef())
        objects.set(id, o)
      }
      const o = objects.get(id)
      return { fetch: (u, init) => { if (o.down || objects.down) return Promise.reject(new Error("object unreachable")); const run = o.queue.then(() => o.obj.fetch(new Request(u, init))); o.queue = run.catch(() => {}); return run } }
    },
    runAlarms: async () => { for (const o of objects.values()) if (o.alarmAt !== null && o.alarmAt <= Date.now()) { o.alarmAt = null; await o.obj.alarm() } },
  }
}

const released = []
let releaseAnswer = () => Response.json({ status: "revoked" })
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith("/sedra/agent/connect/release")) { const id = JSON.parse(init.body).id; released.push(id); return releaseAnswer(id) }
  return Response.json({})
}

/** The gateway's authorization server; `wrap: false` is plain Workers KV (the control). */
async function setup({ wrap = true } = {}) {
  let raw
  raw = { OAUTH_KV: edgeKv(), AUTHZ_CLAIM: claimNamespace(() => raw), FOULAD_API_URL: "https://api.sedra.test", MCP_GATEWAY_SHARED_SECRET: "g".repeat(40), PUBLIC_URL: ORIGIN }
  const env = wrap ? withConsistentKv(raw) : raw
  const server = new OAuthAuthorizationServer({
    issuer: ORIGIN, resources: [MCP, ORIGIN], defaultResource: MCP, legacyGrantResource: MCP,
    authorizeEndpoint: "/authorize", tokenEndpoint: "/token", clientRegistrationEndpoint: "/register", scopesSupported: ["sedra"],
    accessTokenTTL: 3600, refreshTokenTTL: 30 * 86400, tokenExchangeCallback: async () => undefined,
  })
  // The token endpoint as index.ts wires it: the gate (refresh rotation check included), then the library. The plain-KV
  // control has neither: it is the library alone.
  const run = (req) => server.fetch(req, env, { waitUntil() {}, passThroughOnException() {} })
  const as = wrap ? async (req) => (await tokenEndpointGate(env, req)) ?? (await withRotation(env, req, () => run(req.clone()))) : run
  const reg = await (await as(new Request(`${ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "QA", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) }))).json()
  advance(PROPAGATION_MS * 3) // client records are not covered; the person opens the sign-in page later anyway
  return { raw, env, server, as, clientId: reg.client_id }
}
async function approve(s, userId = connId()) {
  const verifier = b64u(randomBytes(32)), challenge = b64u(createHash("sha256").update(verifier).digest())
  const api = s.server.getOAuthApi(s.env)
  const oauthReq = await api.parseAuthRequest(new Request(`${ORIGIN}/authorize?${new URLSearchParams({ response_type: "code", client_id: s.clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st", scope: "sedra", resource: MCP })}`))
  const { redirectTo } = await api.completeAuthorization({ request: oauthReq, userId, metadata: { label: "QA" }, scope: ["sedra"], props: { apiToken: "sdr_ai_x", actorId: userId } })
  return { code: new URL(redirectTo).searchParams.get("code"), verifier, userId }
}
const tokenCall = async (s, fields) => { const r = await s.as(new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) })); return { status: r.status, json: await r.json().catch(() => null) } }
const exchange = (s, a) => tokenCall(s, { grant_type: "authorization_code", code: a.code, redirect_uri: REDIRECT, client_id: s.clientId, code_verifier: a.verifier, resource: MCP })
const refresh = (s, rt) => tokenCall(s, { grant_type: "refresh_token", refresh_token: rt, client_id: s.clientId, resource: MCP })
const revoke = (s, token, hint) => tokenCall(s, { token, client_id: s.clientId, ...(hint ? { token_type_hint: hint } : {}) })
const valid = async (s, at) => (await s.server.validateToken(MCP, at, s.env)) !== null

/* ------------------------------------------------------------ root cause (control: plain Workers KV) */

test("control: on plain Workers KV the same immediate sequences fail (the root cause)", async () => {
  const s = await setup({ wrap: false })
  const a = await approve(s)
  advance(PROPAGATION_MS * 3) // on plain KV even the exchange needs the grant write to have propagated
  const t = await exchange(s, a)
  assert.equal(t.status, 200)
  const r = await refresh(s, t.json.refresh_token)
  assert.equal(r.status, 400)
  assert.deepEqual(r.json, { error: "invalid_grant", error_description: "Invalid refresh token" }, "M6's exact production error")

  const s2 = await setup({ wrap: false })
  const a2 = await approve(s2)
  advance(PROPAGATION_MS * 3)
  const t2 = await exchange(s2, a2)
  advance(PROPAGATION_MS * 3)
  assert.equal(await valid(s2, t2.json.access_token), true)
  assert.equal((await revoke(s2, t2.json.access_token)).status, 200)
  assert.equal(await valid(s2, t2.json.access_token), true, "M7: the revoked access token is still accepted (cached)")
})

/* ------------------------------------------------------------ immediate refresh and revocation */

test("M6: a refresh immediately after the code exchange (0 s, same location) succeeds, and again right after", async () => {
  const s = await setup()
  const t = await exchange(s, await approve(s))
  assert.equal(t.status, 200, JSON.stringify(t.json))
  const r1 = await refresh(s, t.json.refresh_token)
  assert.equal(r1.status, 200, JSON.stringify(r1.json))
  assert.equal(await valid(s, r1.json.access_token), true, "the new access token works at once")
  const r2 = await refresh(s, r1.json.refresh_token)
  assert.equal(r2.status, 200, JSON.stringify(r2.json))
  assert.equal((await refresh(s, t.json.refresh_token)).status, 400, "two generations back is refused at once")
})

test("M7: an RFC 7009 revocation of the access token takes effect on the very next request", async () => {
  released.length = 0
  const s = await setup()
  const t = await exchange(s, await approve(s))
  assert.equal(await valid(s, t.json.access_token), true) // also fills the KV cache with the token
  assert.equal((await revoke(s, t.json.access_token)).status, 200)
  assert.equal(await valid(s, t.json.access_token), false)
  assert.equal((await refresh(s, t.json.refresh_token)).status, 200, "the grant stays: refresh still works")
  await s.raw.AUTHZ_CLAIM.runAlarms()
  assert.deepEqual(released, [], "an access-token revocation keeps the connection")
})

test("revoking the refresh token ends the grant at once (refresh and access token refused) and releases the connection", async () => {
  released.length = 0
  const s = await setup()
  const a = await approve(s)
  const t = await exchange(s, a)
  assert.equal(await valid(s, t.json.access_token), true)
  assert.equal((await revoke(s, t.json.refresh_token, "refresh_token")).status, 200)
  assert.equal((await refresh(s, t.json.refresh_token)).status, 400)
  assert.equal(await valid(s, t.json.access_token), false, "the grant's access tokens are gone too")
  await s.raw.AUTHZ_CLAIM.runAlarms()
  assert.deepEqual(released, [a.userId])
})

test("a replayed code is refused at once; the library revokes the grant and the connection is released", async () => {
  released.length = 0
  const s = await setup()
  const a = await approve(s)
  const t = await exchange(s, a)
  const replay = await exchange(s, a)
  assert.equal(replay.status, 400)
  assert.equal(replay.json.error, "invalid_grant")
  assert.equal(await valid(s, t.json.access_token), false)
  assert.equal((await refresh(s, t.json.refresh_token)).status, 400)
  await s.raw.AUTHZ_CLAIM.runAlarms()
  assert.deepEqual(released, [a.userId])
})

test("the release is retried when Core does not answer, then given up after three attempts", async () => {
  released.length = 0
  const s = await setup()
  const a = await approve(s)
  const t = await exchange(s, a)
  const realFetch = globalThis.fetch
  let tries = 0
  globalThis.fetch = async () => { tries++; throw new TypeError("down") }
  try {
    await revoke(s, t.json.refresh_token, "refresh_token")
    for (let i = 0; i < 4; i++) { await s.raw.AUTHZ_CLAIM.runAlarms(); advance(10 * 60_000 + 1) }
  } finally { globalThis.fetch = realFetch }
  assert.equal(tries, 3)
})

test("records written before this change (KV only) keep working, and their revocation is immediate too", async () => {
  released.length = 0
  const s = await setup({ wrap: false })
  const a = await approve(s)
  advance(PROPAGATION_MS * 3)
  const t = await exchange(s, a)
  advance(CACHE_TTL_MS + PROPAGATION_MS) // issued long before the deploy
  const env = withConsistentKv(s.raw)
  const w = { ...s, env, as: async (req) => (await tokenEndpointGate(env, req)) ?? (await withRotation(env, req, () => s.server.fetch(req.clone(), env, { waitUntil() {} }))) }
  assert.equal(await valid(w, t.json.access_token), true, "read from KV")
  const r = await refresh(w, t.json.refresh_token)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal((await refresh(w, r.json.refresh_token)).status, 200, "and at once again")
  assert.equal((await revoke(w, t.json.access_token)).status, 200)
  assert.equal(await valid(w, t.json.access_token), false)
})

test("if the grant store cannot be reached, a grant or token is never read from a possibly stale KV copy", async () => {
  const s = await setup()
  const t = await exchange(s, await approve(s))
  s.raw.AUTHZ_CLAIM.objects.down = true
  await assert.rejects(s.server.validateToken(MCP, t.json.access_token, s.env), /unreachable/)
})

/* ------------------------------------------------------------ owner revocation in the Sedra app */

test("MCP initialize and tools/list re-check the credential with Sedra: a connection revoked in the app is refused at once", async () => {
  let live = true, checks = 0
  const inner = { fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", result: {} }), { headers: { "content-type": "application/json" } }) }
  const ns = { idFromName: (n) => n, get: () => ({ sedraCredentialMatches: async () => true, sedraBindCredential: async () => true }) }
  const h = bindSessions(inner, () => ns, { live: async () => { checks++; return live } })
  const call = (method, sid) => h.fetch(new Request(MCP, { method: "POST", headers: { "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }) }), {}, { props: { apiToken: "sdr_ai_x" }, waitUntil() {} })
  const SID = "a".repeat(64)
  assert.equal((await call("tools/list", SID)).status, 200)
  live = false // the owner disconnects the assistant in the Sedra app
  const init = await call("initialize")
  assert.equal(init.status, 401)
  assert.match(init.headers.get("www-authenticate"), /invalid_token/)
  assert.equal((await call("tools/list", SID)).status, 401)
  const before = checks
  assert.equal((await call("tools/call", SID)).status, 200, "tool calls are refused by Sedra itself, without an extra check")
  assert.equal(checks, before)
})

test("revocation latency by surface: every method that answers from the 60 s catalogue cache is refused on the very next request", async () => {
  let live = true
  const inner = { fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", result: {} }), { headers: { "content-type": "application/json" } }) }
  const ns = { idFromName: (n) => n, get: () => ({ sedraCredentialMatches: async () => true, sedraBindCredential: async () => true }) }
  const h = bindSessions(inner, () => ns, { live: async () => live })
  const SID = "b".repeat(64)
  const call = (method) => h.fetch(new Request(MCP, { method: "POST", headers: { "content-type": "application/json", "mcp-session-id": SID }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }) }), {}, { props: { apiToken: "sdr_ai_x" }, waitUntil() {} })
  const cached = ["tools/list", "resources/list", "resources/read", "prompts/list", "prompts/get"]
  for (const m of cached) assert.equal((await call(m)).status, 200, m)
  live = false
  for (const m of cached) assert.equal((await call(m)).status, 401, `${m} after revocation`)
})

/* ------------------------------------------------------------ review of #91: made-up tokens cost nothing */

test("records that are not the exact grant/token shapes never reach a connection's Durable Object", async () => {
  const s = await setup()
  let objectCalls = 0
  const get = s.raw.AUTHZ_CLAIM.get
  s.raw.AUTHZ_CLAIM.get = (id) => { const stub = get(id); return { fetch: (u, i) => { objectCalls++; return stub.fetch(u, i) } } }
  for (const k of ["token:a:b:c", "grant:a:b", `token:apic_1:${"g".repeat(16)}:${"0".repeat(64)}`, `grant:${connId()}:short`, `token:${connId()}:${"g".repeat(16)}:NOTHEX`])
    assert.equal(await s.env.OAUTH_KV.get(k), null, k)
  assert.equal(objectCalls, 0)
  await s.env.OAUTH_KV.get(`grant:${connId()}:${"g".repeat(16)}`)
  assert.equal(objectCalls, 1, "the exact shape does")
})

test("a grant issued before this deploy (KV only) is released when it is revoked; a 404 from Core is not retried", async () => {
  released.length = 0
  const s = await setup({ wrap: false })
  const a = await approve(s)
  advance(PROPAGATION_MS * 3)
  const t = await exchange(s, a)
  advance(CACHE_TTL_MS + PROPAGATION_MS)
  const env = withConsistentKv(s.raw)
  const w = { ...s, env, as: async (req) => (await tokenEndpointGate(env, req)) ?? (await withRotation(env, req, () => s.server.fetch(req.clone(), env, { waitUntil() {} }))) }
  let tries = 0
  releaseAnswer = () => { tries++; return Response.json({ error: { code: "not_found" } }, { status: 404 }) }
  try {
    assert.equal((await revoke(w, t.json.refresh_token, "refresh_token")).status, 200)
    for (let i = 0; i < 4; i++) { await s.raw.AUTHZ_CLAIM.runAlarms(); advance(10 * 60_000 + 1) }
  } finally { releaseAnswer = () => Response.json({ status: "revoked" }) }
  assert.deepEqual(released, [a.userId], "the pre-deploy grant's connection is released")
  assert.equal(tries, 1, "Core answered 404: no retry")
})
