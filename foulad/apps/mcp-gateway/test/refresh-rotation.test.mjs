/**
 * Refresh token rotation and reuse detection (finding MCP-SEC-01; refresh-rotation.ts, claim.ts).
 *
 * Offline. The real OAuth library (@cloudflare/workers-oauth-provider), the real token endpoint gate, the real
 * AuthzClaim Durable Object class (one request at a time per object, like the platform) and the real consistent KV
 * wrapper. The Sedra callback of the refresh grant is a barrier the tests control, so "two requests are both past the
 * library's read of the grant" is a fact of the test, not a hope about timing. Concurrency is real Promise.all.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refresh-rotation-"))
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
const workersStub = { name: "workers-stub", setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" })); b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}", loader: "js" })) } }
// One bundle: module state and class identity are shared, as in the Worker.
await build({
  stdin: { contents: 'export { OAuthAuthorizationServer, OAuthError } from "@cloudflare/workers-oauth-provider"; export * from "./src/bearer-check"; export * from "./src/refresh-rotation"; export { AuthzClaim } from "./src/claim"; export { withConsistentKv } from "./src/consistent-kv"', resolveDir: path.join(here, "..") },
  bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], plugins: [workersStub], outfile: path.join(dir, "all.mjs"), logLevel: "silent",
})
const M = await import(pathToFileURL(path.join(dir, "all.mjs")).href)

const ORIGIN = "https://mcp.sedra.one", MCP = `${ORIGIN}/mcp`, REDIRECT = "http://127.0.0.1:43123/callback"
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const connId = () => `apic_${[...randomBytes(26)].map((b) => CROCKFORD[b % 32]).join("")}`
const b64u = (b) => Buffer.from(b).toString("base64url")
const sha = (t) => createHash("sha256").update(t).digest("hex")
let offset = 0
const realNow = Date.now
Date.now = () => realNow() + offset
const advance = (ms) => { offset += ms }

const logs = []
const realLog = console.log
console.log = (...a) => { logs.push(a.map(String).join(" ")); }
process.on("exit", () => { console.log = realLog })
const audit = (event) => logs.filter((l) => l.includes(`"event":"${event}"`)).map((l) => JSON.parse(l))

const released = []
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith("/sedra/agent/connect/release")) { released.push(JSON.parse(init.body).id); return Response.json({ status: "revoked" }) }
  return Response.json({})
}

function kv() {
  const m = new Map()
  return { m, get: async (k, o) => { const v = m.get(k) ?? null; return v !== null && (o === "json" || o?.type === "json") ? JSON.parse(v) : v }, put: async (k, v) => { m.set(k, String(v)) }, delete: async (k) => { m.delete(k) },
    list: async ({ prefix = "" } = {}) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true }) }
}
/** Durable Objects running the real AuthzClaim class; each object handles one request at a time. */
function claimNamespace(envRef) {
  const objects = new Map()
  const ns = {
    objects, down: false, idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) {
        const data = new Map()
        const o = { data, alarmAt: null, queue: Promise.resolve() }
        o.obj = new M.AuthzClaim({ storage: {
          get: async (k) => data.get(k), put: async (k, v) => { data.set(k, structuredClone(v)) }, delete: async (k) => { for (const x of [].concat(k)) data.delete(x) }, deleteAll: async () => { data.clear(); o.alarmAt = null },
          list: async ({ prefix = "" } = {}) => new Map([...data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)])), setAlarm: async (t) => { o.alarmAt = t },
        } }, envRef())
        objects.set(id, o)
      }
      const o = objects.get(id)
      return { fetch: (u, init) => { if (ns.down) return Promise.reject(new Error("object unreachable")); const run = o.queue.then(() => o.obj.fetch(new Request(u, init))); o.queue = run.catch(() => {}); return run } }
    },
    runAlarms: async () => { for (const o of objects.values()) if (o.alarmAt !== null && o.alarmAt <= Date.now()) { o.alarmAt = null; await o.obj.alarm() } },
  }
  return ns
}

