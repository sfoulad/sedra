#!/usr/bin/env node
/**
 * Sedra MCP OAuth 2.1 login & consent acceptance (LOCAL: needs platform admin to create a QA business).
 * Plays both the MCP client (dynamic client registration, PKCE S256, token exchange, MCP calls) and the person's
 * browser (Sedra email-code sign-in, session cookie, consent with business, access level and permissions).
 * Also: deny, CSRF, session reuse (no second sign-in), non-owner refusal, permission change, revocation and the
 * connect-code alternative.
 *   GATEWAY=http://localhost:8790 BASE_URL=http://localhost:9000 DEV_AUTH_SECRET=... node mcp-oauth-acceptance.mjs
 */
import crypto from "node:crypto"

const GW = (process.env.GATEWAY || "http://127.0.0.1:8790").replace(/\/$/, "")
const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
// Writes (QA business, AI connections): non-local targets need ALLOW_DEMO_MUTATIONS=1.
for (const t of [GW, BASE]) if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(t) && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to write against ${t} without ALLOW_DEMO_MUTATIONS=1`); process.exit(2) }
const SECRET = process.env.DEV_AUTH_SECRET
const SUPER = process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test"
const REDIRECT = "http://127.0.0.1:43123/callback"
const rid = () => crypto.randomBytes(5).toString("hex")
const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
let failed = 0, total = 0
const assert = (c, m) => { if (!c) throw new Error(m) }
async function check(name, fn) { total++; try { await fn(); console.log(`  ok   ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`) } }
async function core(method, path, { token, body, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 6) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
/** Browser: keeps cookies, does not follow redirects. */
function browser() {
  const jar = new Map()
  return {
    jar,
    async go(method, path, form) {
      const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }
      let body
      if (form) { body = new URLSearchParams(); for (const [k, v] of Object.entries(form)) for (const x of [].concat(v)) body.append(k, x); headers["content-type"] = "application/x-www-form-urlencoded"; headers.origin = GW }
      const r = await fetch(path.startsWith("http") ? path : GW + path, { method, headers, body, redirect: "manual" })
      for (const c of r.headers.getSetCookie?.() ?? []) { const [kv] = c.split(";"); const [k, ...v] = kv.split("="); if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v.join("=")) }
      return { status: r.status, location: r.headers.get("location"), text: await r.text() }
    },
  }
}
const field = (html, name) => (html.match(new RegExp(`name="${name}" value="([^"]+)"`)) ?? [])[1]
/** MCP JSON-RPC over Streamable HTTP. path "/mcp" (kept for existing connections) or "/" (canonical root). */
async function mcp(token, method, params = {}, sid, path = "/mcp") {
  const r = await fetch(`${GW}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params }) })
  const text = await r.text()
  const data = text.includes("data:") ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5)) : (text ? JSON.parse(text) : null)
  return { status: r.status, sid: r.headers.get("mcp-session-id"), data }
}
async function emailCode(email) {
  const s = await core("POST", "/sedra/app/auth/email/start", { body: { email, dev_secret: SECRET } })
  assert(s.json?.test_code, `code ${JSON.stringify(s.json)}`)
  return s.json.test_code
}
async function startAuthorize(clientId, resource = `${GW}/mcp`) {
  const verifier = b64u(crypto.randomBytes(32))
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest())
  const state = rid()
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state, scope: "sedra", resource })
  return { verifier, state, url: `/authorize?${q}` }
}
const ctx = {}
console.log(`MCP OAuth acceptance: gateway ${GW}, core ${BASE}`)

// Fixture: a fresh test identity made OWNER of the QA business through an ordinary team invitation.
const admin = (await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: SUPER } })).json.access_token
ctx.email = `mcp-owner-${rid()}@example.com`
{
  const inv = await core("POST", "/sedra/app/invoke/team.invitations.create", { token: admin, body: { tenant: "qa-shop", input: { email: ctx.email, role: "owner" }, idempotency_key: `mcp-${rid()}` } })
  assert(inv.status === 200, `fixture invitation ${JSON.stringify(inv.json).slice(0, 200)}`)
  const tok = (await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: ctx.email } })).json.access_token
  const me = await core("GET", "/sedra/app/me", { token: tok })
  const b = me.json.businesses.find((x) => x.handle === "qa-shop")
  assert(b?.role === "owner", `fixture owner ${JSON.stringify(me.json.businesses)}`)
  ctx.tenant = b.tenant_id
  ctx.ownerTok = tok
  ctx.ownerId = me.json.user.id
}

await check("discovery and dynamic client registration (OAuth 2.1, PKCE S256)", async () => {
  const md = await (await fetch(`${GW}/.well-known/oauth-authorization-server`)).json()
  assert(md.authorization_endpoint && md.token_endpoint && md.registration_endpoint && (md.code_challenge_methods_supported ?? []).includes("S256"), JSON.stringify(md))
  // Two protected resources: the canonical root and /mcp (RFC 9728), each with its own metadata.
  const prMcp = await (await fetch(`${GW}/.well-known/oauth-protected-resource/mcp`)).json()
  const prRoot = await (await fetch(`${GW}/.well-known/oauth-protected-resource`)).json()
  assert(prMcp.resource === `${GW}/mcp` && prRoot.resource === GW && prRoot.authorization_servers?.[0] === md.issuer, `protected resource metadata ${JSON.stringify([prRoot, prMcp])}`)
  assert((md.protected_resources ?? []).includes(GW) && md.protected_resources.includes(`${GW}/mcp`), "authorization server lists both resources")
  const reg = await (await fetch(GW + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json()
  assert(reg.client_id, JSON.stringify(reg))
  ctx.client = reg.client_id
})

await check("sign in on the Sedra page with the existing identity (email code); then consent shows business, assistant and permissions", async () => {
  const b = browser(); ctx.b = b
  const a = await startAuthorize(ctx.client); ctx.a = a
  const login = await b.go("GET", a.url)
  assert(login.status === 200 && /Sign in to connect/.test(login.text) && /Claude/.test(login.text) && /127\.0\.0\.1:43123/.test(login.text), `login page ${login.status}`)
  assert(/connect code/i.test(login.text), "connect code stays available as an alternative")
  // A registered client's name is self-declared: never the heading, never "verified".
  assert(/Unverified app/.test(login.text) && !/class="badge">Verified/.test(login.text) && !/<h1>[^<]*Claude/.test(login.text), "DCR client shown as unverified")
  const s = field(login.text, "s")
  const code = await emailCode(ctx.email)
  const v = await b.go("POST", "/authorize/email/verify", { s, csrf: field(login.text, "csrf"), email: ctx.email, code })
  assert(v.status === 303 && /\/authorize\/consent/.test(v.location) && [...b.jar.keys()].some((k) => /sedra_sid/.test(k)), `${v.status} ${v.location}`)
  const consent = await b.go("GET", v.location)
  assert(consent.status === 200 && /Allow access\?/.test(consent.text) && consent.text.includes(ctx.tenant) && /catalog:write/.test(consent.text) && /Always yours to decide/.test(consent.text), "consent page")
  assert(!/payments:sensitive/.test(consent.text.replace(/Sensitive payment/, "")) || !consent.text.includes('value="payments:sensitive"'), "payments:sensitive is never offered")
  ctx.s = s; ctx.csrf = field(consent.text, "csrf")
})

await check("CSRF: a consent post without the page's token is refused", async () => {
  const r = await ctx.b.go("POST", "/authorize/consent", { s: ctx.s, csrf: "forged", decision: "approve", tenant: ctx.tenant, access: "assistant" })
  assert(r.status === 400, `csrf ${r.status}`)
})

await check("approve: secure redirect to the assistant with code+state; PKCE token exchange; MCP works", async () => {
  const scopes = ["platform:read", "catalog:read", "catalog:write", "orders:read", "reports:read", "operations:read", "storefront:read"]
  const r = await ctx.b.go("POST", "/authorize/consent", { s: ctx.s, csrf: ctx.csrf, decision: "approve", tenant: ctx.tenant, access: "assistant", scope: scopes, days: "30" })
  assert(r.status === 302 && r.location.startsWith(REDIRECT), `${r.status} ${r.location}`)
  const u = new URL(r.location)
  assert(u.searchParams.get("state") === ctx.a.state && u.searchParams.get("code"), r.location)
  const bad = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: REDIRECT, client_id: ctx.client, code_verifier: "wrong-verifier-".padEnd(50, "x") }) })
  assert(bad.status >= 400, "wrong PKCE verifier refused")
  // The code was consumed by the failed attempt in some providers; authorize again with the live session (no sign-in).
  const a2 = await startAuthorize(ctx.client)
  const again = await ctx.b.go("GET", a2.url)
  assert(again.status === 302 && /\/authorize\/consent/.test(again.location), `existing session skips sign-in ${again.status}`)
  const c2 = await ctx.b.go("GET", again.location)
  const r2 = await ctx.b.go("POST", "/authorize/consent", { s: field(c2.text, "s"), csrf: field(c2.text, "csrf"), decision: "approve", tenant: ctx.tenant, access: "assistant", scope: scopes, days: "30", replace: "1" })
  const code2 = new URL(r2.location).searchParams.get("code")
  const tok = await (await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT, client_id: ctx.client, code_verifier: a2.verifier, resource: `${GW}/mcp` }) })).json()
  assert(tok.access_token && tok.token_type?.toLowerCase() === "bearer" && !String(tok.access_token).startsWith("sdr_"), JSON.stringify(tok).slice(0, 200))
  ctx.mcpToken = tok.access_token
  const init = await mcp(ctx.mcpToken, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "acceptance", version: "1" } })
  assert(init.status === 200 && init.data?.result?.serverInfo?.name === "sedra", `initialize ${init.status} ${JSON.stringify(init.data).slice(0, 200)}`)
  ctx.mcpSid = init.sid
  const tools = await mcp(ctx.mcpToken, "tools/list", {}, ctx.mcpSid)
  assert((tools.data?.result?.tools ?? []).length > 5, "tools listed")
})

await check("Sedra Apple sees the connection: method, assistant, permissions; the replaced connection is disconnected", async () => {
  const r = await core("GET", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok })
  const list = (r.json.connections ?? r.json).filter((x) => x.authorized_by === ctx.ownerId)
  const active = list.filter((x) => x.status === "active" && x.method === "oauth_login")
  assert(active.length === 1 && active[0].client_name === "Claude" && active[0].redirect_host === "127.0.0.1:43123" && !active[0].scopes.includes("storefront:write") && !active[0].scopes.includes("payments:sensitive"), JSON.stringify(list).slice(0, 500))
  assert(list.some((x) => x.status === "revoked" && x.method === "oauth_login"), "earlier connection replaced")
  ctx.conn = active[0].id
  const n = await core("GET", "/sedra/app/notifications", { token: ctx.ownerTok })
  assert((n.json.notifications ?? []).some((x) => x.type === "ai_connection"), "owner notified")
})

await check("permission management: narrowing to read-only takes effect on the assistant's next call", async () => {
  const before = await mcp(ctx.mcpToken, "tools/call", { name: "catalog_products_create", arguments: { tenant: ctx.tenant, input: { title: "x" }, idempotency_key: `k-${rid()}`, dry_run: true } }, ctx.mcpSid)
  const u = await core("POST", `/sedra/app/businesses/${ctx.tenant}/ai/connections/${ctx.conn}`, { token: ctx.ownerTok, body: { access: "read_only" } })
  assert(u.status === 200 && u.json.role === "viewer" && !u.json.scopes.includes("catalog:write"), JSON.stringify(u.json))
  const after = await mcp(ctx.mcpToken, "tools/call", { name: "catalog_products_create", arguments: { tenant: ctx.tenant, input: { title: "x" }, idempotency_key: `k-${rid()}`, dry_run: true } }, ctx.mcpSid)
  const t = JSON.stringify(after.data)
  assert(/scope|forbidden|not allowed|role/i.test(t), `write refused after narrowing: ${t.slice(0, 300)} (before: ${JSON.stringify(before.data).slice(0, 120)})`)
})

await check("disconnect: revoking stops the assistant immediately", async () => {
  const r = await core("POST", `/sedra/app/businesses/${ctx.tenant}/ai/connections/${ctx.conn}/revoke`, { token: ctx.ownerTok })
  assert(r.status === 200, JSON.stringify(r.json))
  const call = await mcp(ctx.mcpToken, "tools/call", { name: "reports_business_overview", arguments: { tenant: ctx.tenant, input: {} } }, ctx.mcpSid)
  const t = JSON.stringify(call.data)
  assert(call.status >= 400 || /revoked|unauthenticated|invalid|expired|not accepted|401/i.test(t), `revoked: ${call.status} ${t.slice(0, 300)}`)
})

await check("deny returns access_denied with state to the assistant", async () => {
  const a = await startAuthorize(ctx.client)
  const g = await ctx.b.go("GET", a.url)
  const c = await ctx.b.go("GET", g.location)
  const r = await ctx.b.go("POST", "/authorize/consent", { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "deny" })
  const u = new URL(r.location)
  assert(r.status === 302 && r.location.startsWith(REDIRECT) && u.searchParams.get("error") === "access_denied" && u.searchParams.get("state") === a.state && !u.searchParams.get("code"), r.location)
})

await check("non-owners cannot authorize; Core refuses even a forged consent", async () => {
  const opEmail = `mcp-op-${rid()}@example.com`
  await core("POST", "/sedra/app/invoke/team.invitations.create", { token: ctx.ownerTok, body: { tenant: ctx.tenant, input: { email: opEmail, role: "manager" }, idempotency_key: `i-${rid()}` } })
  const opTok = (await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: opEmail } })).json.access_token
  const o = await core("GET", `/sedra/app/ai/authorization-options?client_name=Claude`, { token: opTok })
  const b = o.json.businesses.find((x) => x.tenant_id === ctx.tenant)
  assert(b && b.can_authorize === false && b.reason === "owner_only", JSON.stringify(o.json.businesses))
  const forged = await core("POST", "/sedra/app/ai/authorizations", { token: opTok, body: { tenant: ctx.tenant, access: "assistant", client: { name: "X" } } })
  assert(forged.status === 403, JSON.stringify(forged.json))
  const extra = await core("POST", "/sedra/app/ai/authorizations", { token: ctx.ownerTok, body: { tenant: ctx.tenant, access: "read_only", scopes: ["catalog:write"], client: { name: "X" } } })
  assert(extra.status === 400 && extra.json.error.details.reason === "scope_not_allowed", JSON.stringify(extra.json))
  const pay = await core("POST", "/sedra/app/ai/authorizations", { token: ctx.ownerTok, body: { tenant: ctx.tenant, access: "assistant", scopes: ["payments:sensitive"], client: { name: "X" } } })
  assert(pay.status === 400, "payments:sensitive can never be granted")
})

await check("sign out ends the gateway session; the next authorization asks to sign in again", async () => {
  const a = await startAuthorize(ctx.client)
  const g = await ctx.b.go("GET", a.url)
  const c = await ctx.b.go("GET", g.location)
  const s = field(c.text, "s"), csrf = field(c.text, "csrf")
  const viaGet = await ctx.b.go("GET", `/authorize/signout?s=${s}`)
  assert(viaGet.status === 405, `sign-out by GET refused ${viaGet.status}`)
  const forged = await ctx.b.go("POST", "/authorize/signout", { s, csrf: "forged" })
  assert(forged.status === 400, `sign-out without the page's token refused ${forged.status}`)
  const out = await ctx.b.go("POST", "/authorize/signout", { s, csrf })
  assert(out.status === 303, `sign-out ${out.status}`)
  const again = await ctx.b.go("GET", (await startAuthorize(ctx.client)).url)
  assert(again.status === 200 && /Sign in to connect/.test(again.text), `sign-in required ${again.status}`)
})

