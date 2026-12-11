/**
 * Token validation and abuse controls (bearer-check.ts, grant-id.ts, monitor.ts; foulad/docs/security-standards.md).
 * Offline: the real gate, the real AuthzClaim Durable Object class (fake storage), the real OAuth library for the
 * end-to-end cases, and rate limiters that enforce their configured limits per key per minute.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, createHmac, randomBytes } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "token-gate-"))
const workersStub = { name: "workers-stub", setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" })); b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}", loader: "js" })) } }
await build({ stdin: { contents: 'export { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider"', resolveDir: path.join(here, "..") }, bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], plugins: [workersStub], outfile: path.join(dir, "oauth.mjs"), logLevel: "silent" })
// One bundle, so module state (isolate caches, counters) is shared as in the Worker.
await build({ stdin: { contents: 'export * from "./src/bearer-check"; export * from "./src/grant-id"; export * from "./src/monitor"; export { AuthzClaim } from "./src/claim"; export { withConsistentKv } from "./src/consistent-kv"', resolveDir: path.join(here, "..") }, bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], plugins: [workersStub], outfile: path.join(dir, "gate.mjs"), logLevel: "silent" })
const { OAuthAuthorizationServer } = await import(pathToFileURL(path.join(dir, "oauth.mjs")).href)
const G = await import(pathToFileURL(path.join(dir, "gate.mjs")).href)

const KEY = "k".repeat(40), SHARED = "g".repeat(40)
const ORIGIN = "https://mcp.sedra.one", MCP = `${ORIGIN}/mcp`, REDIRECT = "http://127.0.0.1:43123/callback"
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const connId = () => `apic_${[...randomBytes(26)].map((b) => CROCKFORD[b % 32]).join("")}`
const rnd = (n) => randomBytes(n).toString("base64url").slice(0, n)
const tokenFor = (userId) => `${userId}:${rnd(16)}:${rnd(32)}`
let offset = 0
const realNow = Date.now
Date.now = () => realNow() + offset

/** A Workers rate limit binding: `limit` per key per 60 s window, counting every call. */
function limiter(limit) {
  const w = new Map()
  const l = { calls: 0, keys: new Set(), limit: async ({ key }) => {
    l.calls++; l.keys.add(key)
    const slot = Math.floor(Date.now() / 60_000), k = `${slot}:${key}`
    w.set(k, (w.get(k) ?? 0) + 1)
    return { success: w.get(k) <= limit }
  } }
  return l
}
function kv() {
  const m = new Map()
  return { m, get: async (k, o) => { const v = m.get(k) ?? null; return v !== null && (o === "json" || o?.type === "json") ? JSON.parse(v) : v }, put: async (k, v) => { m.set(k, String(v)) }, delete: async (k) => { m.delete(k) },
    list: async ({ prefix = "" } = {}) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true }) }
}
function claimNamespace(envRef) {
  const objects = new Map()
  const ns = {
    calls: 0, down: false,
    idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) {
        const data = new Map()
        const storage = { get: async (k) => data.get(k), put: async (k, v) => { data.set(k, v) }, delete: async (k) => { for (const x of [].concat(k)) data.delete(x) }, deleteAll: async () => data.clear(),
          list: async ({ prefix = "" } = {}) => new Map([...data].filter(([k]) => k.startsWith(prefix))), setAlarm: async () => {} }
        objects.set(id, { obj: new G.AuthzClaim({ storage }, envRef()), queue: Promise.resolve() })
      }
      const o = objects.get(id)
      return { fetch: (u, init) => { ns.calls++; if (ns.down) return Promise.reject(new Error("unreachable")); const run = o.queue.then(() => o.obj.fetch(new Request(u, init))); o.queue = run.catch(() => {}); return run } }
    },
  }
  return ns
}
const coreCalls = []
globalThis.fetch = async (url, init) => { coreCalls.push({ url: String(url), headers: new Headers(init?.headers ?? {}), body: init?.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true }) }