/** The gateway's token endpoint: the gate, then the library, then the conflict mapping, as index.ts wires them. */
async function setup({ guard = true } = {}) {
  logs.length = 0
  const hooks = { refresh: null, coreRevoked: false, refreshes: 0 }
  let raw
  raw = { OAUTH_KV: kv(), AUTHZ_CLAIM: claimNamespace(() => raw), FOULAD_API_URL: "https://api.sedra.test", MCP_GATEWAY_SHARED_SECRET: "g".repeat(40), PUBLIC_URL: ORIGIN }
  const env = guard ? M.withConsistentKv(raw) : raw
  const server = new M.OAuthAuthorizationServer({
    issuer: ORIGIN, resources: [MCP, ORIGIN], defaultResource: MCP, legacyGrantResource: MCP,
    authorizeEndpoint: "/authorize", tokenEndpoint: "/token", clientRegistrationEndpoint: "/register", scopesSupported: ["sedra"],
    accessTokenTTL: 3600, refreshTokenTTL: 30 * 86400,
    tokenExchangeCallback: async (opts) => {
      if (opts.grantType !== "refresh_token") return undefined
      hooks.refreshes++
      if (hooks.refresh) await hooks.refresh(opts)
      if (hooks.coreRevoked) throw new M.OAuthError("invalid_grant", { description: "This Sedra connection was disconnected or expired. Connect again." })
      return undefined
    },
  })
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const as = async (req) => {
    if (!guard) return server.fetch(req, env, ctx)
    return (await M.tokenEndpointGate(env, req)) ?? (await M.withRotation(env, req, () => server.fetch(req.clone(), env, ctx)))
  }
  const reg = async (name = "QA") => (await (await as(new Request(`${ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) }))).json()).client_id
  const s = { raw, env, server, as, hooks, clientId: await reg(), otherClientId: await reg("Other"), tokens: [] }
  return s
}
async function connect(s, userId = connId()) {
  const verifier = b64u(randomBytes(32)), challenge = b64u(createHash("sha256").update(verifier).digest())
  const api = s.server.getOAuthApi(s.env)
  const oauthReq = await api.parseAuthRequest(new Request(`${ORIGIN}/authorize?${new URLSearchParams({ response_type: "code", client_id: s.clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st", scope: "sedra", resource: MCP })}`))
  const { redirectTo } = await api.completeAuthorization({ request: oauthReq, userId, metadata: { label: "QA" }, scope: ["sedra"], props: { apiToken: "sdr_ai_synthetic", actorId: userId } })
  const code = new URL(redirectTo).searchParams.get("code")
  const t = await call(s, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: s.clientId, code_verifier: verifier, resource: MCP })
  assert.equal(t.status, 200, JSON.stringify(t.json))
  remember(s, t)
  return { userId, at: t.json.access_token, rt: t.json.refresh_token }
}
const remember = (s, r) => { for (const k of ["access_token", "refresh_token"]) if (r.json?.[k]) s.tokens.push(r.json[k]) }
const call = async (s, fields, headers = {}) => {
  const r = await s.as(new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) }))
  return { status: r.status, json: await r.json().catch(() => null) }
}
const refresh = async (s, rt, extra = {}) => { const r = await call(s, { grant_type: "refresh_token", refresh_token: rt, client_id: s.clientId, resource: MCP, ...extra }); remember(s, r); return r }
const revokeEndpoint = (s, token) => call(s, { token, client_id: s.clientId })
const valid = async (s, at) => (await s.server.validateToken(MCP, at, s.env)) !== null
const releasedOnce = async (s, userId) => { await s.raw.AUTHZ_CLAIM.runAlarms(); return released.filter((x) => x === userId).length }
/** A barrier: resolves when `n` callers have arrived; all of them continue together. */
const barrier = (n) => { let arrived = 0, open; const gate = new Promise((r) => (open = r)); return async () => { if (++arrived >= n) open(); await gate } }
/** Holds callers until `release()`; `entered` resolves when the first arrived. */
const hold = () => { let release, enter; const gate = new Promise((r) => (release = r)), entered = new Promise((r) => (enter = r)); return { wait: async () => { enter(); await gate }, release, entered } }

/* -------------------------------------------------------------------- control: the problem */

test("control: without rotation control the library accepts the same token twice and runs two live token families (MCP-SEC-01)", async () => {
  const s = await setup({ guard: false })
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  const b = await refresh(s, c.rt) // replay of the first refresh token
  assert.deepEqual([a.status, b.status], [200, 200])
  assert.notEqual(a.json.refresh_token, b.json.refresh_token)
  s.hooks.refresh = barrier(2)
  const pair = await Promise.all([refresh(s, b.json.refresh_token), refresh(s, b.json.refresh_token)])
  assert.deepEqual(pair.map((r) => r.status), [200, 200], "two simultaneous refreshes both succeed")
  assert.notEqual(pair[0].json.refresh_token, pair[1].json.refresh_token)
  assert.ok((await valid(s, pair[0].json.access_token)) && (await valid(s, pair[1].json.access_token)), "both access tokens live")
})

/* -------------------------------------------------------------------- rotation and reuse */

test("rotation: every refresh issues a new refresh token and the chain keeps working", async () => {
  const s = await setup()
  const c = await connect(s)
  let rt = c.rt
  for (let i = 0; i < 4; i++) {
    const r = await refresh(s, rt)
    assert.equal(r.status, 200)
    assert.notEqual(r.json.refresh_token, rt)
    assert.ok(await valid(s, r.json.access_token))
    rt = r.json.refresh_token
    advance(61_000) // past the grace window each time: the normal rhythm
  }
})

test("the acceptance sequence: exchange, refresh, refresh again: every access token stays valid until its own expiry; only replaying a superseded refresh token ends the family", async () => {
  const s = await setup()
  const c = await connect(s)
  assert.ok(await valid(s, c.at))
  const r1 = await refresh(s, c.rt)
  const r2 = await refresh(s, r1.json.refresh_token)
  assert.deepEqual([r1.status, r2.status], [200, 200])
  for (const at of [c.at, r1.json.access_token, r2.json.access_token]) assert.ok(await valid(s, at), "a refresh does not end earlier access tokens")
  const old = await refresh(s, c.rt) // two generations back, as tools/e2e/mcp-acceptance.mjs O3 used to do on its working grant
  assert.equal(old.status, 400)
  assert.equal(old.json.error, "invalid_grant")
  for (const at of [c.at, r1.json.access_token, r2.json.access_token]) assert.equal(await valid(s, at), false, "reuse ends the family, including the newest access token")
  assert.equal((await refresh(s, r2.json.refresh_token)).status, 400)
})

test("reuse detection (the MCP-SEC-01 scenario): a rotated-out token replayed later ends the whole grant family, is audited, and releases the connection", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt); assert.equal(a.status, 200)
  advance(120_000)
  const b = await refresh(s, a.json.refresh_token); assert.equal(b.status, 200)
  advance(120_000)
  const stolen = await refresh(s, c.rt) // a thief replays the first token
  assert.equal(stolen.status, 400)
  assert.equal(stolen.json.error, "invalid_grant")
  assert.equal((await refresh(s, b.json.refresh_token)).status, 400, "the legitimate client's current token dies with the family (OAuth 2.1 BCP)")
  for (const at of [c.at, a.json.access_token, b.json.access_token]) assert.equal(await valid(s, at), false, "every access token of the family is dead")
  const ev = audit("mcp_refresh_reuse_detected")
  assert.equal(ev.length, 1)
  assert.equal(ev[0].connection, c.userId)
  assert.equal(ev[0].reason, "consumed")
  assert.equal(await releasedOnce(s, c.userId), 1, "Sedra releases the connection exactly once")
})

test("reuse detection: the previous token after the grace window is reuse, and retries do not extend the window", async () => {
  const s = await setup(), c = await connect(s)
  const a = await refresh(s, c.rt); assert.equal(a.status, 200)
  advance(40_000)
  assert.equal((await refresh(s, c.rt)).status, 200, "a retry inside the window")
  advance(21_000)
  assert.equal((await refresh(s, c.rt)).status, 400, "61 s after the rotation")
  assert.equal((await refresh(s, a.json.refresh_token)).status, 400, "the family is gone")
  assert.equal(audit("mcp_refresh_reuse_detected").at(-1).reason, "grace_expired")
})

test("a made-up refresh token under a real grant is invalid_grant and revokes nothing (no denial of service lever)", async () => {
  const s = await setup()
  const c = await connect(s)
  const [user, grant] = c.rt.split(":")
  const forged = `${user}:${grant}:${b64u(randomBytes(24)).slice(0, 32)}`
  const r = await refresh(s, forged)
  assert.equal(r.status, 400)
  assert.equal(audit("mcp_refresh_reuse_detected").length, 0)
  assert.equal((await refresh(s, c.rt)).status, 200, "the real client is unaffected")
})

/* -------------------------------------------------------------------- retry compatibility */

test("client retry after a lost response (timeout): the same request inside the window gets the same response, so one chain exists", async () => {
  const s = await setup()
  const c = await connect(s)
  const lost = await refresh(s, c.rt); assert.equal(lost.status, 200)
  advance(20_000)
  const retry = await refresh(s, c.rt)
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.json, lost.json)
  assert.equal(s.hooks.refreshes, 1, "nothing was rotated a second time")
  assert.equal((await refresh(s, retry.json.refresh_token)).status, 200)
  assert.equal(audit("mcp_refresh_reuse_detected").length, 0)
})

