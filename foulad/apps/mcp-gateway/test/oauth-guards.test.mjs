import test from "node:test"
import assert from "node:assert/strict"
import { anonBudgetRefusal, resetAnonBudget, dcrProblem, registerGuard, authorizeGuard, grantableScopes, DCR_LIMITS } from "../src/oauth-guards.ts"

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

test("registerGuard: refuses oversized or invalid-metadata bodies with the OAuth error codes, passes the rest on", async () => {
  assert.equal(await registerGuard(post({ client_name: "ok", redirect_uris: ["https://a.example/cb"] }), undefined), null)
  const wild = await registerGuard(post({ redirect_uris: ["https://*.a.example/cb"] }), undefined)
  assert.equal(wild.status, 400)
  assert.equal((await wild.json()).error, "invalid_redirect_uri")
  const big = await registerGuard(post({ client_name: "x", pad: "p".repeat(DCR_LIMITS.bodyBytes + 10) }), undefined)
  assert.equal(big.status, 400)
  assert.equal((await big.json()).error, "invalid_client_metadata")
  assert.equal(await registerGuard(post("not json"), undefined), null, "malformed JSON stays the library's to refuse")
  assert.equal(await registerGuard(new Request("https://mcp.sedra.one/token", { method: "POST", body: "x" }), undefined), null)
  assert.equal(await registerGuard(new Request("https://mcp.sedra.one/register", { method: "GET" }), undefined), null)
})

test("MCP-SEC-02: /register and /authorize are limited per IP (429 with retry-after); other paths are untouched", async () => {
  const l = limiter(2)
  const ok = { client_name: "c", redirect_uris: ["https://a.example/cb"] }
  assert.equal(await registerGuard(post(ok), l), null)
  assert.equal(await registerGuard(post(ok), l), null)
  const r = await registerGuard(post(ok), l)
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "60")
  const a = limiter(1)
  const get = () => new Request("https://mcp.sedra.one/authorize?client_id=x", { headers: { "cf-connecting-ip": "203.0.113.5" } })
  assert.equal(await authorizeGuard(get(), a), null)
  assert.equal((await authorizeGuard(get(), a)).status, 429)
  assert.equal(await authorizeGuard(new Request("https://mcp.sedra.one/authorize/consent", { method: "POST" }), limiter(0)), null, "form posts have their own claim and limits")
  assert.equal(await authorizeGuard(get(), undefined), null)
})

test("MCP-SEC-03: only supported scopes reach the grant", () => {
  assert.deepEqual(grantableScopes(["sedra", "admin", "owner:*"]), ["sedra"])
  assert.deepEqual(grantableScopes(["admin"]), ["sedra"])
  assert.deepEqual(grantableScopes(undefined), ["sedra"])
  assert.deepEqual(grantableScopes([]), ["sedra"])
})

test("MCP-SEC-02: anonymous KV-writing starts have a daily budget; everything else is never counted", async () => {
  resetAnonBudget()
  const env = { ANON_DAILY_BUDGET: "3" }
  const reg = () => new Request("https://mcp.sedra.one/register", { method: "POST" })
  const day = Date.UTC(2026, 11, 25)
  for (let i = 0; i < 3; i++) assert.equal(anonBudgetRefusal(reg(), env, day), null)
  const refused = anonBudgetRefusal(reg(), env, day)
  assert.equal(refused.status, 503)
  assert.equal(anonBudgetRefusal(new Request("https://mcp.sedra.one/authorize?x=1"), env, day).status, 503, "shared budget")
  for (const r of [new Request("https://mcp.sedra.one/token", { method: "POST" }), new Request("https://mcp.sedra.one/mcp", { method: "POST" }), new Request("https://mcp.sedra.one/authorize/consent", { method: "POST" })]) assert.equal(anonBudgetRefusal(r, env, day), null)
  assert.equal(anonBudgetRefusal(reg(), env, day + 86_400_000), null, "a new UTC day clears it")
  resetAnonBudget()
})
