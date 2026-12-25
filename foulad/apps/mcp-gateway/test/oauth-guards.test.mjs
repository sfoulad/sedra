import test from "node:test"
import assert from "node:assert/strict"
import { anonBudgetCharge, authorizeBudget, clientKey, readBounded, resetAnonBudget, dcrProblem, registerGuard, authorizeGuard, grantableScopes, DCR_LIMITS } from "../src/oauth-guards.ts"

const post = (body, headers = {}) => new Request("https://mcp.sedra.one/register", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) })
const limiter = (n) => { let c = 0; return { limit: async () => ({ success: ++c <= n }) } }

test("MCP-SEC-05: redirect URI count, URI length and name length are capped; ordinary registrations pass", () => {
  assert.equal(dcrProblem({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/abc123"] }), null)
  assert.equal(dcrProblem({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost:6274/oauth/callback", "com.example.app:/cb"] }), null)
  assert.match(dcrProblem({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) }), /at most 10/)
  assert.match(dcrProblem({ redirect_uris: [`https://a.example/${"x".repeat(600)}`] }), /longer than 512/)
  assert.match(dcrProblem({ client_name: "n".repeat(101) }), /client_name/)
  assert.match(dcrProblem({ client_uri: "u".repeat(3000) }), /too long/)
  assert.match(dcrProblem({ redirect_uris: [5] }), /strings/)
  assert.equal(dcrProblem("text"), null)
  assert.equal(dcrProblem(null), null)
})

test("MCP-SEC-07: wildcard redirect URIs are refused at registration", () => {
  assert.match(dcrProblem({ redirect_uris: ["https://*.example.com/cb"] }), /wildcard/)
  assert.match(dcrProblem({ redirect_uris: ["https://a.example.com/*"] }), /wildcard/)
})

const refusal = (o) => o.refusal
const passes = (o) => o.request instanceof Request && !o.refusal

test("registerGuard: refuses oversized or invalid-metadata bodies with the OAuth error codes, passes the rest on", async () => {
  resetAnonBudget()
  assert.ok(passes(await registerGuard(post({ client_name: "ok", redirect_uris: ["https://a.example/cb"] }), undefined)))
  const wild = refusal(await registerGuard(post({ redirect_uris: ["https://*.a.example/cb"] }), undefined))
  assert.equal(wild.status, 400)
  assert.equal((await wild.json()).error, "invalid_redirect_uri")
  const big = refusal(await registerGuard(post({ client_name: "x", pad: "p".repeat(DCR_LIMITS.bodyBytes + 10) }), undefined))
  assert.equal(big.status, 400)
  assert.equal((await big.json()).error, "invalid_client_metadata")
  assert.ok(passes(await registerGuard(post("not json"), undefined)), "malformed JSON stays the library's to refuse")
  const other = new Request("https://mcp.sedra.one/token", { method: "POST", body: "x" })
  assert.equal((await registerGuard(other, undefined)).request, other)
  const get = new Request("https://mcp.sedra.one/register", { method: "GET" })
  assert.equal((await registerGuard(get, undefined)).request, get)
  resetAnonBudget()
})

test("registerGuard hands the library the same body it read (the stream was consumed here)", async () => {
  resetAnonBudget()
  const payload = { client_name: "c", redirect_uris: ["https://a.example/cb"] }
  const out = await registerGuard(post(payload), undefined)
  assert.deepEqual(await out.request.json(), payload)
  assert.equal(out.request.headers.get("cf-connecting-ip"), "203.0.113.5")
  resetAnonBudget()
})

const streamOf = (chunks, onPull) => new ReadableStream({
  pull(c) { const next = chunks.shift(); if (!next) return c.close(); onPull?.(); c.enqueue(next) },
})
const streamed = (chunks, headers = {}, onPull) => new Request("https://mcp.sedra.one/register", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5", ...headers }, body: streamOf(chunks, onPull), duplex: "half" })

test("MCP-SEC-05 body bound: a streamed body with no Content-Length is cut off at 16 KiB, not read to the end", async () => {
  resetAnonBudget()
  let pulled = 0
  const chunk = new Uint8Array(4096).fill(120)
  const chunks = Array.from({ length: 15000 }, () => chunk) // about 60 MiB on offer
  const out = await registerGuard(streamed(chunks, {}, () => pulled++), undefined)
  assert.equal(out.refusal.status, 400)
  assert.equal((await out.refusal.json()).error, "invalid_client_metadata")
  assert.ok(pulled <= 8, `read ${pulled} chunks of 4 KiB; the limit is 4 chunks plus read-ahead`)
  resetAnonBudget()
})

test("MCP-SEC-05 body bound: a lying Content-Length does not widen the bound; a declared oversize is refused unread", async () => {
  resetAnonBudget()
  const chunk = new Uint8Array(4096).fill(120)
  const lying = await registerGuard(streamed(Array.from({ length: 100 }, () => chunk), { "content-length": "10" }), undefined)
  assert.equal(lying.refusal.status, 400)
  let pulled = 0
  const declared = await registerGuard(streamed(Array.from({ length: 100 }, () => chunk), { "content-length": String(60 * 1024 * 1024) }, () => pulled++), undefined)
  assert.equal(declared.refusal.status, 400)
  assert.ok(pulled <= 1, "a declared oversize body is not read")
  assert.equal(await readBounded(post("x".repeat(DCR_LIMITS.bodyBytes)), DCR_LIMITS.bodyBytes).then((b) => b.length), DCR_LIMITS.bodyBytes, "exactly the limit is allowed")
  assert.equal(await readBounded(post("x".repeat(DCR_LIMITS.bodyBytes + 1)), DCR_LIMITS.bodyBytes), null)
  resetAnonBudget()
})

test("guard refusals carry the OAuth library's CORS headers when the request has an Origin", async () => {
  resetAnonBudget()
  const origin = { origin: "https://app.example" }
  const check = (r) => {
    assert.equal(r.headers.get("access-control-allow-origin"), "https://app.example")
    assert.match(r.headers.get("access-control-expose-headers"), /Retry-After/)
    assert.match(r.headers.get("vary"), /Origin/)
  }
  check(refusal(await registerGuard(post({ redirect_uris: ["https://*.a.example/cb"] }, origin), undefined)))
  check(refusal(await registerGuard(post({ client_name: "c" }, origin), limiter(0))))
  check(await authorizeGuard(new Request("https://mcp.sedra.one/authorize", { headers: origin }), limiter(0)))
  assert.equal(refusal(await registerGuard(post({ redirect_uris: ["https://*.a.example/cb"] }), undefined)).headers.get("access-control-allow-origin"), null)
  resetAnonBudget()
})

test("MCP-SEC-02: /register and /authorize are limited per IP (429 with retry-after); other paths are untouched", async () => {
  resetAnonBudget()
  const l = limiter(2)
  const ok = { client_name: "c", redirect_uris: ["https://a.example/cb"] }
  assert.ok(passes(await registerGuard(post(ok), l)))
  assert.ok(passes(await registerGuard(post(ok), l)))
  const r = refusal(await registerGuard(post(ok), l))
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "60")
  const a = limiter(1)
  const get = () => new Request("https://mcp.sedra.one/authorize?client_id=x", { headers: { "cf-connecting-ip": "203.0.113.5" } })
  assert.equal(await authorizeGuard(get(), a), null)
  assert.equal((await authorizeGuard(get(), a)).status, 429)
  assert.equal(await authorizeGuard(new Request("https://mcp.sedra.one/authorize/consent", { method: "POST" }), limiter(0)), null, "form posts have their own claim and limits")
  assert.equal(await authorizeGuard(get(), undefined), null)
  resetAnonBudget()
})

test("limiter keys: exact IPv4, IPv6 grouped by /64, IPv4-mapped as IPv4", async () => {
  assert.equal(clientKey("203.0.113.5"), "203.0.113.5")
  assert.equal(clientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), clientKey("2001:db8:1:2::1"))
  assert.equal(clientKey("2001:DB8:1:2:0:0:0:9"), clientKey("2001:db8:1:2::"))
  assert.notEqual(clientKey("2001:db8:1:2::1"), clientKey("2001:db8:1:3::1"))
  assert.equal(clientKey("::ffff:203.0.113.5"), "203.0.113.5")
  assert.equal(clientKey("::1"), clientKey("0:0:0:0:ffff::1"), "same /64 (all zero)")
  assert.equal(clientKey(null), "unknown")
  assert.equal(clientKey("not an ip:"), "not an ip:")
  const keys = []
  const l = { limit: async ({ key }) => { keys.push(key); return { success: true } } }
  for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:ffff::9"]) await registerGuard(post({ client_name: "c" }, { "cf-connecting-ip": ip }), l)
  assert.equal(keys[0], keys[1])
  assert.match(keys[0], /^register:2001:db8:1:2::\/64$/)
  resetAnonBudget()
})

test("MCP-SEC-03: only supported scopes reach the grant", () => {
  assert.deepEqual(grantableScopes(["sedra", "admin", "owner:*"]), ["sedra"])
  assert.deepEqual(grantableScopes(["admin"]), ["sedra"])
  assert.deepEqual(grantableScopes(undefined), ["sedra"])
  assert.deepEqual(grantableScopes([]), ["sedra"])
})

const reg = (ip, body = { client_name: "c", redirect_uris: ["https://a.example/cb"] }) => post(body, { "cf-connecting-ip": ip })
const day = Date.UTC(2026, 11, 25)

test("budget: a client past its daily share is refused 429 without touching the total; the next UTC day clears it", () => {
  resetAnonBudget()
  const env = { ANON_DAILY_BUDGET: "100", ANON_DAILY_PER_IP: "3" }
  for (let i = 0; i < 3; i++) assert.equal(anonBudgetCharge("a", env, day), null)
  const over = anonBudgetCharge("a", env, day)
  assert.equal(over.status, 429)
  assert.ok(Number(over.headers.get("retry-after")) >= 60)
  for (let i = 0; i < 97; i++) assert.equal(anonBudgetCharge(`k${i}`, env, day), null, "the refused client spent none of the total")
  assert.equal(anonBudgetCharge("late", env, day).status, 503, "total spent after exactly 100 charges")
  assert.equal(anonBudgetCharge("a", env, day + 86_400_000), null)
  resetAnonBudget()
})

test("budget: refused and invalid traffic never spends it; an honest IP is unaffected after an attacker exhausts its own share", async () => {
  resetAnonBudget()
  const env = { ANON_DAILY_BUDGET: "20", ANON_DAILY_PER_IP: "5" }
  const attacker = "198.51.100.9"
  // 500 rate-limited requests: refused by the limiter first, nothing charged
  for (let i = 0; i < 500; i++) assert.equal((await registerGuard(reg(attacker), limiter(0), env, day)).refusal.status, 429)
  // 500 invalid (wildcard, oversized, bare) requests that pass the limiter: refused 400, nothing charged
  for (let i = 0; i < 200; i++) assert.equal((await registerGuard(reg(attacker, { redirect_uris: ["https://*.x/cb"] }), undefined, env, day)).refusal.status, 400)
  for (let i = 0; i < 200; i++) assert.equal((await registerGuard(reg(attacker, { pad: "p".repeat(20000) }), undefined, env, day)).refusal.status, 400)
  for (let i = 0; i < 100; i++) assert.ok(passes(await registerGuard(reg(attacker, "not json"), undefined, env, day)))
  assert.equal(anonBudgetCharge("probe", { ...env, ANON_DAILY_PER_IP: "1" }, day), null, "total still has room")
  resetAnonBudget()
  // valid traffic from the attacker is capped at its share, and an honest IP still gets in
  let ok = 0, share = 0
  for (let i = 0; i < 100; i++) { const o = await registerGuard(reg(attacker), undefined, env, day); if (passes(o)) ok++; else if (o.refusal.status === 429) share++ }
  assert.equal(ok, 5)
  assert.equal(share, 95)
  assert.ok(passes(await registerGuard(reg("203.0.113.77"), undefined, env, day)), "honest IP unaffected")
  assert.equal(authorizeBudget(new Request("https://mcp.sedra.one/authorize", { headers: { "cf-connecting-ip": "203.0.113.78" } }), env, day), null)
  resetAnonBudget()
})

test("budget: IPv6 addresses of one /64 share one share; another /64 does not", async () => {
  resetAnonBudget()
  const env = { ANON_DAILY_PER_IP: "2" }
  assert.ok(passes(await registerGuard(reg("2001:db8:5:6::1"), undefined, env, day)))
  assert.ok(passes(await registerGuard(reg("2001:db8:5:6:dead:beef:0:2"), undefined, env, day)))
  assert.equal((await registerGuard(reg("2001:db8:5:6:1:2:3:4"), undefined, env, day)).refusal.status, 429)
  assert.ok(passes(await registerGuard(reg("2001:db8:5:7::1"), undefined, env, day)))
  resetAnonBudget()
})

test("budget: guard order is limiter, then size/validation, then budget; /authorize is charged only when asked to (after validation)", async () => {
  resetAnonBudget()
  const env = { ANON_DAILY_BUDGET: "1" }
  const calls = []
  const l = { limit: async () => { calls.push("limiter"); return { success: true } } }
  // an invalid body is refused after the limiter and before the budget: the one-request budget is still free
  assert.equal((await registerGuard(reg("203.0.113.1", { client_name: "n".repeat(500) }), l, env, day)).refusal.status, 400)
  assert.deepEqual(calls, ["limiter"])
  // authorizeGuard (the limiter) never charges the budget
  for (let i = 0; i < 5; i++) assert.equal(await authorizeGuard(new Request("https://mcp.sedra.one/authorize?x=1", { headers: { "cf-connecting-ip": "203.0.113.1" } }), l), null)
  assert.ok(passes(await registerGuard(reg("203.0.113.1"), l, env, day)), "budget untouched by all of the above")
  assert.equal((await registerGuard(reg("203.0.113.2"), l, env, day)).refusal.status, 503)
  assert.equal(authorizeBudget(new Request("https://mcp.sedra.one/authorize", { headers: { origin: "https://app.example" } }), env, day).status, 503)
  resetAnonBudget()
})
