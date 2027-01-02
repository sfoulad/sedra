#!/usr/bin/env node
/**
 * MCP merchant-experience acceptance checklist (M1–M8) in PRODUCTION, on the QA business qa-shop only.
 *
 * It plays Claude (claude.ai web/iPhone: pinned Client ID Metadata Document, PKCE S256, the published callback) and
 * the merchant's browser against https://mcp.sedra.one, stopping at the redirect to claude.ai (never following it).
 * Every connection it creates is revoked at the end.
 *
 * Result kinds — kept apart on purpose:
 *   AUTOMATED PASS/FAIL  regression proven by this script (simulated client, test identity, test business)
 *   NOT CONFIGURED       the feature exists but production configuration is missing (owner action)
 *   NOT AVAILABLE        the contract does not exist yet
 *   MANUAL               real end-to-end merchant acceptance in the real Claude app (owner); never inferred here
 *
 *   DEV_AUTH_SECRET=... node mcp-merchant-acceptance-production.mjs
 */
import crypto from "node:crypto"

const GW = (process.env.GATEWAY || "https://mcp.sedra.one").replace(/\/$/, "")
const API = (process.env.BASE_URL || "https://api.sedra.one").replace(/\/$/, "")
const SECRET = process.env.DEV_AUTH_SECRET
const OWNER = process.env.QA_OWNER_EMAIL || "superadmin@foulad-os.test" // confined test identity, owner of qa-shop
const CLAUDE = { id: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirect: "https://claude.ai/api/mcp/auth_callback", name: "Claude" }
const CLAUDE_CODE = { id: "https://claude.ai/oauth/claude-code-client-metadata", redirect: "http://127.0.0.1:43123/callback", name: "Claude Code" }
const b64u = (b) => Buffer.from(b).toString("base64url")
const rid = () => crypto.randomBytes(4).toString("hex")
const results = []
const assert = (c, m) => { if (!c) throw new Error(m) }
const kind = (k) => (m) => Object.assign(new Error(m), { kind: k })
const notConfigured = kind("NOT CONFIGURED"), notAvailable = kind("NOT AVAILABLE")
async function item(id, name, fn) {
  try { const note = await fn(); results.push([id, "PASS", name, note ?? ""]); console.log(`  PASS            ${id} ${name}${note ? ` — ${note}` : ""}`) }
  catch (e) { const k = e.kind ?? "FAIL"; results.push([id, k, name, e.message]); console.log(`  ${k.padEnd(15)} ${id} ${name}: ${e.message}`) }
}

