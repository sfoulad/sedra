/**
 * Independent security regression tests for the OAuth and MCP edge as ChatGPT uses it (dynamic client registration or
 * a Client ID Metadata Document, authorization code with PKCE, refresh rotation, resource-bound tokens).
 *
 * Offline: the real Worker (src/index.ts) bundled with esbuild, the real OAuth library, the real authorize pages and
 * the real AuthzClaim object; only the MCP session library, Sedra Core (global fetch) and Cloudflare storage are
 * in-memory stand-ins (test/support/gateway-harness.mjs). No network, no secrets, no model calls.
 *
 * Convention: a test asserts the SECURE behaviour. Where production does not yet behave that way, the test is marked
 * `gapTest` (support/expected-gap.mjs) with the finding id: it passes while the gap exists and FAILS with "finding MCP-SEC-nn
 * fixed: convert this expected-gap test" once the secure behaviour appears, so a fix forces a visible change in CI.
 */
import test from "node:test"
import assert from "node:assert/strict"
import * as H from "./support/gateway-harness.mjs"
import { gapTest } from "./support/expected-gap.mjs"

const quiet = console.warn, loud = console.log
console.warn = () => {}
console.log = (...a) => { if (!String(a[0]).startsWith('{"event"')) loud(...a) } // the gateway's structured log lines
const core = H.fakeCore()
const realFetch = globalThis.fetch
/** Metadata documents served for CIMD client ids (the only outbound fetch the gateway makes besides Core). */
const docs = new Map()
const fetched = []
globalThis.fetch = async (url, init) => {
  const u = String(url)
  const parsed = URL.canParse(u) ? new URL(u) : null
  if (parsed && parsed.protocol === "https:" && parsed.host === "api.sedra.test") return core.handler(url, init)
  fetched.push(u)
  const d = docs.get(u)
  if (!d) return new Response("not found", { status: 404 })
  return new Response(typeof d.body === "string" ? d.body : JSON.stringify(d.body), { status: d.status ?? 200, headers: { "content-type": "application/json", ...(d.headers ?? {}) } })
}
process.on("exit", () => { globalThis.fetch = realFetch; console.warn = quiet; console.log = loud })
const env = H.makeEnv()
const { challenge } = H.pkce()
const html = async (r) => r.text()
const refused = (r) => assert.ok(r.status >= 400 && r.status < 500, `expected a 4xx, got ${r.status}`)
const authorize = (o) => H.call(env, new Request(H.authorizeUrl({ code_challenge: challenge, ...o }), { redirect: "manual" }))

/* ------------------------------------------------------------------ 1. PKCE */

test("PKCE: authorization requests without a challenge, or with method plain, are refused (no sign-in page, no redirect)", async () => {
  const c = (await H.register(env)).body
  for (const q of [{ code_challenge: undefined }, { code_challenge_method: "plain" }, { code_challenge_method: "S512" }, { code_challenge_method: "" }]) {
    const url = new URL(H.authorizeUrl({ client_id: c.client_id }))
    for (const [k, v] of Object.entries({ code_challenge: challenge, ...q })) v === undefined ? url.searchParams.delete(k) : url.searchParams.set(k, v)
    const r = await H.call(env, new Request(url, { redirect: "manual" }))
    assert.equal(r.status, 400, JSON.stringify(q))
    assert.equal(r.headers.get("location"), null, "an invalid request never redirects")
  }
})

test("PKCE: exchange needs the matching code_verifier (missing, wrong); a failed attempt does not burn or weaken the code; the right one works once", async () => {
  const g = await H.grant(env, core)
  assert.ok(g.code, "authorization issued a code")
  assert.equal((await H.exchange(env, g, { code_verifier: undefined })).status, 400, "missing verifier")
  assert.equal((await H.exchange(env, g, { code_verifier: "x".repeat(43) })).status, 400, "wrong verifier")
  assert.equal((await H.exchange(env, g, { code_verifier: g.verifier.slice(0, -1) + (g.verifier.endsWith("A") ? "B" : "A") })).status, 400, "verifier off by one character")
  const ok = await H.exchange(env, g)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.ok(ok.body.access_token && ok.body.refresh_token)
})