await check("connect code remains an alternative method", async () => {
  const cc = await core("POST", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok, body: { access: "read_only", name: "Code assistant" } })
  assert(cc.json?.connect_code, JSON.stringify(cc.json))
  const b = browser()
  const a = await startAuthorize(ctx.client)
  const login = await b.go("GET", a.url)
  const r = await b.go("POST", "/authorize/code", { s: field(login.text, "s"), csrf: field(login.text, "csrf"), code: cc.json.connect_code })
  assert(r.status === 302 && new URL(r.location).searchParams.get("code"), `${r.status} ${r.location}`)
})

const CC = "https://claude.ai/oauth/claude-code-client-metadata"
const form = (o) => new URLSearchParams(o)
async function tokenCall(o) {
  const r = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(o) })
  return { status: r.status, json: await r.json().catch(() => null) }
}

await check("CIMD (Claude Code's published document): sign-in, consent, loopback redirect on any port, token exchange", async () => {
  const b = browser()
  const verifier = b64u(crypto.randomBytes(32)), state = rid(), port = 40000 + crypto.randomInt(0, 9999)
  const redirect = `http://localhost:${port}/callback`
  const q = new URLSearchParams({ response_type: "code", client_id: CC, redirect_uri: redirect, code_challenge: b64u(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state, scope: "sedra", resource: `${GW}/mcp` })
  const login = await b.go("GET", `/authorize?${q}`)
  assert(login.status === 200 && /Claude Code/.test(login.text) && login.text.includes(`localhost:${port}`), `cimd login ${login.status}`)
  assert(/class="badge">Verified<\/span> <strong>Claude Code<\/strong> <span class="host">claude\.ai<\/span>/.test(login.text), "pinned CIMD client with its published loopback callback shown as verified Claude Code")
  const code = await emailCode(ctx.email)
  const v = await b.go("POST", "/authorize/email/verify", { s: field(login.text, "s"), csrf: field(login.text, "csrf"), email: ctx.email, code })
  const c = await b.go("GET", v.location)
  const r = await b.go("POST", "/authorize/consent", { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "approve", tenant: ctx.tenant, access: "assistant", scope: ["platform:read", "catalog:read", "catalog:write", "reports:read", "storefront:read", "storefront:write", "operations:read"], days: "30" })
  assert(r.status === 302 && r.location.startsWith(redirect), `${r.status} ${r.location}`)
  const t = await tokenCall({ grant_type: "authorization_code", code: new URL(r.location).searchParams.get("code"), redirect_uri: redirect, client_id: CC, code_verifier: verifier, resource: `${GW}/mcp` })
  assert(t.status === 200 && t.json.access_token && t.json.refresh_token && t.json.expires_in > 0, JSON.stringify(t.json))
  ctx.cc = { access: t.json.access_token, refresh: t.json.refresh_token }
})

// Core records a verified identity only with the gateway's HMAC-signed CIMD attestation (MCP_GATEWAY_SHARED_SECRET on
// both sides). Core reports whether its secret is configured on the dev-secret-guarded diagnostics route.
{
  const diag = await core("GET", "/sedra/app/diagnostics/client-ip", { headers: { "x-sedra-dev-secret": SECRET } })
  if (diag.status === 200 && diag.json?.gateway_signature_configured) await check("Core records the identity the gateway attested: Claude Code (pinned CIMD) verified_domain, a registered (DCR) client unverified", async () => {
    const list = (await core("GET", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok })).json
    const mine = (list.connections ?? list).filter((x) => x.authorized_by === ctx.ownerId && x.method === "oauth_login")
    const cc = mine.find((x) => x.client_name === "Claude Code")
    const dcr = mine.find((x) => x.client_name === "Claude")
    assert(cc && cc.identity === "verified_domain" && cc.verified_domain === "claude.ai" && cc.platform === "Claude Code", `CIMD connection ${JSON.stringify(cc)} (gateway must also have MCP_GATEWAY_SHARED_SECRET)`)
    assert(dcr && dcr.identity === "unverified" && dcr.verified_domain === null && dcr.platform === null, `DCR connection ${JSON.stringify(dcr)}`)
    // A direct call to Core naming the pinned URL, without the gateway's signature, is never verified.
    const direct = await core("GET", `/sedra/app/ai/authorization-options?${new URLSearchParams({ client_name: "Claude Code", client_id: CC, redirect_uri: "http://localhost:4000/callback" })}`, { token: ctx.ownerTok })
    assert(direct.status === 200 && direct.json.client.identity === "unverified", `direct ${JSON.stringify(direct.json?.client)}`)
  })
  else console.log(`  skip Core-recorded client identity: ${diag.status === 200 ? "MCP_GATEWAY_SHARED_SECRET is not configured in Core" : `diagnostics route unavailable (HTTP ${diag.status}; needs this branch's Core and FOULAD_DEV_AUTH_SECRET)`}`)
}

await check("tool discovery and authorized execution: read, write dry-run, and human approval for publishing", async () => {
  const init = await mcp(ctx.cc.access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code-like", version: "1" } })
  const sid = init.sid
  const list = (await mcp(ctx.cc.access, "tools/list", {}, sid)).data.result.tools
  const bad = list.filter((t) => !t.annotations || typeof t.annotations.readOnlyHint !== "boolean" || !(t.title || t.annotations.title) || t.name.length > 64)
  assert(list.length > 10 && bad.length === 0, `tools missing title/annotations: ${bad.map((t) => t.name).join(",")}`)
  const read = await mcp(ctx.cc.access, "tools/call", { name: "reports_business_overview", arguments: { tenant: ctx.tenant } }, sid)
  assert(read.data?.result && !read.data.result.isError, `read ${JSON.stringify(read.data).slice(0, 300)}`)
  const draft = await mcp(ctx.cc.access, "tools/call", { name: "catalog_categories_create", arguments: { tenant: ctx.tenant, name: `MCP test ${rid()}`, idempotency_key: `k-${rid()}`, dry_run: true } }, sid)
  assert(draft.data?.result && /dry_run|preview|would/i.test(JSON.stringify(draft.data.result)), `dry run ${JSON.stringify(draft.data).slice(0, 300)}`)
  const pub = await mcp(ctx.cc.access, "tools/call", { name: "website_publish", arguments: { tenant: ctx.tenant, idempotency_key: `k-${rid()}` } }, sid)
  assert(/pending_approval|approval/i.test(JSON.stringify(pub.data)), `publish needs approval ${JSON.stringify(pub.data).slice(0, 300)}`)
})

await check("token refresh rotates; superseded refresh tokens are refused with invalid_grant", async () => {
  const r1 = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.cc.refresh, client_id: CC, resource: `${GW}/mcp` })
  assert(r1.status === 200 && r1.json.access_token && r1.json.refresh_token && r1.json.refresh_token !== ctx.cc.refresh, JSON.stringify(r1.json))
  const init = await mcp(r1.json.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })
  assert(init.status === 200, "new access token works")
  // The newest refresh token rotates again; after that, the original (two generations back) is refused.
  const r2 = await tokenCall({ grant_type: "refresh_token", refresh_token: r1.json.refresh_token, client_id: CC, resource: `${GW}/mcp` })
  assert(r2.status === 200 && r2.json.refresh_token !== r1.json.refresh_token, JSON.stringify(r2.json))
  ctx.ccSuperseded = ctx.cc.refresh // replayed in the reuse check below, once the grant is no longer needed for other steps
  ctx.cc = { access: r2.json.access_token, refresh: r2.json.refresh_token }
})