function env(o = {}) {
  let e
  e = { OAUTH_KV: kv(), FOULAD_API_URL: "https://api.sedra.test", SESSION_ENCRYPTION_KEY: KEY, MCP_GATEWAY_SHARED_SECRET: SHARED, PUBLIC_URL: ORIGIN,
    RATE_LIMITER: limiter(120), AUTH_RATE_LIMITER: limiter(10), LOG_SAMPLE_RATE: "0", ...o }
  e.AUTHZ_CLAIM = claimNamespace(() => e)
  return e
}
const req = (ip = "203.0.113.9", p = "/mcp") => new Request(ORIGIN + p, { method: "POST", headers: { "cf-connecting-ip": ip } })
function reset() { G._resetLegacy(); G._reset(); offset += 61_000; coreCalls.length = 0 }
async function logs(fn) {
  const lines = [], orig = console.log
  console.log = (...a) => lines.push(a.join(" "))
  try { return { result: await fn(), lines } } finally { console.log = orig }
}

/* ------------------------------------------------------------------ signed ids */

test("grant user ids are signed; a forged or missing tag is detected", async () => {
  const c = connId()
  const u = await G.signedUserId(KEY, c)
  assert.match(u, new RegExp(`^${c}\\.[A-Za-z0-9_-]{22}$`))
  assert.equal(await G.userIdKind(KEY, u), "signed")
  assert.equal(await G.userIdKind(KEY, c), "legacy")
  assert.equal(await G.userIdKind(KEY, `${c}.${"A".repeat(22)}`), "forged")
  assert.equal(await G.userIdKind(KEY, `${connId()}.${u.split(".")[1]}`), "forged", "a tag is bound to its connection")
  assert.equal(await G.userIdKind("x".repeat(40), u), "forged", "and to the key")
  assert.equal(await G.userIdKind(undefined, c), "unsigned", "local development without a key")
  assert.equal(await G.signedUserId(undefined, c), c)
})

/* ------------------------------------------------------------------ fakes cost nothing */

test("made-up tokens, rotating connection ids from one or many addresses, never reach storage or a limiter", async () => {
  reset()
  const e = env()
  e.OAUTH_KV.m.set(`grant:${connId()}:${rnd(16)}`, "{}") // the registry has something in it
  await G.gate(e, req(), tokenFor(connId()), "mcp") // loads the registry once for this isolate
  const before = { do: e.AUTHZ_CLAIM.calls, rl: e.RATE_LIMITER.calls + e.AUTH_RATE_LIMITER.calls }
  const reasons = new Map()
  for (let i = 0; i < 1000; i++) {
    const c = connId()
    const t = [tokenFor(c), tokenFor(`${c}.${rnd(22)}`), `a:b:${i}`, tokenFor(c).slice(0, -1)][i % 4]
    const g = await G.gate(e, req(i % 2 ? "203.0.113.9" : `198.51.100.${i % 250}`), t, i % 3 ? "mcp" : "token")
    assert.equal(g.ok, false)
    reasons.set(g.reason, (reasons.get(g.reason) ?? 0) + 1)
  }
  assert.deepEqual([...reasons.keys()].sort(), ["forged", "malformed", "unknown_legacy"])
  assert.equal(e.AUTHZ_CLAIM.calls, before.do, "no Durable Object request")
  assert.equal(e.RATE_LIMITER.calls + e.AUTH_RATE_LIMITER.calls, before.rl, "no limiter either")
})