test("authorization code: bound to its client and its redirect_uri; the state is returned unchanged", async () => {
  const other = (await H.register(env)).body
  const g = await H.grant(env, core, { query: { state: "s/t a+t=e&x?y%20é" } })
  assert.equal(new URL(g.loc).searchParams.get("state"), "s/t a+t=e&x?y%20é", "state echoed verbatim")
  assert.equal(new URL(g.loc).origin + new URL(g.loc).pathname, H.CALLBACK, "redirect only to the registered redirect_uri")
  assert.equal((await H.exchange(env, g, { client_id: other.client_id })).status, 400, "another registered client cannot redeem it")
  assert.equal((await H.exchange(env, g, { redirect_uri: "http://127.0.0.1:43123/other" })).status, 400, "another redirect_uri cannot redeem it")
  assert.equal((await H.exchange(env, g)).status, 200, "the legitimate exchange still works after failed attempts")
})

gapTest(test, "authorization code: the token request may not omit a redirect_uri that the authorization request carried (RFC 6749 4.1.3, FINDING MCP-SEC-08)", "accepted when omitted", async () => {
  const g = await H.grant(env, core)
  assert.equal((await H.exchange(env, g, { redirect_uri: undefined })).status, 400)
})

test("authorization code replay: the second exchange fails and the tokens of the first are revoked (RFC 6749 4.1.2)", async () => {
  const g = await H.grant(env, core)
  const first = await H.exchange(env, g)
  assert.equal(first.status, 200)
  assert.equal((await H.mcpCall(env, first.body.access_token, H.rpc("ping"))).status, 200)
  const second = await H.exchange(env, g)
  assert.equal(second.status, 400)
  assert.equal(second.body.error, "invalid_grant")
  assert.equal((await H.mcpCall(env, first.body.access_token, H.rpc("ping"))).status, 401, "access token of the replayed code is revoked")
  assert.equal((await H.refresh(env, g.reg.client_id, first.body.refresh_token)).status, 400, "and so is its refresh token")
})

test("state and authorization state are single use; an authorization state cannot be reused after completion", async () => {
  const g = await H.grant(env, core)
  const again = await H.call(env, new Request(`${H.ORIGIN}/authorize/code`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: H.ORIGIN }, body: new URLSearchParams({ s: g.s, csrf: g.csrf, token: g.cred }) }))
  refused(again)
  assert.equal(again.headers.get("location"), null)
})

/* ------------------------------------------------------------------ consent page: CSRF and framing */

test("authorization pages cannot be framed and are not cached or sniffed", async () => {
  const c = (await H.register(env)).body
  const r = await authorize({ client_id: c.client_id })
  assert.equal(r.status, 200)
  assert.equal(r.headers.get("x-frame-options"), "DENY")
  assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/)
  assert.match(r.headers.get("content-security-policy"), /default-src 'none'/)
  assert.match(r.headers.get("content-security-policy"), /script-src 'none'/, "no script on the sign-in page without a provider button")
  assert.match(r.headers.get("content-security-policy"), /base-uri 'none'/)
  assert.equal(r.headers.get("x-content-type-options"), "nosniff")
  assert.match(r.headers.get("cache-control"), /no-store/)
  const consent = await H.call(env, new Request(`${H.ORIGIN}/authorize/consent?s=${"x".repeat(24)}`))
  assert.equal(consent.headers.get("x-frame-options"), "DENY", "error and expired pages too")
})