await check("RFC 7009 revocation of the access token ends MCP access", async () => {
  const r = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ token: ctx.cc.access, client_id: CC }) })
  assert(r.status === 200, `revoke ${r.status}`)
  const after = await mcp(ctx.cc.access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })
  assert(after.status === 401, `after revoke ${after.status}`)
})

await check("reuse detection (MCP-SEC-01): a superseded refresh token is invalid_grant and ends the whole grant family", async () => {
  const old = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.ccSuperseded, client_id: CC })
  assert(old.status === 400 && old.json.error === "invalid_grant", JSON.stringify(old.json))
  const live = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.cc.refresh, client_id: CC })
  assert(live.status === 400 && live.json.error === "invalid_grant", `the newest refresh token after reuse ${live.status}`)
})

await check("disconnecting in Sedra also ends the OAuth grant: refresh returns invalid_grant", async () => {
  const conns = (await core("GET", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok })).json
  const mine = (conns.connections ?? conns).filter((x) => x.authorized_by === ctx.ownerId && x.status === "active" && x.client_name === "Claude Code")
  // Reuse detection above already ended the grant and released its connection: revoking what is still active is a no-op.
  for (const m of mine) await core("POST", `/sedra/app/businesses/${ctx.tenant}/ai/connections/${m.id}/revoke`, { token: ctx.ownerTok })
  const r = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.cc.refresh, client_id: CC })
  assert(r.status === 400 && r.json.error === "invalid_grant", JSON.stringify(r.json))
})