test("the token endpoint refuses made-up codes, refresh tokens and revocations before the OAuth library", async () => {
  reset()
  const e = env()
  const post = (f) => new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9" }, body: new URLSearchParams(f) })
  const forged = tokenFor(`${connId()}.${rnd(22)}`)
  const r1 = await G.tokenEndpointGate(e, post({ grant_type: "refresh_token", refresh_token: forged, client_id: "c" }))
  assert.equal(r1.status, 400)
  assert.deepEqual(await r1.json(), { error: "invalid_grant", error_description: "Invalid refresh token" })
  const r2 = await G.tokenEndpointGate(e, post({ grant_type: "authorization_code", code: "x:y:z", client_id: "c" }))
  assert.equal(r2.status, 400)
  const r3 = await G.tokenEndpointGate(e, post({ token: forged, client_id: "c" }))
  assert.equal(r3.status, 200, "RFC 7009: an invalid token is not an error")
  assert.equal(await G.tokenEndpointGate(e, post({ grant_type: "client_credentials" })), null, "other requests go to the library")
  // A bare id the registry does not list: temporary at the token endpoint, so a real client keeps its refresh token.
  const r4 = await G.tokenEndpointGate(e, post({ grant_type: "refresh_token", refresh_token: tokenFor(connId()), client_id: "c" }))
  assert.equal(r4.status, 503)
  assert.equal((await r4.json()).error, "temporarily_unavailable")
  assert.equal(e.AUTHZ_CLAIM.calls, 1, "only the one registry read of this isolate")
})

/* ------------------------------------------------------------------ known connections */

test("200 assistant users behind one egress IP, with normal traffic, are never throttled", async () => {
  reset()
  const e = env()
  const users = await Promise.all(Array.from({ length: 200 }, async () => tokenFor(await G.signedUserId(KEY, connId()))))
  const ip = "34.162.0.1" // one shared egress address
  let throttled = 0
  // An hour, minute by minute: each user makes 20 MCP requests a minute (a busy chat), refreshes once.
  for (let minute = 0; minute < 60; minute++) {
    for (const [i, t] of users.entries()) {
      for (let k = 0; k < 20; k++) if (!(await G.gate(e, req(ip), t, "mcp")).ok) throttled++
      if (minute === i % 60 && !(await G.gate(e, req(ip, "/token"), t, "token")).ok) throttled++
    }
    offset += 60_000
  }
  assert.equal(throttled, 0)
})

test("one connection is limited on its own: 120 MCP requests and 10 token-endpoint calls a minute", async () => {
  reset()
  const e = env()
  const t = tokenFor(await G.signedUserId(KEY, connId())), other = tokenFor(await G.signedUserId(KEY, connId()))
  const mcp = []
  for (let i = 0; i < 121; i++) mcp.push((await G.gate(e, req(), t, "mcp")).ok)
  assert.equal(mcp.filter(Boolean).length, 120)
  const g = await G.gate(e, req(), t, "mcp")
  assert.equal(g.reason, "throttled")
  assert.equal(g.kind, "throttled_connection")
  const tok = []
  for (let i = 0; i < 11; i++) tok.push(await G.gate(e, req(), t, "token"))
  assert.equal(tok.filter((x) => x.ok).length, 10)
  assert.equal(tok.at(-1).kind, "throttled_token_endpoint")
  assert.equal((await G.gate(e, req(), other, "mcp")).ok, true, "another connection, same address: unaffected")
})

/* ------------------------------------------------------------------ tokens issued before this release */

test("legacy grants (bare connection ids, issued before) keep working; the registry is read once per isolate", async () => {
  reset()
  const e = env()
  const owner = connId() // the owner's Claude connection, issued under #88
  e.OAUTH_KV.m.set(`grant:${owner}:${rnd(16)}`, "{}")
  e.OAUTH_KV.m.set(`grant:${await G.signedUserId(KEY, connId())}:${rnd(16)}`, "{}") // a signed one is not "legacy"
  for (let i = 0; i < 50; i++) assert.equal((await G.gate(e, req(), tokenFor(owner), i % 10 ? "mcp" : "token")).ok, true)
  assert.equal(e.AUTHZ_CLAIM.calls, 1, "one registry read")
  assert.equal((await G.gate(e, req(), tokenFor(connId()), "mcp")).reason, "unknown_legacy")
  // A grant created by older code during a rollback window is picked up at the next refresh of the registry.
  const late = connId()
  e.OAUTH_KV.m.set(`grant:${late}:${rnd(16)}`, "{}")
  offset += 16 * 60_000 // LEGACY_REGISTRY_REBUILD_MINUTES (15)
  assert.equal((await G.gate(e, req(), tokenFor(late), "mcp")).ok, true)
})