test("consent and code forms: cross-site posts, a missing or foreign CSRF token and another authorization's token are all refused", async () => {
  const a = await H.grant(env, core, { query: {} }) // completes; use fresh states below
  void a
  const c = (await H.register(env)).body
  const open = async () => { const t = await html(await authorize({ client_id: c.client_id })); return { s: /name="s" value="([^"]+)"/.exec(t)[1], csrf: /name="csrf" value="([^"]+)"/.exec(t)[1] } }
  const one = await open(), two = await open()
  const cred = H.credential(); core.add(cred)
  const post = (path, fields, headers = {}) => H.call(env, new Request(H.ORIGIN + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) }))
  for (const path of ["/authorize/consent", "/authorize/code", "/authorize"]) {
    const field = path === "/authorize" ? "state_id" : "s"
    const base = { [field]: one.s, csrf: one.csrf, token: cred, decision: "allow", tenant: "ten_x", access: "assistant" }
    refused(await post(path, base, { origin: "https://evil.example" }))
    refused(await post(path, base, { origin: H.ORIGIN, "sec-fetch-site": "cross-site" }))
    refused(await post(path, { ...base, csrf: "" }, { origin: H.ORIGIN }))
    refused(await post(path, { ...base, csrf: "A".repeat(32) }, { origin: H.ORIGIN }))
    refused(await post(path, { ...base, csrf: two.csrf }, { origin: H.ORIGIN })) // another authorization's token
    refused(await post(path, { ...base, [field]: "a".repeat(32) }, { origin: H.ORIGIN })) // unknown state
  }
  assert.equal(core.calls.filter((x) => x.path.startsWith("/sedra/app/ai/authorizations")).length, 0, "no connection was created by any refused post")
  const deny = await post("/authorize/consent", { s: "a".repeat(24), csrf: "x", decision: "deny" }, { origin: "https://evil.example" })
  refused(deny)
  assert.equal(deny.headers.get("location"), null, "a forged deny does not redirect anywhere either")
})

test("GET /authorize/consent never approves anything; without a session it shows the sign-in page", async () => {
  const c = (await H.register(env)).body
  const t = await html(await authorize({ client_id: c.client_id }))
  const s = /name="s" value="([^"]+)"/.exec(t)[1]
  const r = await H.call(env, new Request(`${H.ORIGIN}/authorize/consent?s=${s}&decision=allow&tenant=ten_x`, { redirect: "manual" }))
  assert.equal(r.headers.get("location"), null)
  assert.ok(!(await r.text()).includes('value="allow"'), "no Allow button without a signed-in session")
})

/* ------------------------------------------------------------------ 2. audience, scope, refresh */

test("tokens are bound to one resource: /mcp tokens are refused at the root endpoint and the reverse; unknown resources are refused", async () => {
  const mcp = await H.exchange(env, await H.grant(env, core))
  assert.equal((await H.mcpCall(env, mcp.body.access_token, H.rpc("ping"), {}, "/mcp")).status, 200)
  assert.equal((await H.mcpCall(env, mcp.body.access_token, H.rpc("ping"), {}, "/")).status, 401)
  const g = await H.grant(env, core, { query: { resource: H.ORIGIN } })
  const root = await H.exchange(env, g, { resource: H.ORIGIN })
  assert.equal(root.body.resource, H.ORIGIN)
  assert.equal((await H.mcpCall(env, root.body.access_token, H.rpc("ping"), {}, "/")).status, 200)
  assert.equal((await H.mcpCall(env, root.body.access_token, H.rpc("ping"), {}, "/mcp")).status, 401)
  for (const resource of ["https://evil.example/mcp", "https://mcp.sedra.one.evil.example/mcp", "https://mcp.sedra.one/mcp/../x", "http://mcp.sedra.one/mcp"]) {
    const c = (await H.register(env)).body
    assert.equal((await authorize({ client_id: c.client_id, resource })).status, 400, `authorize resource=${resource}`)
  }
  const g2 = await H.grant(env, core)
  assert.equal((await H.exchange(env, g2, { resource: "https://evil.example/mcp" })).status, 400, "token request naming another resource")
  assert.equal((await H.exchange(env, g2, { resource: H.ORIGIN })).status, 400, "a grant for /mcp cannot be exchanged for a root token")
})

test("a token minted for a Sedra connection never works as another connection's, and forged ids never reach the library", async () => {
  const a = await H.exchange(env, await H.grant(env, core))
  const b = await H.exchange(env, await H.grant(env, core))
  const [idA] = a.body.access_token.split(":"), [idB, grantB, secretB] = b.body.access_token.split(":")
  assert.notEqual(idA, idB)
  assert.equal((await H.mcpCall(env, `${idA}:${grantB}:${secretB}`, H.rpc("ping"))).status, 401, "A's connection id with B's grant")
  assert.equal((await H.mcpCall(env, b.body.access_token.slice(0, -1) + (b.body.access_token.endsWith("x") ? "y" : "x"), H.rpc("ping"))).status, 401, "tampered secret (the last character always differs; a fixed replacement equalled the real one 1 time in 64)")
  assert.equal((await H.mcpCall(env, b.body.refresh_token, H.rpc("ping"))).status, 401, "a refresh token is not an access token")
})