test("a duplicate arriving after the first committed: the client that kept the FIRST response keeps its grant", async () => {
  const s = await setup()
  const c = await connect(s)
  const first = await refresh(s, c.rt), duplicate = await refresh(s, c.rt)
  assert.equal(duplicate.json.refresh_token, first.json.refresh_token)
  advance(3600_000)
  assert.equal((await refresh(s, first.json.refresh_token)).status, 200)
  assert.equal(audit("mcp_refresh_reuse_detected").length, 0)
})

test("a duplicate with a different scope gets no tokens and revokes nothing; the stored response is not readable", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  const other = await refresh(s, c.rt, { scope: "sedra" })
  assert.equal(other.status, 400)
  assert.equal(other.json.refresh_token, undefined)
  const stored = JSON.stringify([...s.raw.AUTHZ_CLAIM.objects.get(`kv:${c.userId}`).data].filter(([k]) => k.startsWith("rt:")))
  assert.ok(stored.includes("enc:v1:") && !stored.includes(a.json.refresh_token) && !stored.includes(a.json.access_token))
  assert.equal((await refresh(s, a.json.refresh_token)).status, 200)
})

test("a rotation whose response could not be stored: a later retry still rotates once inside the window", async () => {
  const s = await setup()
  const c = await connect(s)
  const lost = await refresh(s, c.rt)
  const data = s.raw.AUTHZ_CLAIM.objects.get(`kv:${c.userId}`).data
  for (const [k, v] of data) if (k.startsWith("rt:")) delete v.replay
  advance(15_000)
  const retry = await refresh(s, c.rt)
  assert.equal(retry.status, 200)
  assert.notEqual(retry.json.refresh_token, lost.json.refresh_token)
  assert.equal((await refresh(s, retry.json.refresh_token)).status, 200)
})