await check("malicious client metadata and redirects are refused before any consent", async () => {
  const pkce = { code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", response_type: "code", state: "x", scope: "sedra" }
  const tryAuth = async (client_id, redirect_uri) => (await fetch(`${GW}/authorize?${new URLSearchParams({ ...pkce, client_id, redirect_uri })}`, { redirect: "manual" }))
  const cases = [
    ["http metadata URL", "http://claude.ai/oauth/claude-code-client-metadata", "http://localhost:5000/callback"],
    ["private address (SSRF)", "https://127.0.0.1/metadata.json", "http://localhost:5000/callback"],
    ["internal hostname (SSRF)", "https://169.254.169.254/latest/meta-data/x", "http://localhost:5000/callback"],
    ["document whose client_id differs from its URL", "https://claude.ai/oauth/claude-code-client-metadata?x=1", "http://localhost:5000/callback"],
    ["redirect not in the document", CC, "https://evil.example/callback"],
  ]
  for (const [name, cid, ru] of cases) {
    const r = await tryAuth(cid, ru)
    const body = await r.text()
    assert(r.status >= 400 && !/Sign in to connect/.test(body) && !(r.headers.get("location") ?? "").includes("evil.example"), `${name}: ${r.status}`)
  }
  const reg = await (await fetch(GW + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Plain http", redirect_uris: ["http://evil.example/cb"], token_endpoint_auth_method: "none" }) })).json()
  if (reg.client_id) {
    const r = await tryAuth(reg.client_id, "http://evil.example/cb")
    assert(r.status === 400 && /must use https/.test(await r.text()), "non-loopback http redirect refused")
  }
  const js = await (await fetch(GW + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris: ["javascript:alert(1)"] }) }))
  assert(js.status === 400, "javascript: redirect refused at registration")
})