test("under a saturated global cap for unknown connections, existing connections (old and new tokens) still pass", async () => {
  reset()
  const e = env()
  const legacyOwner = connId()
  e.OAUTH_KV.m.set(`grant:${legacyOwner}:${rnd(16)}`, "{}")
  assert.equal((await G.gate(e, req(), tokenFor(legacyOwner), "mcp")).ok, true) // registry loaded
  const signed = tokenFor(await G.signedUserId(KEY, connId()))
  // Saturate the unknown caps (as during a distributed attack while the registry is unreachable).
  for (let i = 0; i < 50; i++) await e.AUTH_RATE_LIMITER.limit({ key: "unknown:global" })
  e.AUTHZ_CLAIM.down = true
  offset += 6 * 60_000 // the isolate's registry copy is due a refresh (5 min), which fails: it keeps the copy it has
  for (let i = 0; i < 30; i++) {
    assert.equal((await G.gate(e, req(`10.0.${i}.1`), signed, "mcp")).ok, true)
    assert.equal((await G.gate(e, req(`10.0.${i}.1`), tokenFor(legacyOwner), "mcp")).ok, true)
  }
  assert.ok(![...e.AUTH_RATE_LIMITER.keys].some((k) => k.startsWith("unknown:") && k !== "unknown:global"), "known connections never touched the unknown caps")
})

test("registry unreachable from the start: bare ids are looked up only within the per-IP and global unknown caps", async () => {
  reset()
  const e = env()
  e.AUTHZ_CLAIM.down = true
  const fromOneIp = []
  for (let i = 0; i < 12; i++) fromOneIp.push(await G.gate(e, req("203.0.113.9"), tokenFor(connId()), "mcp"))
  assert.equal(fromOneIp.filter((g) => g.ok).length, 10)
  assert.equal(fromOneIp.at(-1).kind, "throttled_unknown_ip")
  const spread = []
  for (let i = 0; i < 5; i++) spread.push(await G.gate(e, req(`198.51.100.${i}`), tokenFor(connId()), "mcp"))
  assert.ok(spread.every((g) => !g.ok && g.kind === "throttled_unknown_global"), "the global cap holds across addresses")
  assert.equal((await G.gate(e, req("198.51.100.99"), tokenFor(await G.signedUserId(KEY, connId())), "mcp")).ok, true, "signed tokens: unaffected")
})

/* ------------------------------------------------------------------ end to end with the OAuth library */

test("end to end: a new grant gets a signed user id; its tokens pass the gate and validate", async () => {
  reset()
  const raw = env()
  const e = G.withConsistentKv(raw)
  const server = new OAuthAuthorizationServer({ issuer: ORIGIN, resources: [MCP, ORIGIN], defaultResource: MCP, legacyGrantResource: MCP, authorizeEndpoint: "/authorize", tokenEndpoint: "/token", clientRegistrationEndpoint: "/register", scopesSupported: ["sedra"], accessTokenTTL: 3600, refreshTokenTTL: 30 * 86400 })
  const reg = await (await server.fetch(new Request(`${ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "QA", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) }), e, {})).json()
  const verifier = rnd(43), api = server.getOAuthApi(e)
  const oauthReq = await api.parseAuthRequest(new Request(`${ORIGIN}/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s", scope: "sedra", resource: MCP })}`))
  const conn = connId()
  const { redirectTo } = await api.completeAuthorization({ request: oauthReq, userId: await G.signedUserId(KEY, conn), metadata: {}, scope: ["sedra"], props: { apiToken: "sdr_ai_x" } })
  const code = new URL(redirectTo).searchParams.get("code")
  assert.equal((await G.gate(raw, req(), code, "token")).ok, true)
  const t = await (await server.fetch(new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: MCP }) }), e, {})).json()
  assert.equal((await G.gate(raw, req(), t.access_token, "mcp")).ok, true)
  assert.ok(await server.validateToken(MCP, t.access_token, e))
  assert.equal((await G.gate(raw, req(), t.refresh_token, "token")).ok, true)
  // The same token with another connection id (keeping the tag) is refused.
  assert.equal((await G.gate(raw, req(), t.access_token.replace(conn, connId()), "mcp")).reason, "forged")
})