test("the grace retry is bound to the grant's own client: another client with the same token is refused, the grant survives", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  const other = await refresh(s, c.rt, { client_id: s.otherClientId })
  assert.equal(other.status, 400)
  assert.equal(audit("mcp_refresh_client_mismatch").length, 1)
  assert.equal((await refresh(s, a.json.refresh_token)).status, 200, "the grant is intact")
})

test("client mismatch on the current token: invalid_grant from the library and the grant survives", async () => {
  const s = await setup()
  const c = await connect(s)
  assert.equal((await refresh(s, c.rt, { client_id: s.otherClientId })).status, 400)
  assert.equal((await refresh(s, c.rt)).status, 200)
})

/* -------------------------------------------------------------------- concurrency */

test("two overlapping refreshes with the same token: both get the one rotation, neither has to reconnect", async () => {
  const s = await setup()
  const c = await connect(s)
  s.hooks.refresh = barrier(2) // both are past the gate and the library's read of the grant before either writes
  const [x, y] = await Promise.all([refresh(s, c.rt), refresh(s, c.rt)])
  assert.deepEqual([x.status, y.status], [200, 200])
  assert.deepEqual(x.json, y.json)
  assert.equal(s.hooks.refreshes, 2, "both really ran the library's refresh")
  assert.ok(await valid(s, x.json.access_token))
  assert.equal(audit("mcp_refresh_conflict").length, 1)
  assert.equal(audit("mcp_refresh_reuse_detected").length, 0)
  assert.equal((await refresh(s, x.json.refresh_token)).status, 200)
})

test("eight simultaneous refreshes with the same token: one refresh token exists", async () => {
  const s = await setup()
  const c = await connect(s)
  s.hooks.refresh = barrier(8)
  const rs = await Promise.all(Array.from({ length: 8 }, () => refresh(s, c.rt)))
  assert.deepEqual(rs.map((r) => r.status), Array(8).fill(200))
  assert.equal(new Set(rs.map((r) => r.json.refresh_token)).size, 1)
})

test("simultaneous refresh with the current token and a retry with the previous token: one new rotation only", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  const [next, retry] = await Promise.all([refresh(s, a.json.refresh_token), refresh(s, c.rt)])
  assert.equal(next.status, 200)
  assert.deepEqual(retry.json, a.json, "the retry is given the rotation it asked for, nothing new")
  assert.equal((await refresh(s, next.json.refresh_token)).status, 200)
})