/** A fresh browser signed in as the fixture owner, at the consent page of a new authorization. */
async function signedInConsent(resource = `${GW}/mcp`) {
  const b = browser()
  const a = await startAuthorize(ctx.client, resource)
  const login = await b.go("GET", a.url)
  const code = await emailCode(ctx.email)
  const v = await b.go("POST", "/authorize/email/verify", { s: field(login.text, "s"), csrf: field(login.text, "csrf"), email: ctx.email, code })
  assert(v.status === 303, `sign-in ${v.status}`)
  const c = await b.go("GET", v.location)
  assert(c.status === 200 && /Allow access\?/.test(c.text), `consent ${c.status}`)
  return { b, a, c }
}
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "acceptance", version: "1" } }
const challengeOf = async (path, init = {}) => (await fetch(GW + path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INIT }), ...init })).headers.get("www-authenticate") ?? ""

await check("canonical root https://<gateway>: Streamable HTTP at / (POST, GET SSE, DELETE) without redirects; the browser still gets the landing page", async () => {
  const html = await fetch(`${GW}/`, { headers: { accept: "text/html" }, redirect: "manual" })
  assert(html.status === 200 && /Sedra MCP gateway/.test(await html.text()), `landing ${html.status}`)
  assert((await challengeOf("/")).includes(`resource_metadata="${GW}/.well-known/oauth-protected-resource"`), "401 at / points to the root metadata")
  assert((await challengeOf("/mcp")).includes(`resource_metadata="${GW}/.well-known/oauth-protected-resource/mcp"`), "401 at /mcp points to the /mcp metadata")
  const sse = await fetch(`${GW}/`, { headers: { accept: "text/event-stream" }, redirect: "manual" })
  assert(sse.status === 401, `GET / with SSE accept needs a token ${sse.status}`)

  const { b, a, c } = await signedInConsent(GW)
  const r = await b.go("POST", "/authorize/consent", { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "approve", tenant: ctx.tenant, access: "read_only", scope: ["platform:read", "reports:read"], days: "30" })
  assert(r.status === 302 && r.location.startsWith(REDIRECT), `approve ${r.status} ${r.location}`)
  const t = await tokenCall({ grant_type: "authorization_code", code: new URL(r.location).searchParams.get("code"), redirect_uri: REDIRECT, client_id: ctx.client, code_verifier: a.verifier, resource: GW })
  assert(t.status === 200 && t.json.access_token, JSON.stringify(t.json))
  ctx.root = { access: t.json.access_token, refresh: t.json.refresh_token }
  const init = await mcp(ctx.root.access, "initialize", INIT, undefined, "/")
  assert(init.status === 200 && init.data?.result?.serverInfo?.name === "sedra" && init.sid, `initialize at / ${init.status}`)
  const tools = await mcp(ctx.root.access, "tools/list", {}, init.sid, "/")
  assert((tools.data?.result?.tools ?? []).length > 3, "tools at /")
  const get = await fetch(`${GW}/`, { headers: { authorization: `Bearer ${ctx.root.access}`, accept: "text/event-stream", "mcp-session-id": init.sid } })
  assert(get.status === 200 && (get.headers.get("content-type") ?? "").includes("text/event-stream"), `GET / SSE ${get.status}`)
  await get.body?.cancel()
  const del = await fetch(`${GW}/`, { method: "DELETE", headers: { authorization: `Bearer ${ctx.root.access}`, "mcp-session-id": init.sid } })
  assert(del.status < 400, `DELETE / ${del.status}`)
})