/* ------------------------------------------------------------------ monitoring */

test("log events name the kind, count repeats, carry a reference and a hashed address, and never a token or secret", async () => {
  reset()
  const e = env({ LOG_SAMPLE_RATE: "1" })
  e.OAUTH_KV.m.set(`grant:${connId()}:${rnd(16)}`, "{}")
  const issued = []
  const { lines } = await logs(async () => {
    const signed = tokenFor(await G.signedUserId(KEY, connId()))
    issued.push(signed)
    for (const [t, where, ip] of [[signed, "mcp", "203.0.113.9"], ["a:b:c", "mcp", "203.0.113.9"], [tokenFor(`${connId()}.${rnd(22)}`), "mcp", "2001:db8::1"], [tokenFor(connId()), "token", "203.0.113.9"]]) {
      issued.push(t)
      await G.logGate(e, req(ip), await G.gate(e, req(ip), t, where))
    }
    for (let i = 0; i < 11; i++) { await G.logGate(e, req(), await G.gate(e, req(), signed, "token")); }
    for (let i = 0; i < 25; i++) { const t = tokenFor(connId()); issued.push(t); await G.logGate(e, req(), await G.gate(e, req(), t, "mcp")) }
    offset += 11_000
    const last = tokenFor(connId()); issued.push(last)
    await G.logGate(e, req(), await G.gate(e, req(), last, "mcp"))
    await G.tokenCheckEvent(e, "miss", { request: req(), connection: "apic_X" })
  })
  const events = lines.map((l) => JSON.parse(l)).filter((x) => x.event === "mcp_token_check")
  const kinds = new Set(events.map((x) => x.kind))
  for (const k of ["ok", "malformed", "forged", "unknown_legacy", "throttled_token_endpoint", "miss"]) assert.ok(kinds.has(k), k)
  for (const x of events) {
    assert.match(x.ref, /^[0-9a-f-]{36}$/)
    assert.match(x.ip, /^[0-9a-f]{12}$|^none$/)
    assert.ok(Number.isInteger(x.count) && x.count >= 1)
  }
  const unknown = events.filter((x) => x.kind === "unknown_legacy")
  assert.equal(unknown.length, 2, "a burst of one kind: the first line, then one line with the count of the rest")
  assert.equal(unknown[1].count, 26)
  // No token-shaped strings, secrets or addresses anywhere in the output.
  const all = lines.join("\n")
  assert.ok(!/[A-Za-z0-9_.-]+:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{32}/.test(all), "no token-shaped string")
  for (const t of issued) { assert.ok(!all.includes(t)); const secret = t.split(":")[2]; if (secret?.length === 32) assert.ok(!all.includes(secret)) }
  for (const s of [KEY, SHARED, "203.0.113.9", "2001:db8::1", "sdr_ai_", "fos_"]) assert.ok(!all.includes(s), s)
})