test("race: a revocation while a refresh is in flight wins; the refresh cannot bring the grant or a token back", async () => {
  const s = await setup()
  const c = await connect(s)
  const h = hold()
  s.hooks.refresh = h.wait
  const pending = refresh(s, c.rt) // past the gate and the read, waiting for Sedra
  await h.entered
  assert.equal((await revokeEndpoint(s, c.rt)).status, 200) // RFC 7009: revoking a refresh token ends the grant
  s.hooks.refresh = null
  h.release()
  const r = await pending
  assert.equal(r.status, 400)
  assert.equal(r.json.error, "invalid_grant")
  assert.equal(await valid(s, c.at), false)
  assert.equal((await refresh(s, c.rt)).status, 400)
  const grants = [...s.raw.AUTHZ_CLAIM.objects.get(`kv:${c.userId}`).data].filter(([k, v]) => k.startsWith("kv:") && v.v !== undefined)
  assert.deepEqual(grants.map(([k]) => k), [], "no live grant or token record in the connection's object")
})

test("race: a revocation in Sedra (the callback refuses) while another refresh with the same token is in flight leaves no live token", async () => {
  const s = await setup()
  const c = await connect(s)
  s.hooks.refresh = barrier(2)
  s.hooks.coreRevoked = true // Sedra answers "disconnected" to both
  const rs = await Promise.all([refresh(s, c.rt), refresh(s, c.rt)])
  assert.deepEqual(rs.map((r) => r.status), [400, 400])
  assert.equal(await valid(s, c.at), false, "the access token is dead the moment the refresh learns of the revocation")
  assert.equal(await releasedOnce(s, c.userId), 1)
})

test("race: refresh with the current token versus reuse detection of an old token: the family ends, the refresh gets no usable token", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  advance(120_000)
  const h = hold()
  s.hooks.refresh = h.wait
  const legit = refresh(s, a.json.refresh_token)
  await h.entered
  s.hooks.refresh = null
  const thief = await refresh(s, c.rt) // consumed token replayed while the legitimate refresh is in flight
  assert.equal(thief.status, 400)
  h.release()
  const r = await legit
  assert.equal(r.status, 400, "the refresh that was in flight cannot revive a revoked family")
  assert.equal(await valid(s, a.json.access_token), false)
  assert.equal(await releasedOnce(s, c.userId), 1)
})

test("race: refresh versus reuse detection started the other way round (reuse first): both refuse, the connection is released once", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  advance(120_000)
  const [thief, legit] = await Promise.all([refresh(s, c.rt), refresh(s, a.json.refresh_token)])
  assert.equal(thief.status, 400)
  if (legit.status === 200) assert.equal(await valid(s, legit.json.access_token), false, "whichever order: nothing of the family stays alive")
  assert.equal((await refresh(s, a.json.refresh_token)).status, 400)
  assert.equal(await releasedOnce(s, c.userId), 1)
})

/* -------------------------------------------------------------------- revocation, expiry, scope */

test("revocation in Sedra: the refresh is invalid_grant, the grant's access tokens die at once, the connection is released", async () => {
  const s = await setup()
  const c = await connect(s)
  assert.ok(await valid(s, c.at))
  s.hooks.coreRevoked = true
  const r = await refresh(s, c.rt)
  assert.equal(r.status, 400)
  assert.equal(r.json.error, "invalid_grant")
  assert.equal(await valid(s, c.at), false)
  s.hooks.coreRevoked = false
  assert.equal((await refresh(s, c.rt)).status, 400, "and it stays dead")
  assert.equal(await releasedOnce(s, c.userId), 1)
})

test("expiry: a refresh token past its 30 days is invalid_grant", async () => {
  const s = await setup()
  const c = await connect(s)
  advance(31 * 86400_000)
  assert.equal((await refresh(s, c.rt)).status, 400)
  assert.equal(await valid(s, c.at), false)
})

test("scope only narrows on refresh: a request for more than the grant holds never widens it", async () => {
  const s = await setup()
  const c = await connect(s)
  const wider = await refresh(s, c.rt, { scope: "sedra admin:everything" })
  assert.equal(wider.status, 200)
  assert.equal(wider.json.scope, "sedra")
  advance(61_000)
  const none = await refresh(s, wider.json.refresh_token, { scope: "admin:everything" })
  assert.equal(none.status, 400, "none of the requested scopes granted")
  assert.equal((await refresh(s, wider.json.refresh_token)).status, 200, "a refused scope request does not consume the token")
})

/* -------------------------------------------------------------------- storage, legacy, failure */