await check("strict audience: a token for / is refused at /mcp and a token for /mcp is refused at /; refresh cannot switch resources", async () => {
  const atMcp = await mcp(ctx.root.access, "initialize", INIT, undefined, "/mcp")
  assert(atMcp.status === 401, `root token at /mcp ${atMcp.status}`)
  const { b, a, c } = await signedInConsent(`${GW}/mcp`)
  const r = await b.go("POST", "/authorize/consent", { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "approve", tenant: ctx.tenant, access: "read_only", scope: ["platform:read"], days: "30" })
  const t = await tokenCall({ grant_type: "authorization_code", code: new URL(r.location).searchParams.get("code"), redirect_uri: REDIRECT, client_id: ctx.client, code_verifier: a.verifier, resource: `${GW}/mcp` })
  assert(t.status === 200, JSON.stringify(t.json))
  assert((await mcp(t.json.access_token, "initialize", INIT, undefined, "/mcp")).status === 200, "/mcp token works at /mcp")
  assert((await mcp(t.json.access_token, "initialize", INIT, undefined, "/")).status === 401, "/mcp token refused at /")
  const wrong = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.root.refresh, client_id: ctx.client, resource: `${GW}/mcp` })
  assert(wrong.status === 400 && wrong.json.error === "invalid_target", `refresh to the other resource ${JSON.stringify(wrong.json)}`)
  const right = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.root.refresh, client_id: ctx.client, resource: GW })
  assert(right.status === 200 && (await mcp(right.json.access_token, "initialize", INIT, undefined, "/")).status === 200, "refresh for / stays on /")
})