test("scope: the token never grants more than Sedra's one scope to the gateway; Core decides what the credential may do", async () => {
  const g = await H.grant(env, core, { query: { scope: "sedra admin owner:* finance:write" } })
  const t = await H.exchange(env, g)
  assert.equal(t.status, 200)
  // The gateway only requires "sedra"; real authority is the Core connection behind the grant (scopes chosen on the consent page).
  assert.ok(t.body.scope.split(" ").includes("sedra"))
})
gapTest(test, "scope: unsupported scopes requested at authorization are not echoed into the token (FINDING MCP-SEC-03)", "library echoes requested scopes it does not support", async () => {
  const g = await H.grant(env, core, { query: { scope: "sedra admin owner:*" } })
  const t = await H.exchange(env, g)
  assert.equal(t.body.scope, "sedra")
})
test("scope: a refresh cannot widen scope or switch resource", async () => {
  const g = await H.grant(env, core)
  const t = await H.exchange(env, g)
  const up = await H.refresh(env, g.reg.client_id, t.body.refresh_token, { scope: "sedra admin" })
  assert.ok(up.status === 400 || (up.status === 200 && up.body.scope === "sedra"), JSON.stringify(up))
  const t2 = await H.exchange(env, await H.grant(env, core))
  refused(await H.refresh(env, "x", t2.body.refresh_token)) // unknown client
})

test("refresh rotation: a refresh gives a new refresh token and the other client or a different client_id cannot use it", async () => {
  const g = await H.grant(env, core), other = (await H.register(env)).body
  const t = await H.exchange(env, g)
  assert.equal((await H.refresh(env, other.client_id, t.body.refresh_token)).status, 400, "another client")
  const r1 = await H.refresh(env, g.reg.client_id, t.body.refresh_token)
  assert.equal(r1.status, 200)
  assert.notEqual(r1.body.refresh_token, t.body.refresh_token)
  assert.equal((await H.refresh(env, g.reg.client_id, r1.body.refresh_token)).status, 200, "the new token works")
})

gapTest(test, "refresh reuse: a rotated-out refresh token is dead once the successor is used, and presenting it revokes the grant (FINDING MCP-SEC-01)", "workers-oauth-provider 1.4.0 keeps the previous token valid indefinitely and each use re-arms it", async () => {
  const g = await H.grant(env, core)
  const t = await H.exchange(env, g)
  const r1 = t.body.refresh_token
  const a = await H.refresh(env, g.reg.client_id, r1) // legitimate client rotates r1 -> a
  assert.equal(a.status, 200)
  const c = await H.refresh(env, g.reg.client_id, a.body.refresh_token) // and keeps going: a -> c
  assert.equal(c.status, 200)
  const stolen = await H.refresh(env, g.reg.client_id, r1) // a thief replays r1, long after rotation
  assert.equal(stolen.status, 400, "reuse of a rotated-out refresh token must fail")
  assert.equal((await H.refresh(env, g.reg.client_id, c.body.refresh_token)).status, 400, "reuse detection revokes the whole grant (OAuth 2.1 BCP)")
})

test("refresh reuse: the observed behaviour is pinned so that a library upgrade is noticed (previous token accepted again and again)", async () => {
  const g = await H.grant(env, core)
  const t = await H.exchange(env, g)
  const r1 = t.body.refresh_token
  const a = await H.refresh(env, g.reg.client_id, r1)
  const b = await H.refresh(env, g.reg.client_id, r1)
  const legitimateNow = await H.refresh(env, g.reg.client_id, a.body.refresh_token)
  const stolenAgain = await H.refresh(env, g.reg.client_id, r1)
  // Documented: the thief keeps access, the real client is locked out. When MCP-SEC-01 is fixed this test must be deleted.
  assert.deepEqual([a.status, b.status, legitimateNow.status, stolenAgain.status], [200, 200, 400, 200])
})

