/** Authorization-page security helpers. Offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import nodeCrypto from "node:crypto"
import {
  accessCacheUntil, ACCESS_CACHE_MS, browserOpened, cimdHost, cleanClientName, clientIdentity, csp, googleLoginUri, isSameOriginPost, loginStateCookie, loginStateCookieName, loginStates,
  sessionsAllowed, signedCimdHeaders, unverifiedIdTokenNonce,
  openSession, sealSession, SESSION_ABSOLUTE_S, SESSION_IDLE_S, sessionCookie, sessionTtl, signedClientIpHeaders,
} from "../src/security.ts"

const PROD = "https://mcp.sedra.one"

test("a redirect host alone never verifies a client (DCR is unverified, even returning to claude.ai)", () => {
  const dcr = clientIdentity({ clientId: "Xk2c9AbQ1pLm0zR7", clientName: "Claude", isCimd: false })
  assert.deepEqual([dcr.verified_domain, dcr.verified_platform, dcr.metadata_host], [null, null, null])
  assert.equal(dcr.name, "Claude")
})

test("only a pinned CIMD client_id URL is verified, not every document on that host (open redirects, user content)", () => {
  for (const id of ["https://claude.ai/x", "https://claude.ai/oauth/claude-code-client-metadata/", "https://claude.ai/redirect?to=https://evil.example/doc.json", "https://claude.ai/oauth/claude-code-client-metadata?x=1"]) {
    const c = clientIdentity({ clientId: id, clientName: "Claude Code", isCimd: true })
    assert.deepEqual([c.verified_domain, c.verified_platform, c.metadata_host], [null, null, "claude.ai"], id)
  }
})

test("only a CIMD client on an exact allowlisted host is verified", () => {
  const cc = clientIdentity({ clientId: "https://claude.ai/oauth/claude-code-client-metadata", clientName: "Claude Code", isCimd: true, redirectIsLoopback: true, redirectUri: "http://localhost:53682/callback" })
  assert.equal(cc.verified_domain, "claude.ai")
  assert.equal(cc.verified_platform, "Claude Code")
  assert.equal(cc.redirect_loopback, true)
  const other = clientIdentity({ clientId: "https://agent.acme.example/client.json", clientName: "Acme", isCimd: true })
  assert.equal(other.verified_domain, null)
  assert.equal(other.metadata_host, "agent.acme.example")
  for (const id of ["https://evilclaude.ai/x", "https://claude.ai.evil.example/x", "https://foo.claude.ai/x"]) assert.equal(clientIdentity({ clientId: id, isCimd: true }).verified_domain, null, id)
  // The library must have resolved it as CIMD; a URL-looking string alone is not enough.
  assert.equal(clientIdentity({ clientId: "https://claude.ai/x", isCimd: false }).verified_domain, null)
  for (const id of ["http://claude.ai/x", "https://127.0.0.1/x", "https://[::1]/x", "https://claude.ai", "https://localhost/x"]) assert.equal(cimdHost(id), null, id)
})

test("self-declared names lose control, format and bidi characters; a missing name is not the client_id", () => {
  assert.equal(cleanClientName("Cla‮ude\u0000​  Code\n"), "Claude Code")
  assert.equal(cleanClientName("‮⁦"), null)
  assert.equal(clientIdentity({ clientId: "abc", clientName: "abc", isCimd: false }).name, null)
})

test("gateway session: 7 days idle, 30 days absolute; cached access token at most 5 minutes", () => {
  const now = Date.now()
  assert.equal(sessionTtl({}), 0)
  assert.equal(sessionTtl({ created_at: now, seen_at: now }, now), SESSION_IDLE_S)
  assert.equal(sessionTtl({ created_at: now - 8 * 86400e3, seen_at: now - 8 * 86400e3 }, now), 0)
  assert.equal(sessionTtl({ created_at: now - 29.5 * 86400e3, seen_at: now }, now), Math.floor(0.5 * 86400))
  assert.equal(sessionTtl({ created_at: now - SESSION_ABSOLUTE_S * 1000 - 1, seen_at: now }, now), 0)
  assert.equal(accessCacheUntil(1800, now), now + ACCESS_CACHE_MS)
  assert.equal(accessCacheUntil(120, now), now + 60_000)
})

test("cookies: session is __Host-, HttpOnly, Lax; the login binding is SameSite=None; Secure, short-lived, per authorization", () => {
  assert.match(sessionCookie(PROD, "abc"), /^__Host-sedra_sid=abc; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/)
  const A = "a".repeat(24), B = "b".repeat(24)
  const g = loginStateCookie(PROD, [], A)
  assert.equal(g, `__Host-sedra_login=${A}; Path=/; HttpOnly; Max-Age=600; SameSite=None; Secure`)
  assert.equal(loginStateCookieName(PROD), "__Host-sedra_login")
  // Two tabs, two authorizations: both stay bound to this browser.
  const both = loginStateCookie(PROD, [A], B)
  const req = new Request(`${PROD}/authorize/apple`, { method: "POST", headers: { cookie: both.split(";")[0] } })
  assert.deepEqual(loginStates(req, PROD), [B, A])
  assert.equal(browserOpened(req, PROD, A), true)
  assert.equal(browserOpened(req, PROD, "c".repeat(24)), false)
  assert.equal(browserOpened(new Request(`${PROD}/authorize/apple`, { method: "POST" }), PROD, A), false)
  assert.equal(loginStates(new Request(PROD, { headers: { cookie: `__Host-sedra_login=${[1, 2, 3, 4, 5, 6, 7].map((i) => String(i).repeat(24)).join(".")}` } }), PROD).length, 5)
  assert.match(loginStateCookie(PROD, [A], null), /^__Host-sedra_login=; Path=\/; HttpOnly; Max-Age=0;/)
  // Exactly the redirect URI registered with Google: no query string.
  assert.equal(googleLoginUri(PROD), "https://mcp.sedra.one/authorize/google")
  assert.equal(googleLoginUri(`${PROD}/`), "https://mcp.sedra.one/authorize/google")
})

test("form posts must be same-origin (login CSRF and session swap)", () => {
  const req = (h) => new Request(`${PROD}/authorize/email/start`, { method: "POST", headers: h })
  assert.equal(isSameOriginPost(req({ origin: PROD }), PROD), true)
  assert.equal(isSameOriginPost(req({}), PROD), true)
  assert.equal(isSameOriginPost(req({ origin: "https://evil.example" }), PROD), false)
  assert.equal(isSameOriginPost(req({ "sec-fetch-site": "cross-site" }), PROD), false)
  assert.equal(isSameOriginPost(req({ "sec-fetch-site": "same-site" }), PROD), false)
  assert.equal(isSameOriginPost(req({ "sec-fetch-site": "same-origin", origin: PROD }), PROD), true)
  // Origin: null is never accepted (the fix is the pages' same-origin referrer policy, not a looser check).
  assert.equal(isSameOriginPost(req({ origin: "null", "sec-fetch-site": "same-origin" }), PROD), false)
  assert.equal(isSameOriginPost(req({ origin: "null" }), PROD), false)
  assert.equal(isSameOriginPost(req({ origin: "null", "sec-fetch-site": "cross-site" }), PROD), false)
  assert.equal(isSameOriginPost(req({ origin: "null", "sec-fetch-site": "none" }), PROD), false)
  assert.equal(isSameOriginPost(req({ origin: "null", "sec-fetch-site": "same-site" }), PROD), false)
})

test("CSP lists exact script URLs per page and no scripts elsewhere", () => {
  assert.match(csp("none", PROD), /script-src 'none'/)
  const g = csp("google", PROD)
  assert.match(g, /script-src https:\/\/accounts\.google\.com\/gsi\/client;/)
  assert.doesNotMatch(g, /script-src[^;]*'self'/)
  const p = csp("phone", PROD)
  assert.match(p, /firebasejs\/10\.14\.1\/firebase-app-compat\.js/)
  // ADR 0018: no Firebase Auth on the phone page; Core sends the SMS.
  assert.doesNotMatch(p, /firebase-auth|identitytoolkit|securetoken|firebaseapp\.com/)
  assert.match(p, /firebase-app-check-compat\.js/)
  assert.match(p, /connect-src [^;]*https:\/\/content-firebaseappcheck\.googleapis\.com/)
  assert.match(p, /https:\/\/mcp\.sedra\.one\/authorize\/phone\.js/)
  for (const c of [g, p, csp("apple", PROD)]) { assert.match(c, /frame-ancestors 'none'/); assert.match(c, /base-uri 'none'/) }
})

test("session records are sealed at rest when a key is set", async () => {
  const key = "k".repeat(40)
  const sealed = await sealSession({ refresh: "fos_rt_secret" }, key)
  assert.match(sealed, /^enc:v1:/)
  assert.ok(!sealed.includes("fos_rt_secret"))
  assert.deepEqual(await openSession(sealed, key), { refresh: "fos_rt_secret" })
  assert.equal(await openSession(sealed, "x".repeat(40)), null)
  assert.equal(await openSession(sealed, undefined), null)
  assert.deepEqual(await openSession(await sealSession({ a: 1 }), undefined), { a: 1 })
})

test("the signed client-IP header matches Sedra Core's HMAC (clientIp)", async () => {
  const secret = "s".repeat(40)
  const h = await signedClientIpHeaders("203.0.113.9", secret, 1_800_000_000_000)
  const want = nodeCrypto.createHmac("sha256", secret).update(`203.0.113.9.${h["x-sedra-client-ip-ts"]}`).digest("base64url")
  assert.equal(h["x-sedra-client-ip-sig"], want)
  assert.deepEqual(await signedClientIpHeaders("203.0.113.9", undefined), {})
  assert.deepEqual(await signedClientIpHeaders(null, secret), {})
})

test("the signed CIMD attestation matches Sedra Core's HMAC; nothing is sent without the shared secret", async () => {
  const secret = "s".repeat(40), id = "https://claude.ai/oauth/claude-code-client-metadata"
  const h = await signedCimdHeaders(id, secret, 1_800_000_000_000)
  assert.equal(decodeURIComponent(h["x-sedra-client-cimd"]), id)
  const want = nodeCrypto.createHmac("sha256", secret).update(`cimd:${id}.${h["x-sedra-client-cimd-ts"]}`).digest("base64url")
  assert.equal(h["x-sedra-client-cimd-sig"], want)
  assert.deepEqual(await signedCimdHeaders(id, undefined), {})
  assert.deepEqual(await signedCimdHeaders(null, secret), {})
})

test("production refuses browser sessions without SESSION_ENCRYPTION_KEY (fail closed); local http may run without", () => {
  assert.equal(sessionsAllowed(PROD, undefined), false)
  assert.equal(sessionsAllowed(PROD, "short"), false)
  assert.equal(sessionsAllowed(PROD, "k".repeat(32)), true)
  assert.equal(sessionsAllowed("http://localhost:8790", undefined), true)
})

test("the Google ID token nonce is read only to find the authorization", () => {
  const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
  // Only the commitment (SHA-256 hex, 64 lowercase hex chars) is accepted: the raw nonce never appears in a token.
  assert.equal(unverifiedIdTokenNonce(jwt({ nonce: "a1".repeat(32) })), "a1".repeat(32))
  assert.equal(unverifiedIdTokenNonce(jwt({ nonce: "n".repeat(32) })), null)
  assert.equal(unverifiedIdTokenNonce(jwt({ nonce: "A1".repeat(32) })), null)
  assert.equal(unverifiedIdTokenNonce(jwt({ nonce: "bad nonce" })), null)
  assert.equal(unverifiedIdTokenNonce("not-a-jwt"), null)
  assert.equal(unverifiedIdTokenNonce(jwt({})), null)
})

test("Claude (claude.ai web, desktop and iPhone) is verified only with its published callback", () => {
  const id = "https://claude.ai/oauth/mcp-oauth-client-metadata"
  const ok = clientIdentity({ clientId: id, clientName: "Claude", isCimd: true, redirectUri: "https://claude.ai/api/mcp/auth_callback" })
  assert.deepEqual([ok.verified_domain, ok.verified_platform], ["claude.ai", "Claude"])
  for (const r of ["https://evil.example/cb", "https://claude.ai/api/mcp/auth_callback?x=1", "https://claude.ai/api/mcp/auth_callback/", "http://claude.ai/api/mcp/auth_callback", "https://claude.ai/other", null]) {
    const c = clientIdentity({ clientId: id, clientName: "Claude", isCimd: true, redirectUri: r })
    assert.deepEqual([c.verified_domain, c.verified_platform, c.metadata_host], [null, null, "claude.ai"], String(r))
  }
  // Claude Code: loopback on any port, but only the published host and path, and never https or another path.
  const code = "https://claude.ai/oauth/claude-code-client-metadata"
  for (const r of ["http://127.0.0.1:1/callback", "http://localhost/callback"]) assert.equal(clientIdentity({ clientId: code, isCimd: true, redirectUri: r }).verified_platform, "Claude Code", r)
  for (const r of ["http://localhost:5000/other", "https://localhost/callback", "http://evil.example/callback"]) assert.equal(clientIdentity({ clientId: code, isCimd: true, redirectUri: r }).verified_platform, null, r)
})