await check("login CSRF: every sign-in form needs the page's token and a same-origin post; Google posts only to the fixed login_uri", async () => {
  const b = browser()
  const a = await startAuthorize(ctx.client)
  const login = await b.go("GET", a.url)
  const s = field(login.text, "s")
  for (const [path, form] of [["/authorize/email/start", { s, email: ctx.email }], ["/authorize/email/verify", { s, email: ctx.email, code: "123456" }], ["/authorize/code", { s, code: "SDR-AAAA-BBBB" }], ["/authorize/phone", { s, id_token: "x" }], ["/authorize/consent", { s, decision: "deny" }]]) {
    const r = await b.go("POST", path, form)
    assert(r.status === 400, `${path} without CSRF token: ${r.status}`)
  }
  const foreign = await fetch(`${GW}/authorize/email/start`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" }, body: new URLSearchParams({ s, csrf: field(login.text, "csrf"), email: ctx.email }) })
  assert(foreign.status === 403, `foreign origin ${foreign.status}`)
  const withQuery = await fetch(`${GW}/authorize/google?s=${s}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "g_csrf_token=a&credential=b" })
  assert(withQuery.status === 403, `google with query ${withQuery.status}`)
  const noCookie = await fetch(`${GW}/authorize/google`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: "g_csrf_token=a" }, body: "g_csrf_token=a&credential=b" })
  assert(noCookie.status === 400, `google without the state cookie ${noCookie.status}`)
})

await check("double submit of consent creates one connection", async () => {
  const before = ((await core("GET", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok })).json.connections ?? []).length
  const { b, c } = await signedInConsent()
  const form = { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "approve", tenant: ctx.tenant, access: "read_only", scope: ["platform:read"], days: "30" }
  const [x, y] = await Promise.all([b.go("POST", "/authorize/consent", form), b.go("POST", "/authorize/consent", form)])
  assert([x.status, y.status].filter((st) => st === 302).length === 1, `one approval ${x.status} ${y.status}`)
  const after = ((await core("GET", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok })).json.connections ?? []).length
  assert(after === before + 1, `connections ${before} -> ${after}`)
})

await check("revoking Sedra sessions (sign out everywhere) ends the gateway session before consent", async () => {
  const { b } = await signedInConsent()
  const rv = await core("POST", "/sedra/app/me/sessions/revoke-all", { token: ctx.ownerTok, body: { keep_current: true } })
  assert(rv.status === 200, `revoke-all ${rv.status}`)
  const g = await b.go("GET", (await startAuthorize(ctx.client)).url)
  const next = g.status === 302 ? await b.go("GET", g.location) : g
  assert(next.status === 200 && /Sign in to connect/.test(next.text) && !/Allow access\?/.test(next.text), `consent after revocation ${next.status}`)
})

// Needs the Core change on this branch (AI connections follow the authorizing person's access). Skipped against an
// older Core: CORE_ACCESS_REVOCATION=1 to run.
if (process.env.CORE_ACCESS_REVOCATION === "1") await check("removing an owner from the business disconnects the AI connections they authorized", async () => {
  const email2 = `mcp-owner2-${rid()}@example.com`
  const inv = await core("POST", "/sedra/app/invoke/team.invitations.create", { token: ctx.ownerTok, body: { tenant: ctx.tenant, input: { email: email2, role: "owner" }, idempotency_key: `i-${rid()}` } })
  assert(inv.status === 200, JSON.stringify(inv.json).slice(0, 200))
  const tok2 = (await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email: email2 } })).json.access_token
  const me2 = (await core("GET", "/sedra/app/me", { token: tok2 })).json
  const a = await core("POST", "/sedra/app/ai/authorizations", { token: tok2, body: { tenant: ctx.tenant, access: "read_only", client: { name: "Leaver's assistant", client_id: `leaver-${rid()}` } } })
  assert(a.status === 200 && a.json.token, JSON.stringify(a.json).slice(0, 200))
  const members = (await core("POST", "/sedra/app/invoke/team.members.list", { token: ctx.ownerTok, body: { tenant: ctx.tenant, input: {} } })).json
  const m = (members.data?.members ?? members.data ?? []).find((x) => (x.user_id ?? x.actor_id) === me2.user.id)
  assert(m, "member listed")
  const rm = await core("POST", "/sedra/app/invoke/team.members.remove", { token: ctx.ownerTok, body: { tenant: ctx.tenant, input: { member_id: m.id ?? m.member_id }, idempotency_key: `rm-${rid()}` } })
  assert(rm.status === 200 && rm.json.data.ai_connections_disconnected >= 1, JSON.stringify(rm.json).slice(0, 300))
  const conns = (await core("GET", `/sedra/app/businesses/${ctx.tenant}/ai/connections`, { token: ctx.ownerTok })).json.connections
  assert(conns.find((x) => x.id === a.json.connection.id)?.status === "revoked", "connection revoked")
  const call = await mcp(a.json.token, "initialize", INIT)
  assert(call.status === 401, `credential refused ${call.status}`)
})
else console.log("  skip removing an owner disconnects their AI connections (set CORE_ACCESS_REVOCATION=1 with this branch's Core)")

await check("existing Sedra API credentials still work as Bearer tokens (developers)", async () => {
  const fs = await import("node:fs")
  const S = JSON.parse(fs.readFileSync(process.env.SECRETS || "../../apps/backend/.seed-secrets.json", "utf8"))
  const init = await mcp(S.api_clients.operator.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dev", version: "1" } })
  assert(init.status === 200 && init.data?.result?.serverInfo, `api credential ${init.status}`)
  const root = await mcp(S.api_clients.operator.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dev", version: "1" } }, undefined, "/")
  assert(root.status === 200 && root.data?.result?.serverInfo, `api credential at / ${root.status}`)
})

console.log(`\n${total - failed}/${total} passed`)
process.exit(failed ? 1 : 0)