/* ------------------------------------------------------------------ revocation */

test("RFC 7009: revoking an access token or a refresh token takes effect at once; another client cannot revoke it", async () => {
  let g = await H.grant(env, core), t = await H.exchange(env, g)
  const other = (await H.register(env)).body
  await H.call(env, H.tokenReq({ token: t.body.access_token, client_id: other.client_id }))
  assert.equal((await H.mcpCall(env, t.body.access_token, H.rpc("ping"))).status, 200, "a different client's revocation request does nothing")
  const rv = await H.call(env, H.tokenReq({ token: t.body.access_token, client_id: g.reg.client_id }))
  assert.equal(rv.status, 200)
  assert.equal((await H.mcpCall(env, t.body.access_token, H.rpc("ping"))).status, 401)
  g = await H.grant(env, core); t = await H.exchange(env, g)
  await H.call(env, H.tokenReq({ token: t.body.refresh_token, client_id: g.reg.client_id, token_type_hint: "refresh_token" }))
  assert.equal((await H.mcpCall(env, t.body.access_token, H.rpc("ping"))).status, 401, "revoking the refresh token ends the whole grant")
  assert.equal((await H.refresh(env, g.reg.client_id, t.body.refresh_token)).status, 400)
})

test("revoked in the Sedra app: initialize and tools/list fail at once; refresh is invalid_grant and kills the grant's access token", async () => {
  const g = await H.grant(env, core), t = await H.exchange(env, g)
  const init = H.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })
  assert.equal((await H.mcpCall(env, t.body.access_token, init)).status, 200)
  core.connections.get(g.cred).status = "revoked"
  assert.equal((await H.mcpCall(env, t.body.access_token, init)).status, 401, "new session refused")
  assert.equal((await H.mcpCall(env, t.body.access_token, H.rpc("tools/list"))).status, 401, "tools/list refused")
  const r = await H.refresh(env, g.reg.client_id, t.body.refresh_token)
  assert.equal(r.status, 400)
  assert.equal(r.body.error, "invalid_grant")
  assert.equal((await H.mcpCall(env, t.body.access_token, H.rpc("ping"))).status, 401, "the failed refresh revoked the grant")
})

test("revoked in the Sedra app: tools/call is still forwarded by the gateway and relies on Core to refuse (documented limit, MCP-SEC-06)", async () => {
  const g = await H.grant(env, core), t = await H.exchange(env, g)
  core.connections.get(g.cred).status = "revoked"
  const r = await H.mcpCall(env, t.body.access_token, H.rpc("tools/call", { name: "orders_list", arguments: {} }))
  // The gateway has no per-call liveness check; the real boundary is Core (backend spec: ai-connection revocation).
  assert.equal(r.status, 200)
})

test("a Sedra developer credential sent as a Bearer token is verified against Core on every request and a revoked one is refused", async () => {
  const cred = H.credential(); core.add(cred)
  assert.equal((await H.mcpCall(env, cred, H.rpc("ping"))).status, 200)
  core.connections.get(cred).status = "revoked"
  assert.equal((await H.mcpCall(env, cred, H.rpc("ping"))).status, 401)
  assert.equal((await H.mcpCall(env, H.credential(), H.rpc("ping"))).status, 401, "unknown credential")
})

/* ------------------------------------------------------------------ 3. client registration and metadata */

const dcr = async (meta) => (await H.register(env, meta))
test("DCR: dangerous or malformed redirect URIs are rejected at registration", async () => {
  for (const uri of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vbscript:x", "https://chatgpt.com/cb#frag", "https://chatgpt.com@evil.example/cb", "http://evil.example/cb", "http://chatgpt.com/cb", "com.evil.app:/cb", "//evil.example/cb", "not a url", ""]) {
    const r = await dcr({ redirect_uris: [uri] })
    assert.equal(r.status, 400, `registered ${JSON.stringify(uri)}: ${JSON.stringify(r.body)}`)
  }
  for (const bad of [[], "https://a.example/cb", null, {}, [1], [null]]) assert.equal((await dcr({ redirect_uris: bad })).status, 400, JSON.stringify(bad))
  assert.equal((await dcr({ logo_uri: "javascript:alert(1)" })).status, 400)
  assert.equal((await dcr({ grant_types: ["implicit"] })).status, 400)
})