async function core(method, path, body) {
  for (let i = 0; ; i++) {
    const r = await fetch(API + path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${ctx.tok}` }, body: body ? JSON.stringify(body) : undefined })
    const j = await r.json().catch(() => null)
    if (r.status === 429 && i < 6) { await new Promise((res) => setTimeout(res, Math.min(65_000, (j?.error?.details?.retry_after_ms ?? 10_000) + 500))); continue }
    return { status: r.status, json: j }
  }
}
/** The merchant's browser: cookie jar, no redirects followed (so nothing is ever sent to claude.ai). */
function browser() {
  const jar = new Map()
  return async function go(method, path, form) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Sedra-QA" }
    if (form) { headers["content-type"] = "application/x-www-form-urlencoded"; headers.origin = GW; headers["sec-fetch-site"] = "same-origin" }
    const r = await fetch(path.startsWith("http") ? path : GW + path, { method, headers, body: form ? new URLSearchParams(form) : undefined, redirect: "manual" })
    for (const c of r.headers.getSetCookie?.() ?? []) { const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)) }
    return { status: r.status, location: r.headers.get("location"), text: await r.text() }
  }
}
const field = (h, n) => (h.match(new RegExp(`name="${n}" value="([^"]+)"`)) || [])[1]
const tokenCall = async (o) => { const r = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) }); return { status: r.status, json: await r.json().catch(() => null) } }
async function mcp(token, method, params = {}, sid) {
  const r = await fetch(GW + "/", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method, params }) })
  const text = await r.text()
  let data = null
  try { data = text.includes("data:") ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5)) : (text ? JSON.parse(text) : null) } catch {}
  return { status: r.status, sid: r.headers.get("mcp-session-id"), data }
}
const init = (t) => mcp(t, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sedra-qa", version: "1" } })

/** Claude's authorization start (PKCE S256, canonical root resource). Returns the Sedra sign-in page. */
async function authorize(client, go) {
  const verifier = b64u(crypto.randomBytes(32)), state = b64u(crypto.randomBytes(12))
  const q = new URLSearchParams({ response_type: "code", client_id: client.id, redirect_uri: client.redirect, code_challenge: b64u(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state, scope: "sedra", resource: GW })
  const page = await go("GET", `/authorize?${q}`)
  return { page, verifier, state }
}
async function newConnectCode(access = "read_only") {
  const r = await core("POST", `/sedra/app/businesses/qa-shop/ai/connections`, { name: `QA MCP checklist ${rid()}`, access, expires_in_days: 1 })
  assert(r.status === 200 && r.json.connect_code, JSON.stringify(r.json).slice(0, 200))
  ctx.created.push(r.json.connection.id)
  return r.json
}
/** Full Claude path with a connect code; stops at the Location header for claude.ai. */
async function connectWithCode(code) {
  const go = browser()
  const a = await authorize(CLAUDE, go)
  const red = await go("POST", "/authorize/code", { s: field(a.page.text, "s"), csrf: field(a.page.text, "csrf"), code })
  let loc = red.location
  if (loc && !/^https?:/.test(loc)) {
    const next = await go("GET", loc)
    const ap = next.text.includes('name="decision"') ? await go("POST", "/authorize/consent", { s: field(next.text, "s"), csrf: field(next.text, "csrf"), decision: "approve" }) : next
    loc = ap.location
  }
  const u = new URL(loc ?? "about:blank")
  assert(u.origin + u.pathname === CLAUDE.redirect && u.searchParams.get("state") === a.state && u.searchParams.get("code"), `redirect ${String(loc).slice(0, 80)}`)
  const t = await tokenCall({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: CLAUDE.redirect, client_id: CLAUDE.id, code_verifier: a.verifier, resource: GW })
  assert(t.status === 200 && t.json.access_token && t.json.refresh_token, JSON.stringify(t.json))
  return { page: a.page, access: t.json.access_token, refresh: t.json.refresh_token }
}

const ctx = { created: [] }
console.log(`MCP merchant-experience acceptance (M1–M8) against ${GW} and ${API} — QA business qa-shop only`)
ctx.tok = (await (await fetch(API + "/sedra/app/auth/dev", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: SECRET, email: OWNER }) })).json()).access_token
if (!ctx.tok) { console.error("cannot sign in the QA owner"); process.exit(1) }