test("usage alerts: DO requests, KV reads and KV writes each alert once at 50% and 80% of their allowance, signed to Core", async () => {
  reset()
  const e = env({ USAGE_DAILY_DO_ALLOWANCE: "1000", USAGE_DAILY_KV_READ_ALLOWANCE: "2000", USAGE_DAILY_KV_WRITE_ALLOWANCE: "100" })
  const { lines } = await logs(async () => {
    G.countDo(400); G.countKvWrite(49); await G.flushUsage(e, undefined, true)
    G.countDo(150); G.countMiss(30); G.countKvWrite(1); await G.flushUsage(e, undefined, true) // do 552 (50%), kv_write 50 (50%)
    G.countDo(300); G.countKvRead(1700); G.countKvWrite(35); await G.flushUsage(e, undefined, true) // do 80%, kv_read 50%+80%, kv_write 80%
    G.countDo(10); G.countKvWrite(10); await G.flushUsage(e, undefined, true) // nothing new
  })
  const alerts = lines.map((l) => JSON.parse(l)).filter((x) => x.event === "mcp_usage_alert")
  assert.deepEqual(alerts.map((a) => `${a.metric}:${a.percent}`), ["do:50", "kv_write:50", "do:80", "kv_read:50", "kv_read:80", "kv_write:80"])
  const sent = coreCalls.filter((c) => c.url.endsWith("/sedra/agent/gateway/usage-alert"))
  assert.equal(sent.length, 6)
  for (const c of sent) {
    const a = c.body, ts = c.headers.get("x-sedra-alert-ts")
    assert.equal(c.headers.get("x-sedra-alert-sig"), createHmac("sha256", SHARED).update(`usage-alert:${a.day}:${a.metric}:${a.percent}:${a.count}:${a.misses}:${a.allowance}.${ts}`).digest("base64url"), "every field is signed")
  }
  assert.deepEqual(sent.find((c) => c.body.metric === "kv_write").body, { day: G.utcDay(), metric: "kv_write", percent: 50, count: 50, misses: 30, allowance: 100 })
})

test("KV reads and writes through the gateway are counted (the 1,000 writes a day run out first)", async () => {
  reset()
  const raw = env({ USAGE_DAILY_KV_WRITE_ALLOWANCE: "4", USAGE_ALERT_PERCENTS: "50" })
  const e = G.withConsistentKv(raw)
  const { lines } = await logs(async () => {
    await e.OAUTH_KV.put("authz:x", "1"); await e.OAUTH_KV.put(`grant:${connId()}:${rnd(16)}`, "{}"); await e.OAUTH_KV.delete("authz:x")
    await e.OAUTH_KV.get("sess:y"); await e.OAUTH_KV.get(`token:${connId()}:${rnd(16)}:${"0".repeat(64)}`) // a store miss falls back to KV: counted
    await G.flushUsage(raw, undefined, true)
  })
  const a = lines.map((l) => JSON.parse(l)).find((x) => x.event === "mcp_usage_alert")
  assert.deepEqual([a.metric, a.count], ["kv_write", 3])
})

/* ------------------------------------------------------------------ review: misses under a known connection id */

test("a flood of made-up grants under a known (legacy) connection id stops costing lookups after about 10 a minute; the real token keeps working", async () => {
  reset()
  const e = env()
  const owner = connId() // e.g. the owner's #88 connection: its bare id is in the registry
  const realGrant = rnd(16)
  e.OAUTH_KV.m.set(`grant:${owner}:${realGrant}`, "{}")
  const real = `${owner}:${realGrant}:${rnd(32)}`
  // The real client's token is found once (validator: grantSeen).
  assert.equal((await G.gate(e, req("34.162.0.1"), real, "mcp")).ok, true)
  G.grantSeen(owner, realGrant)
  let lookups = 0, refused = 0
  for (let i = 0; i < 200; i++) {
    const g = await G.gate(e, req(`198.51.100.${i % 250}`), `${owner}:${rnd(16)}:${rnd(32)}`, "mcp")
    if (g.ok) { lookups++; await G.recordMiss(e, owner) } // the lookup found nothing
    else { assert.equal(g.kind, "throttled_miss"); refused++ }
    if (i % 20 === 0) assert.equal((await G.gate(e, req("34.162.0.1"), real, "mcp")).ok, true, "the real token is never refused")
  }
  assert.ok(lookups <= 11, `lookups ${lookups}`)
  assert.equal(lookups + refused, 200)
  // The connection's own request budget was not used up by the flood.
  let ok = 0
  for (let i = 0; i < 90; i++) if ((await G.gate(e, req("34.162.0.1"), real, "mcp")).ok) ok++
  assert.equal(ok, 90)
  // Another connection is unaffected.
  assert.equal((await G.gate(e, req(), tokenFor(await G.signedUserId(KEY, connId())), "mcp")).ok, true)
})