test("DCR: wildcard redirect URIs are stored literally and never match a real host", async () => {
  const w = (await dcr({ redirect_uris: ["https://*.chatgpt.com/cb"] })).body
  for (const ru of ["https://a.chatgpt.com/cb", "https://chatgpt.com/cb", "https://evil.example/cb", "https://x.evil.example/?https://*.chatgpt.com/cb"]) assert.equal((await authorize({ client_id: w.client_id, redirect_uri: ru })).status, 400, ru)
})
gapTest(test, "DCR: wildcard redirect URIs are refused at registration (FINDING MCP-SEC-07)", "accepted and stored; harmless today because matching is exact, but misleading in the consent page and a footgun if matching changes", async () => {
  assert.equal((await dcr({ redirect_uris: ["https://*.chatgpt.com/cb"] })).status, 400)
})

test("redirect_uri matching is exact: path, trailing slash, query, case of host, port, scheme, userinfo and look-alike hosts never match; errors never redirect", async () => {
  const c = (await dcr({ redirect_uris: ["https://chatgpt.com/connector/oauth/abc", H.CALLBACK] })).body
  const variants = ["https://chatgpt.com/connector/oauth/abc/", "https://chatgpt.com/connector/oauth/abc?x=1", "https://chatgpt.com/connector/oauth/ABC", "https://chatgpt.com:8443/connector/oauth/abc", "http://chatgpt.com/connector/oauth/abc",
    "https://chatgpt.com.evil.example/connector/oauth/abc", "https://evilchatgpt.com/connector/oauth/abc", "https://chatgpt.com@evil.example/connector/oauth/abc", "https://chatgpt.com%2f@evil.example/x", "https://chatg\u0440t.com/connector/oauth/abc", "https://chatgpt.com/connector/oauth/abc#x",
    "https://chatgpt.com/connector/oauth/abc/../x", "javascript:alert(1)", "data:text/html,x", "https://openai.com/connector/oauth/abc", "https://chatgpt.com\\@evil.example/connector/oauth/abc", "http://127.0.0.1:43123/callback?x=1", "http://127.0.0.1:43123/callback/"]
  for (const ru of variants) {
    const r = await authorize({ client_id: c.client_id, redirect_uri: ru })
    assert.equal(r.status, 400, ru)
    assert.equal(r.headers.get("location"), null, `open redirect to ${ru}`)
    const body = await r.text()
    assert.ok(!body.includes("evil.example") || body.includes("&lt;") || !/href=["'][^"']*evil\.example/.test(body), "the refused URI is not rendered as a link")
  }
  assert.equal((await authorize({ client_id: c.client_id, redirect_uri: "https://chatgpt.com/connector/oauth/abc" })).status, 200, "the registered one still works")
})

test("DCR: names and metadata are inert in the consent pages: markup escaped, control and bidi characters dropped, long names cut", async () => {
  const evil = '<img src=x onerror=alert(1)>Chat\u202eGPT\u200b\u2066 "><script>alert(1)</script>'
  const c = (await dcr({ client_name: evil, client_uri: "javascript:alert(1)".replace("javascript", "https"), tos_uri: "https://evil.example/t", policy_uri: "https://evil.example/p" })).body
  const body = await (await authorize({ client_id: c.client_id })).text()
  assert.ok(!/<img src=x|<script/i.test(body), "no injected element")
  assert.ok(body.includes("&lt;img src=x"), "the name is shown escaped")
  for (const ch of ["\u202e", "\u200b", "\u2066"]) assert.ok(!body.includes(ch), `U+${ch.codePointAt(0).toString(16)} must not reach the page`)
  const long = (await dcr({ client_name: "N".repeat(5000) })).body
  const lt = await (await authorize({ client_id: long.client_id })).text()
  assert.ok(!lt.includes("N".repeat(200)), "client name is cut")
})

test("DCR: a self-registered client can use any name, including ChatGPT, but is never labelled verified, and the page names where it returns to", async () => {
  for (const meta of [{ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector/oauth/abc"] }, { client_name: "ChatGPT (verified by OpenAI)", redirect_uris: ["https://evil.example/cb"] }, { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }, { client_name: "OpenAI", redirect_uris: ["https://xn--openai-9ya.com/cb"] }]) {
    const c = (await dcr(meta)).body
    const body = await (await authorize({ client_id: c.client_id, redirect_uri: meta.redirect_uris[0] })).text()
    assert.ok(!/class="badge"/.test(body), `${meta.client_name}: no verified badge`)
    assert.match(body, /unverified/i)
    assert.ok(body.includes(new URL(meta.redirect_uris[0]).host), "the real redirect host is shown")
  }
})

test("DCR: oversized or malformed registration bodies are refused (1 MiB cap, invalid JSON, wrong types)", async () => {
  const big = await H.call(env, new Request(`${H.ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "x".repeat(3_000_000), redirect_uris: [H.CALLBACK] }) }))
  assert.equal(big.status, 413)
  for (const body of ["{bad", "null", "[]", '"x"', "1"]) { const r = await H.call(env, new Request(`${H.ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body })); refused(r) }
  const wrongType = await H.call(env, new Request(`${H.ORIGIN}/register`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }))
  refused(wrongType)
})

gapTest(test, "DCR: a registration may not carry thousands of redirect URIs or a huge logo/name payload (FINDING MCP-SEC-05)", "5000 redirect URIs and 10 kB names are stored; only the 1 MiB body cap applies", async () => {
  const r = await dcr({ redirect_uris: Array.from({ length: 5000 }, (_, i) => `https://a.example/${i}`) })
  assert.equal(r.status, 400)
})

gapTest(test, "DCR and /authorize: unauthenticated callers can write to KV without limit from one address (FINDING MCP-SEC-02)", "no rate limit on /register or /authorize; each call is a KV write against a 1,000/day allowance", async () => {
  const e = H.makeEnv()
  let writes = 0
  const put = e.OAUTH_KV.put
  e.OAUTH_KV.put = async (...a) => { writes++; return put(...a) }
  let limited = 0
  for (let i = 0; i < 300; i++) {
    const r = await H.call(e, new Request(`${H.ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.1" }, body: JSON.stringify({ client_name: `n${i}`, redirect_uris: [H.CALLBACK] }) }))
    if (r.status === 429) limited++
  }
  assert.ok(limited > 0 && writes < 300, `300 registrations from one address caused ${writes} KV writes and ${limited} refusals`)
})

/* ------------------------------------------------------------------ Client ID Metadata Documents (ChatGPT uses this) */

const cimdDoc = (id, o = {}) => ({ client_id: id, client_name: "ChatGPT", redirect_uris: [H.CALLBACK, "https://chatgpt.com/connector/oauth/abc"], token_endpoint_auth_method: "none", ...o })
const cimd = (id, doc, extra = {}) => { docs.set(id, { body: doc, ...extra }); return id }
async function cimdPage(id, redirect = H.CALLBACK) {
  const r = await authorize({ client_id: id, redirect_uri: redirect })
  return { status: r.status, body: await r.text() }
}
test("CIMD: a document served by the client's own host is shown as unverified and published at that host; nothing is verified without a pin", async () => {
  const id = cimd("https://chatgpt.com/.well-known/mcp-client.json", cimdDoc("https://chatgpt.com/.well-known/mcp-client.json"))
  const p = await cimdPage(id)
  assert.equal(p.status, 200)
  assert.match(p.body, /Unverified app published at/)
  assert.ok(!/class="badge"/.test(p.body))
})

test("CIMD: look-alike hosts (subdomain, punycode homograph, userinfo, port) never show chatgpt.com as the publisher", async () => {
  for (const id of ["https://chatgpt.com.evil.example/c.json", "https://xn--chatgpt-s2e.com/c.json", "https://evil.example:8443/c.json"]) {
    const p = await cimdPage(cimd(id, cimdDoc(id)))
    assert.equal(p.status, 200, id)
    const host = new URL(id).hostname
    assert.match(p.body, new RegExp(`published at <span class="host" dir="ltr">${host.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}</span>`), id)
    assert.ok(!/published at <span class="host" dir="ltr">chatgpt\.com<\/span>/.test(p.body), id)
  }
  for (const id of ["https://chatgpt.com@evil.example/c.json", "https://evil.example/c.json#x", "https://evil.example/../c.json", "https://evil.example", "http://evil.example/c.json"]) {
    docs.set(id, { body: cimdDoc(id) })
    assert.equal((await cimdPage(id)).status, 400, id)
  }
})

test("CIMD: the document must name itself, carry no secrets, stay under the size cap, not redirect, and its redirect URIs are policy-checked", async () => {
  const cases = [
    ["mismatched client_id", (id) => cimdDoc("https://evil.example/other.json")],
    ["client_secret in document", (id) => cimdDoc(id, { client_secret: "x" })],
    ["jwks private key", (id) => cimdDoc(id, { jwks: { keys: [{ kty: "RSA", d: "x" }] } })],
    ["document over the size cap", (id) => cimdDoc(id, { client_name: "A".repeat(20000) })],
    ["javascript redirect", (id) => cimdDoc(id, { redirect_uris: ["javascript:alert(1)"] })],
    ["http non-loopback redirect", (id) => cimdDoc(id, { redirect_uris: ["http://evil.example/x"] })],
  ]
  let i = 0
  for (const [name, mk] of cases) {
    const id = `https://evil.example/cases/${i++}.json`
    docs.set(id, { body: mk(id) })
    const r = await authorize({ client_id: id, redirect_uri: name.includes("javascript") ? "javascript:alert(1)" : name.includes("http") ? "http://evil.example/x" : H.CALLBACK })
    assert.equal(r.status, 400, name)
    assert.equal(r.headers.get("location"), null, name)
  }
  const id = "https://evil.example/redirects.json"
  docs.set(id, { body: cimdDoc(id), status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } })
  fetched.length = 0
  assert.equal((await authorize({ client_id: id })).status, 400, "a redirecting metadata URL is not followed")
  assert.ok(!fetched.some((u) => u.includes("169.254")), "the redirect target was never requested")
})

test("CIMD: redirect URIs must be in the fetched document; a document cannot redirect tokens to a host it did not list", async () => {
  const id = cimd("https://evil.example/listed.json", cimdDoc("https://evil.example/listed.json", { redirect_uris: ["https://chatgpt.com/connector/oauth/abc"] }))
  assert.equal((await cimdPage(id, "https://chatgpt.com/connector/oauth/abc")).status, 200)
  assert.equal((await cimdPage(id, "https://evil.example/steal")).status, 400)
  assert.equal((await cimdPage(id, "https://chatgpt.com/connector/oauth/abc/")).status, 400)
})

test("CIMD: client names and logos from the document are inert (escaped, bidi and zero-width characters removed)", async () => {
  const id = cimd("https://evil.example/names.json", cimdDoc("https://evil.example/names.json", { client_name: "Chat\u202eGPT\u200b<img src=x onerror=alert(1)>", logo_uri: "http://169.254.169.254/l.png" }))
  const p = await cimdPage(id)
  assert.ok(!/<img src=x/i.test(p.body) && !p.body.includes("\u202e") && !p.body.includes("\u200b"))
  assert.ok(!p.body.includes("169.254.169.254"), "the logo URL is never rendered or fetched by the page")
  assert.match(p.body, /Unverified app published at/)
})

test("CIMD SSRF: the library fetches whatever https URL a client names; blocking private addresses depends on the runtime flag (see chatgpt-tool-surface.test.mjs for the workerd check)", async () => {
  // In this process there is no Workers runtime, so `global_fetch_strictly_public` cannot act. This test records that the
  // gateway adds no check of its own (MCP-SEC-04): it is a deliberate pin, so a future gateway-side allow/deny list is noticed.
  fetched.length = 0
  for (const id of ["https://169.254.169.254/c.json", "https://127.0.0.1/c.json", "https://localhost/c.json"]) { docs.set(id, { body: cimdDoc(id) }); await cimdPage(id) }
  assert.ok(fetched.some((u) => u.includes("169.254.169.254")), "pinned: no gateway-side private-address check exists")
})