test("a previous token from before the object kept grants rotates once instead of revoking at once", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  s.raw.AUTHZ_CLAIM.objects.clear() // the rotation happened before this state existed
  const retry = await refresh(s, c.rt)
  assert.equal(retry.status, 200)
  assert.equal(audit("mcp_refresh_reuse_detected").length, 0)
  assert.equal((await refresh(s, retry.json.refresh_token)).status, 200)
  assert.notEqual(retry.json.refresh_token, a.json.refresh_token)
})

test("a grant the connection's object has never seen (issued before it kept grants) is imported at its first refresh and is covered as well", async () => {
  const s = await setup()
  const c = await connect(s)
  s.raw.AUTHZ_CLAIM.objects.clear() // the object knows nothing; Workers KV still has the grant
  const a = await refresh(s, c.rt)
  assert.equal(a.status, 200)
  advance(61_000)
  assert.equal((await refresh(s, c.rt)).status, 400, "past the window: reuse")
  assert.equal((await refresh(s, a.json.refresh_token)).status, 400)
})

test("the object unreachable: the refresh is refused with a retryable 503, never allowed on a guess", async () => {
  const s = await setup()
  const c = await connect(s)
  s.raw.AUTHZ_CLAIM.down = true
  const r = await refresh(s, c.rt)
  assert.equal(r.status, 503)
  s.raw.AUTHZ_CLAIM.down = false
  assert.equal((await refresh(s, c.rt)).status, 200, "the token was not consumed")
})

test("a refresh that Sedra answers temporarily_unavailable does not consume the token (the retry is not reuse)", async () => {
  const s = await setup()
  const c = await connect(s)
  s.hooks.refresh = async () => { throw new M.OAuthError("temporarily_unavailable", { description: "Sedra is temporarily unavailable; try again", statusCode: 503 }) }
  assert.equal((await refresh(s, c.rt)).status, 503)
  s.hooks.refresh = null
  assert.equal((await refresh(s, c.rt)).status, 200)
  assert.equal(audit("mcp_refresh_reuse_detected").length, 0)
})

/* -------------------------------------------------------------------- no secrets in logs or errors */

test("no token, token id or secret appears in any log line of this scenario or in any error body", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  advance(120_000)
  const bodies = [await refresh(s, c.rt), await refresh(s, a.json.refresh_token), await refresh(s, `${c.userId}:abcdefghijklmnop:${"A".repeat(32)}`)]
  const everything = logs.join("\n") + JSON.stringify(bodies)
  const secrets = new Set()
  for (const t of s.tokens) { secrets.add(t); secrets.add(t.split(":")[2]); secrets.add(sha(t)) }
  secrets.add("sdr_ai_synthetic")
  for (const x of secrets) assert.ok(x && !everything.includes(x), "a credential value leaked into a log line or error body")
  assert.ok(audit("mcp_refresh_reuse_detected").length >= 1)
})

/* -------------------------------------------------------------------- the object is the authority */

test("reuse detection holds when Workers KV cleanup fails: the connection's object alone ends the grant and its access tokens", async () => {
  const s = await setup()
  const c = await connect(s)
  const a = await refresh(s, c.rt)
  advance(120_000)
  s.raw.OAUTH_KV.list = async () => { throw new Error("kv unavailable") }
  s.raw.OAUTH_KV.delete = async () => { throw new Error("kv unavailable") }
  assert.equal((await refresh(s, c.rt)).status, 400)
  assert.equal((await refresh(s, a.json.refresh_token)).status, 400)
  assert.equal(await valid(s, c.at), false)
  assert.equal(await valid(s, a.json.access_token), false)
})

test("deleting a grant ends every access token stored for it, including one a concurrent refresh wrote after the library listed them", async () => {
  const s = await setup()
  const c = await connect(s)
  const [user, gid] = c.rt.split(":")
  const store = (op) => s.raw.AUTHZ_CLAIM.get(`kv:${user}`).fetch("https://claim/kv", { method: "POST", body: JSON.stringify(op) }).then((r) => r.json())
  const orphanKey = `token:${user}:${gid}:${"a".repeat(64)}`
  assert.deepEqual(await store({ op: "put", key: orphanKey, value: "{}", exp: Date.now() + 3600_000 }), { ok: true })
  await store({ op: "delete", key: `grant:${user}:${gid}` })
  assert.deepEqual(await store({ op: "get", key: orphanKey }), { state: "gone" })
  assert.equal(await valid(s, c.at), false)
  assert.deepEqual(await store({ op: "put", key: `token:${user}:${gid}:${"b".repeat(64)}`, value: "{}", exp: null }), { conflict: "grant_revoked" })
})