await item("M1", "Connecting directly from Claude (claude.ai web and iPhone)", async () => {
  const md = await (await fetch(`${GW}/.well-known/oauth-authorization-server`)).json()
  assert(md.authorization_endpoint && md.token_endpoint && (md.code_challenge_methods_supported ?? []).includes("S256") && md.client_id_metadata_document_supported !== false, "authorization server metadata")
  const pr = await (await fetch(`${GW}/.well-known/oauth-protected-resource`)).json()
  assert(pr.resource === GW && pr.authorization_servers?.length, "protected resource metadata for the canonical address")
  const challenge = await fetch(GW + "/", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" })
  assert(challenge.status === 401 && /resource_metadata/.test(challenge.headers.get("www-authenticate") ?? ""), `unauthenticated call ${challenge.status}`)
  const go = browser()
  const bad = await go("GET", `/authorize?${new URLSearchParams({ response_type: "code", client_id: CLAUDE.id, redirect_uri: "https://evil.example.com/cb", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "x", scope: "sedra", resource: GW })}`)
  assert(bad.status >= 400 && !/^https:\/\/evil/.test(bad.location ?? ""), `foreign callback refused ${bad.status}`)
  const a = await authorize(CLAUDE, go)
  assert(a.page.status === 200 && field(a.page.text, "csrf"), `authorize page ${a.page.status}`)
  return "discovery (RFC 8414/9728), 401 with resource metadata, PKCE S256, only Claude's published callback accepted"
})
await item("M2", "Connection-code authentication", async () => {
  const cc = await newConnectCode("read_only")
  ctx.conn = await connectWithCode(cc.connect_code)
  ctx.connId = cc.connection.id
  const i = await init(ctx.conn.access)
  assert(i.status === 200, `MCP initialize ${i.status}`)
  ctx.sid = i.sid
  const again = browser(), a = await authorize(CLAUDE, again)
  const reuse = await again("POST", "/authorize/code", { s: field(a.page.text, "s"), csrf: field(a.page.text, "csrf"), code: cc.connect_code })
  assert(!(reuse.location ?? "").startsWith(CLAUDE.redirect + "?code") && !/[?&]code=/.test(reuse.location ?? ""), `code reused ${reuse.status} ${reuse.location}`)
  const listed = (await core("GET", `/sedra/app/businesses/qa-shop/ai/connections`)).json.connections.find((x) => x.id === cc.connection.id)
  assert(listed?.status === "active" && listed.client_name === "Claude", JSON.stringify(listed))
  return "one-time code → Claude's callback with the same state → PKCE token → MCP works; the code cannot be reused; the merchant sees the connection"
})
await item("M3", "Direct Apple, Google and email sign-in", async () => {
  const go = browser(), a = await authorize(CLAUDE, go)
  const signIn = a.page.text.replace(/Have a connect code[\s\S]*/, "")
  const offered = { google: /authorize\/google|accounts\.google\.com\/gsi/i.test(signIn), apple: /authorize\/apple|appleid\.cdn-apple\.com/i.test(signIn), email: /action="\/authorize\/email/i.test(signIn) }
  const on = Object.entries(offered).filter(([, v]) => v).map(([k]) => k)
  if (on.length < 3) throw notConfigured(`offered: ${on.join(", ") || "none"}; missing: ${Object.entries(offered).filter(([, v]) => !v).map(([k]) => k).join(", ")} (Worker GOOGLE_WEB_CLIENT_ID / APPLE_SERVICES_ID / email provider not set; only the connect code works)`)
  return `offered: ${on.join(", ")} (the sign-in itself is MANUAL: it needs a real account)`
})
await item("M4", "Business selection and permission consent", async () => {
  // Consent appears only after a direct sign-in; a connect code already fixes the business and access level.
  const cat = await init(ctx.conn.access)
  const tools = (await mcp(ctx.conn.access, "tools/list", {}, cat.sid)).data?.result?.tools ?? []
  const r = (await core("GET", `/sedra/app/businesses/qa-shop/ai/connections`)).json.connections.find((x) => x.id === ctx.connId)
  assert(tools.length > 10 && r?.access === "read_only" && r.role === "viewer", `connect-code grant: ${tools.length} tools, ${JSON.stringify(r)}`)
  const offered = ["google", "apple", "email"].filter((k) => results.find((x) => x[0] === "M3")?.[1] === "PASS")
  if (!offered.length) throw notConfigured(`consent screen needs direct sign-in (M3). Connect-code path verified instead: exactly the code's business (qa-shop) and access (read_only, viewer)`)
  return "connect-code grant fixed to one business and its access level; consent screen is MANUAL after direct sign-in"
})
await item("M5", "Verified and unverified assistant identification", async () => {
  const c1 = await authorize(CLAUDE, browser())
  assert(/class="badge">Verified<\/span> <strong>Claude<\/strong>/.test(c1.page.text), "Claude (claude.ai) shown as Verified")
  const c2 = await authorize(CLAUDE_CODE, browser())
  assert(/class="badge">Verified<\/span> <strong>Claude Code<\/strong>/.test(c2.page.text), "Claude Code (loopback) shown as Verified")
  const spoof = await fetch(`${GW}/authorize?${new URLSearchParams({ response_type: "code", client_id: CLAUDE.id, redirect_uri: "http://127.0.0.1:43123/callback", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "x", scope: "sedra", resource: GW })}`, { redirect: "manual" })
  const spoofText = await spoof.text()
  assert(spoof.status >= 400 || !/badge">Verified/.test(spoofText), "Claude's id with a different callback is never Verified")
  const reg = await (await fetch(GW + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["http://127.0.0.1:43999/callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json()
  const u = await authorize({ id: reg.client_id, redirect: "http://127.0.0.1:43999/callback" }, browser())
  assert(reg.client_id && /class="id unverified"/.test(u.page.text) && !/badge">Verified/.test(u.page.text), "a self-registered client calling itself Claude is Unverified")
  return "Claude and Claude Code Verified (pinned metadata + published callback); same id with another callback not Verified; a self-registered \"Claude\" shown Unverified"
})
await item("M6", "Token refresh, permission changes and revocation", async () => {
  const r1 = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.conn.refresh, client_id: CLAUDE.id, resource: GW })
  assert(r1.status === 200 && r1.json.access_token && r1.json.refresh_token !== ctx.conn.refresh, `refresh ${JSON.stringify(r1.json)}`)
  assert((await init(r1.json.access_token)).status === 200, "refreshed token works")
  // The previous refresh token stays valid until the new one is used (lost-response safety); after the next
  // rotation, the original (two generations back) is refused.
  const r2 = await tokenCall({ grant_type: "refresh_token", refresh_token: r1.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(r2.status === 200 && r2.json.refresh_token !== r1.json.refresh_token, `second refresh ${JSON.stringify(r2.json)}`)
  // Replaying a superseded token ends the whole grant family (MCP-SEC-01): checked on its own grant in M6b.
  r1.json = r2.json
  const tok = r1.json.access_token
  const s = (await init(tok)).sid
  const write = () => mcp(tok, "tools/call", { name: "catalog_categories_create", arguments: { tenant: "qa-shop", name: `MCP QA ${rid()}`, idempotency_key: `k-${rid()}`, dry_run: true } }, s)
  const ro = JSON.stringify((await write()).data)
  assert(/scope|forbidden|not allowed|role|permission/i.test(ro), `read-only write refused: ${ro.slice(0, 200)}`)
  const up = await core("POST", `/sedra/app/businesses/qa-shop/ai/connections/${ctx.connId}`, { access: "assistant" })
  assert(up.status === 200, JSON.stringify(up.json).slice(0, 200))
  const wide = JSON.stringify((await write()).data)
  assert(!/forbidden|not allowed/i.test(wide) && /dry_run|preview|would/i.test(wide), `assistant dry run allowed: ${wide.slice(0, 200)}`)
  assert((await core("POST", `/sedra/app/businesses/qa-shop/ai/connections/${ctx.connId}`, { access: "read_only" })).status === 200, "narrow")
  assert(/scope|forbidden|not allowed|role|permission/i.test(JSON.stringify((await write()).data)), "narrowing takes effect on the next call")
  assert((await core("POST", `/sedra/app/businesses/qa-shop/ai/connections/${ctx.connId}/revoke`, {})).status === 200, "revoke")
  const after = await mcp(tok, "tools/call", { name: "reports_business_overview", arguments: { tenant: "qa-shop" } }, s)
  const afterText = JSON.stringify(after.data)
  const ended = after.status === 401 || /revoked|unauthenticated|invalid|expired|not accepted|401/i.test(afterText)
  const refreshAfter = await tokenCall({ grant_type: "refresh_token", refresh_token: r1.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  ctx.afterRevokeInit = (await init(tok)).status
  const listAfter = await mcp(tok, "tools/list", {}, s)
  ctx.afterRevokeList = listAfter.data?.result?.tools?.length ?? 0
  assert(ended && refreshAfter.status === 400 && refreshAfter.json?.error === "invalid_grant", `after revoke: tool call ${after.status} ${afterText.slice(0, 160)}, refresh ${refreshAfter.status}`)
  // Immediately (no waiting): MCP initialize and tools/list re-check the credential with Sedra.
  assert(ctx.afterRevokeInit === 401 && listAfter.status === 401 && !ctx.afterRevokeList, `after revoke: initialize ${ctx.afterRevokeInit}, tools/list ${listAfter.status} (${ctx.afterRevokeList} tools)`)
  return `refresh rotates; read_only → assistant → read_only applies on the next call (dry runs only); revoke in the Sedra app: at once the next tool call is refused, refresh is invalid_grant, initialize is 401 and tools/list is 401`
})
await item("M6b", "Refresh token reuse detection (MCP-SEC-01)", async () => {
  const cc = await newConnectCode("read_only")
  const c2 = await connectWithCode(cc.connect_code)
  const r1 = await tokenCall({ grant_type: "refresh_token", refresh_token: c2.refresh, client_id: CLAUDE.id, resource: GW })
  const r2 = await tokenCall({ grant_type: "refresh_token", refresh_token: r1.json?.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(r1.status === 200 && r2.status === 200, `rotation ${r1.status} ${r2.status}`)
  const old = await tokenCall({ grant_type: "refresh_token", refresh_token: c2.refresh, client_id: CLAUDE.id, resource: GW })
  assert(old.status === 400 && old.json?.error === "invalid_grant", `superseded refresh token ${JSON.stringify(old.json)}`)
  const live = await tokenCall({ grant_type: "refresh_token", refresh_token: r2.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(live.status === 400 && live.json?.error === "invalid_grant", `newest refresh token after reuse ${live.status}`)
  assert((await init(r2.json.access_token)).status === 401, "the family's access token is dead after reuse")
  return "a superseded refresh token is invalid_grant and ends the whole grant family"
})
await item("M7", "RFC 7009 token revocation by the assistant", async () => {
  const cc = await newConnectCode("read_only")
  const c2 = await connectWithCode(cc.connect_code)
  // No waiting anywhere: a refresh right after the code exchange, then revocations that apply to the very next request.
  const fresh = await tokenCall({ grant_type: "refresh_token", refresh_token: c2.refresh, client_id: CLAUDE.id, resource: GW })
  assert(fresh.status === 200 && fresh.json.access_token, `refresh right after the exchange ${JSON.stringify(fresh.json)}`)
  assert((await init(fresh.json.access_token)).status === 200, "the refreshed token works at once")
  const r = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: fresh.json.access_token, client_id: CLAUDE.id }) })
  const afterAccess = (await init(fresh.json.access_token)).status
  assert(r.status === 200 && afterAccess === 401, `access token revocation ${r.status}, initialize after ${afterAccess}`)
  const rr = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: fresh.json.refresh_token, token_type_hint: "refresh_token", client_id: CLAUDE.id }) })
  const again = await tokenCall({ grant_type: "refresh_token", refresh_token: fresh.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(rr.status === 200 && again.status === 400 && again.json?.error === "invalid_grant", `refresh token revocation ${rr.status}, refresh after ${again.status} ${JSON.stringify(again.json)}`)
  return "refresh works right after the code exchange; the assistant's own revocation ends its access token and, for the refresh token, the whole grant on the very next request"
})
await item("M8", "Scheduled Claude assignments through MCP", async () => {
  const caps = await fetch(API + "/sedra/app/ai/assignments", { headers: { authorization: `Bearer ${ctx.tok}` } })
  if (caps.status === 404) throw notAvailable("no assignments contract in Sedra Core yet; will be added when the contract exists")
  throw notAvailable(`assignments endpoint answered ${caps.status}; acceptance to be written against the published contract`)
})

// Clean-up: every connection this run created is revoked (idempotent).
for (const id of ctx.created) await core("POST", `/sedra/app/businesses/qa-shop/ai/connections/${id}/revoke`, {}).catch(() => null)

const manual = [
  "MANUAL-1 In the Claude iPhone app: Settings → Connectors → add https://mcp.sedra.one; the Sedra page opens and shows Claude as Verified.",
  "MANUAL-2 Enter a connect code created in Sedra (AI & Integrations); Claude shows Sedra connected and lists the business's tools.",
  "MANUAL-3 Ask Claude for a read (e.g. today's orders) and for a change; read answers, the change is refused or asks for approval per the access level.",
  "MANUAL-4 In Sedra, change the access level, then revoke; Claude's next request reflects each change.",
  "MANUAL-5 (after Google/Apple/email are configured) Sign in directly, choose the business and permissions on the consent screen.",
]
console.log("\nSummary — AUTOMATED regression (simulated Claude client, QA identity, QA business; not real merchant acceptance):")
for (const [id, k, n] of results) console.log(`  ${id}  ${k.padEnd(15)} ${n}`)
console.log("\nReal end-to-end merchant acceptance (MANUAL, owner, real Claude app; not covered by this script):")
for (const m of manual) console.log(`  ${m}`)
const fails = results.filter((r) => r[1] === "FAIL").length
console.log(`\n${results.filter((r) => r[1] === "PASS").length} PASS, ${results.filter((r) => r[1] === "NOT CONFIGURED").length} NOT CONFIGURED, ${results.filter((r) => r[1] === "NOT AVAILABLE").length} NOT AVAILABLE, ${fails} FAIL; ${manual.length} MANUAL pending`)
process.exit(fails ? 1 : 0)