/* ------------------------------------------------------------------ hard stop at 100% of an allowance */

test("capacity: at 100% of a daily allowance new sessions and claims get 503 capacity; open sessions, refreshes and other routes keep working", async () => {
  reset()
  const e = env({ USAGE_DAILY_DO_ALLOWANCE: "100", USAGE_DAILY_KV_READ_ALLOWANCE: "100000", USAGE_DAILY_KV_WRITE_ALLOWANCE: "100000" })
  const post = (path, headers = {}) => new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: "{}" })
  assert.equal(G.capacityGate(post("/mcp"), e), null, "below the allowance nothing is refused")
  G.countDo(99, true); assert.equal(G.capacityGate(post("/mcp"), e), null, "99%")
  await G.flushUsage(e, undefined, true) // the usage object now holds 100 (99 + the flush itself)
  const sid = "a".repeat(64)
  for (const [name, req] of [["new session on /mcp", post("/mcp")], ["new session on /", post("/")], ["consent claim", post("/authorize/consent")], ["code claim", post("/authorize/code")]]) {
    const r = G.capacityGate(req, e)
    assert.equal(r?.status, 503, name)
    assert.equal((await r.json()).error, "capacity", name)
    assert.ok(r.headers.get("retry-after"), name)
  }
  assert.equal(G.capacityGate(post("/mcp", { "mcp-session-id": sid }), e), null, "an open session is never interrupted")
  assert.equal(G.capacityGate(post("/", { "mcp-session-id": sid }), e), null)
  assert.equal(G.capacityGate(post("/token"), e), null, "token refresh and exchange are not new claims")
  assert.equal(G.capacityGate(post("/authorize/email/start"), e), null, "sign-in steps before the claim are untouched")
  assert.equal(G.capacityGate(new Request(`${ORIGIN}/authorize`, { method: "GET" }), e), null, "reads are untouched")
  // Another UTC day clears the stop.
  offset += 86_400_000 + 1000
  assert.equal(G.capacityGate(post("/mcp"), e), null, "a new UTC day starts fresh")
  offset -= 86_400_000 + 1000
})

test("capacity: anonymous traffic (junk bearers, anonymous /register writes, page-load reads) raises alerts but never trips the stop", async () => {
  reset()
  const raw = env({ USAGE_DAILY_DO_ALLOWANCE: "100", USAGE_DAILY_KV_READ_ALLOWANCE: "100", USAGE_DAILY_KV_WRITE_ALLOWANCE: "100" })
  const e = G.withConsistentKv(raw)
  const post = (path) => new Request(`${ORIGIN}${path}`, { method: "POST", body: "{}" })
  await logs(async () => {
    // Junk bearers: refused by the gate (shape / signature) before any lookup; nothing is counted as trusted work.
    for (let i = 0; i < 500; i++) await G.gate(raw, new Request(`${MCP}`, { headers: { authorization: "Bearer junk" } }), `junk${i}:${rnd(16)}:${rnd(32)}`, "mcp")
    // Anonymous /register-style writes and page-load reads: keys with no connection owner.
    for (let i = 0; i < 500; i++) { await e.OAUTH_KV.put(`client:${rnd(12)}`, "{}"); await e.OAUTH_KV.get(`client:${rnd(12)}`); await e.OAUTH_KV.delete(`authz:${rnd(8)}`) }
    await G.flushUsage(raw, undefined, true)
  })
  assert.equal(G.capacityGate(post("/mcp"), raw), null, "new sessions still allowed")
  assert.equal(G.capacityGate(post("/authorize/consent"), raw), null, "new claims still allowed")
  // Authenticated work for a real connection does count.
  const c = connId()
  for (let i = 0; i < 120; i++) await e.OAUTH_KV.put(`grant:${c}:${rnd(16)}`, "{}")
  await G.flushUsage(raw, undefined, true)
  assert.equal(G.capacityGate(post("/mcp"), raw)?.status, 503, "trusted KV writes reach the stop")
})
