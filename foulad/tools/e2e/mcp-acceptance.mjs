#!/usr/bin/env node
/**
 * Sedra MCP regression suite: one black-box run against a gateway and its Core, for every release.
 *
 * Runs in three ways:
 *   1. CI (local stack): a production-mode Core and `wrangler dev` gateway on localhost.
 *        GATEWAY=http://127.0.0.1:8790 BASE_URL=http://localhost:9000 SECRETS=/tmp/seed-secrets.json \
 *        DEV_AUTH_SECRET=$SEDRA_QA_AUTH_SECRET node mcp-acceptance.mjs
 *   2. Production regression (suite 11 of the private run-regression.sh), on test businesses only:
 *        GATEWAY=https://mcp.sedra.one BASE_URL=https://api.sedra.one DEV_AUTH_SECRET=<QA secret> \
 *        ALLOW_DEMO_MUTATIONS=1 node mcp-acceptance.mjs
 *   3. Read-only discovery (no credentials, no writes, safe anywhere):
 *        GATEWAY=https://mcp.sedra.one node mcp-acceptance.mjs --discovery-only
 *
 * Covers: OAuth discovery metadata (RFC 8414 / RFC 9728) and 401 challenges; dynamic client registration (DCR) and
 * a Client ID Metadata Document client (CIMD); the OAuth flow with PKCE S256 through the QA email code (consent
 * screen) and through a connect code; the tools/list compatibility baseline (mcp-tools-baseline.json); one read per
 * domain; idempotent writes that clean up after themselves; scope and role enforcement; tenant isolation;
 * revocation; human-only and approval-required tools; untrusted-content markers; gentle rate-limit behaviour.
 *
 * Safety:
 * - It only ever acts on TENANT (default qa-shop), which must be a test business (handle qa-* and reported as a
 *   test business by Core). Other businesses are only used as targets that must be REFUSED.
 * - Non-local targets need ALLOW_DEMO_MUTATIONS=1 (connections, approvals and a draft product are created on the
 *   test business and removed again), and run at a gentle pace (PACE_MS, default 700 ms between MCP calls).
 * - Cleanup always runs: every connection it created is revoked, every approval it created is decided, the draft
 *   product is deleted through an approved deletion. Secrets and tokens are never printed.
 * - The burst rate-limit probe runs only on a local gateway.
 *
 * Re-record the tool baseline (a deliberate, reviewed change) with --write-baseline.
 * Exit code: 0 all passed, 1 a check failed, 2 refused to run (unsafe configuration).
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FORMER_SUITE_BUSINESSES, QA_ISOLATION_PROBE, QA_PARTNER, installWriteGuard, isRealBusiness } from "./qa-allowlist.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASELINE = path.join(HERE, "mcp-tools-baseline.json")
const GW = (process.env.GATEWAY || "http://127.0.0.1:8790").replace(/\/$/, "")
const BASE = (process.env.BASE_URL || "http://localhost:9000").replace(/\/$/, "")
const DISCOVERY_ONLY = process.argv.includes("--discovery-only")
const WRITE_BASELINE = process.argv.includes("--write-baseline")
const LOCAL = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u)
const IS_LOCAL = LOCAL(GW) && LOCAL(BASE)
const TENANT = process.env.TENANT || "qa-shop"
// Businesses the connection must never reach: another permanent QA business and a real business (reads only, all refused).
// Against a non-local target the real business is replaced by the reserved handle qa-isolation-probe (Core refuses to
// ever create it): a QA session never names a real business there (qa-allowlist.mjs).
const OTHER_TEST = process.env.ISOLATION_TEST_TENANT || QA_PARTNER
const REAL = process.env.ISOLATION_REAL_TENANT || (IS_LOCAL ? "midad-store" : QA_ISOLATION_PROBE)
for (const h of [OTHER_TEST, REAL]) if (FORMER_SUITE_BUSINESSES.includes(h) || (!IS_LOCAL && isRealBusiness(h))) { console.error(`Refusing: ${h} is a real business`); process.exit(2) }
installWriteGuard({ base: BASE, also: [GW] }) // Core calls and gateway JSON-RPC name permanent QA businesses only (non-local)
const PACE = Number(process.env.PACE_MS ?? (IS_LOCAL ? 0 : 700))
const SECRET = process.env.DEV_AUTH_SECRET
const SECRETS_FILE = process.env.SECRETS
const CLAUDE = { id: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirect: "https://claude.ai/api/mcp/auth_callback", name: "Claude" }
const DCR_REDIRECT = "http://127.0.0.1:43123/callback"
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sedra-mcp-regression", version: "1" } }
// Gateway tools exist for every credential; they are not capabilities.
const GATEWAY_TOOLS = new Set(["select_business", "current_business"])
// Capabilities reserved for people (humanOnly in Core): never listed for an assistant and refused if called.
const HUMAN_ONLY = ["team_permissions_list", "participation_apply", "participation_leave", "payments_records_attach"]

if (!DISCOVERY_ONLY) {
  if (!IS_LOCAL && process.env.ALLOW_DEMO_MUTATIONS !== "1") { console.error(`Refusing to run against ${GW} / ${BASE} without ALLOW_DEMO_MUTATIONS=1 (or use --discovery-only)`); process.exit(2) }
  if (!/^qa-[a-z0-9-]+$/.test(TENANT)) { console.error(`Refusing: TENANT must be a test business handle (qa-*), got ${TENANT}`); process.exit(2) }
  if (!SECRET || SECRET.length < 32) { console.error("DEV_AUTH_SECRET (the QA test credential) is required, or use --discovery-only"); process.exit(2) }
  if (WRITE_BASELINE && !IS_LOCAL) { console.error("--write-baseline only against a local stack"); process.exit(2) }
}

const rid = () => crypto.randomBytes(5).toString("hex")
const b64u = (b) => Buffer.from(b).toString("base64url")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (c, m) => { if (!c) throw new Error(m) }
const short = (o, n = 240) => (typeof o === "string" ? o : JSON.stringify(o) ?? "").slice(0, n)
const results = []
let failed = 0
async function check(id, name, fn) {
  const t0 = Date.now()
  try {
    const note = await fn()
    results.push({ id, name, result: "pass", note: note ?? null, ms: Date.now() - t0 })
    console.log(`  ok   ${id} ${name}${note ? ` (${note})` : ""}`)
  } catch (e) {
    if (e.skip) { results.push({ id, name, result: "skip", note: e.message }); console.log(`  skip ${id} ${name}: ${e.message}`); return }
    failed++
    results.push({ id, name, result: "fail", note: e.message, ms: Date.now() - t0 })
    console.log(`  FAIL ${id} ${name}: ${e.message}`)
  }
}
const skip = (m) => Object.assign(new Error(m), { skip: true })

/* --------------------------------------------------------------------------------------------- transport */

async function core(method, p, { token, body, headers } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(BASE + p, { method, headers: { "content-type": "application/json", "user-agent": "sedra-mcp-regression", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < 5) { await sleep(Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500)); continue }
    return { status: r.status, json }
  }
}
/** The person's browser: cookie jar, never follows redirects (so nothing is ever sent to an assistant's callback). */
function browser() {
  const jar = new Map()
  return async function go(method, p, form) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "user-agent": "Mozilla/5.0 Sedra-MCP-Regression" }
    let body
    if (form) {
      body = new URLSearchParams()
      for (const [k, v] of Object.entries(form)) for (const x of [].concat(v)) body.append(k, x)
      headers["content-type"] = "application/x-www-form-urlencoded"; headers.origin = GW; headers["sec-fetch-site"] = "same-origin"
    }
    const r = await fetch(p.startsWith("http") ? p : GW + p, { method, headers, body, redirect: "manual" })
    for (const c of r.headers.getSetCookie?.() ?? []) { const [kv] = c.split(";"); const i = kv.indexOf("="); if (/Max-Age=0/i.test(c)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1)) }
    return { status: r.status, location: r.headers.get("location"), text: await r.text() }
  }
}
const field = (h, n) => (h.match(new RegExp(`name="${n}" value="([^"]+)"`)) ?? [])[1]
const tokenCall = async (o) => { const r = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) }); return { status: r.status, json: await r.json().catch(() => null) } }

let lastMcp = 0
/** One MCP JSON-RPC request over Streamable HTTP, paced for remote targets. */
async function rpc(token, method, params = {}, sid, mcpPath = "/") {
  const wait = lastMcp + PACE - Date.now()
  if (wait > 0) await sleep(wait)
  lastMcp = Date.now()
  const r = await fetch(GW + mcpPath, { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }) })
  const text = await r.text()
  let data = null
  try { data = text.includes("data:") ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5)) : text ? JSON.parse(text) : null } catch { data = { raw: text.slice(0, 200) } }
  return { status: r.status, sid: r.headers.get("mcp-session-id"), data, headers: r.headers }
}
/** An MCP session for one access token. */
async function session(token, mcpPath = "/") {
  const init = await rpc(token, "initialize", INIT, undefined, mcpPath)
  assert(init.status === 200 && init.data?.result?.serverInfo?.name === "sedra", `initialize ${init.status} ${short(init.data)}`)
  await rpc(token, "notifications/initialized", {}, init.sid, mcpPath).catch(() => null)
  const s = {
    token, sid: init.sid, init: init.data.result,
    list: async () => (await rpc(token, "tools/list", {}, init.sid, mcpPath)).data?.result?.tools ?? [],
    call: async (name, args = {}) => {
      const r = await rpc(token, "tools/call", { name, arguments: args }, init.sid, mcpPath)
      const res = r.data?.result
      let body = res?.structuredContent
      if (!body && res?.content?.[0]?.text) { try { body = JSON.parse(res.content[0].text.replace(/^SECURITY NOTICE[^\n]*\n\n/, "")) } catch { body = null } }
      return { status: r.status, res, body, text: res?.content?.[0]?.text ?? "", raw: r.data }
    },
  }
  return s
}
const pkce = () => { const verifier = b64u(crypto.randomBytes(32)); return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) } }
function authorizeUrl(clientId, redirect, challenge, state, resource = GW) {
  return `/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state, scope: "sedra", resource })}`
}

/* ------------------------------------------------------------------------------------------- fixtures */

const ctx = { connections: [], approvals: [], productId: null }
const owner = {
  tok: null, email: null,
  api: (method, p, body) => core(method, p, { token: owner.tok, body }),
}
const devSignIn = async (email) => (await core("POST", "/sedra/app/auth/dev", { body: { secret: SECRET, email, device_name: "mcp-regression" } })).json?.access_token

async function seededPlatformAdminToken() {
  if (!IS_LOCAL || !SECRETS_FILE || !fs.existsSync(SECRETS_FILE)) return null
  const { seededPlatformAdmin } = await import("./platform-admin-session.mjs")
  return (await seededPlatformAdmin(BASE, SECRETS_FILE, process.env.SUPERADMIN_EMAIL || "superadmin@foulad-os.test").catch(() => null))?.access_token ?? null
}

/** The QA owner of TENANT. Locally: a fresh test identity invited as owner by the seeded platform admin. Remote: QA_OWNER_EMAIL. */
async function ownerFixture() {
  const admin = process.env.QA_OWNER_EMAIL ? null : await seededPlatformAdminToken()
  if (admin) {
    // A QA suite identity (qa-sedra-suite-*): the suite runs as a QA session on a permanent QA business, where a QA
    // session may revoke only what a suite identity or that same session issued, so cleanup can end every connection.
    owner.email = `qa-sedra-suite-mcp-reg-${rid()}@example.com`
    const inv = await core("POST", "/sedra/app/invoke/team.invitations.create", { token: admin, body: { tenant: TENANT, input: { email: owner.email, role: "owner" }, idempotency_key: `mcp-reg-${rid()}` } })
    assert(inv.status === 200, `owner invitation ${inv.status} ${short(inv.json)}`)
  } else owner.email = process.env.QA_OWNER_EMAIL || "superadmin@foulad-os.test"
  owner.tok = await devSignIn(owner.email)
  assert(owner.tok, "QA owner sign-in failed (check DEV_AUTH_SECRET and QA_OWNER_EMAIL)")
  const me = await owner.api("GET", "/sedra/app/me")
  const b = (me.json?.businesses ?? []).find((x) => x.handle === TENANT)
  assert(b?.role === "owner", `${owner.email} is not owner of ${TENANT}`)
  ctx.tenantId = b.tenant_id
  // Defence in depth: Core must report the business as a test business before anything is written to it.
  const opts = await owner.api("GET", "/sedra/app/ai/authorization-options?client_name=Regression")
  const t = (opts.json?.businesses ?? []).find((x) => x.tenant_id === ctx.tenantId)
  assert(t?.is_test_business === true, `${TENANT} is not reported as a test business; refusing to continue`)
}

async function newConnectCode(access) {
  const r = await owner.api("POST", `/sedra/app/businesses/${TENANT}/ai/connections`, { name: `MCP regression ${access} ${rid()}`, access, expires_in_days: 1 })
  assert(r.status === 200 && r.json?.connect_code, `connect code ${r.status} ${short(r.json)}`)
  ctx.connections.push(r.json.connection.id)
  return r.json
}
const connectionsOf = async () => { const r = await owner.api("GET", `/sedra/app/businesses/${TENANT}/ai/connections`); return r.json?.connections ?? [] }

/* ------------------------------------------------------------------------------------------------ run */

console.log(`Sedra MCP regression: gateway ${GW}${DISCOVERY_ONLY ? " (discovery only)" : `, core ${BASE}, test business ${TENANT}`}`)

await check("D1", "authorization server metadata (RFC 8414): endpoints, PKCE S256 only, DCR and CIMD", async () => {
  const r = await fetch(`${GW}/.well-known/oauth-authorization-server`)
  const md = await r.json()
  assert(r.status === 200 && md.issuer === new URL(GW).origin, `issuer ${md.issuer}`)
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) assert(String(md[k] ?? "").startsWith(md.issuer), `${k} ${md[k]}`)
  assert((md.code_challenge_methods_supported ?? []).includes("S256") && !(md.code_challenge_methods_supported ?? []).includes("plain"), `PKCE methods ${md.code_challenge_methods_supported}`)
  assert((md.grant_types_supported ?? []).includes("authorization_code") && (md.grant_types_supported ?? []).includes("refresh_token"), `grants ${md.grant_types_supported}`)
  assert((md.response_types_supported ?? []).includes("code"), "response type code")
  assert(md.client_id_metadata_document_supported === true, "CIMD advertised")
  ctx.as = md
  return `issuer ${md.issuer}`
})
await check("D2", "protected resource metadata (RFC 9728) for the canonical root and /mcp", async () => {
  const root = await (await fetch(`${GW}/.well-known/oauth-protected-resource`)).json()
  const mcp = await (await fetch(`${GW}/.well-known/oauth-protected-resource/mcp`)).json()
  assert(root.resource === GW && root.authorization_servers?.[0] === ctx.as?.issuer, `root ${short(root)}`)
  assert(mcp.resource === `${GW}/mcp` && mcp.authorization_servers?.[0] === ctx.as?.issuer, `mcp ${short(mcp)}`)
  assert((root.bearer_methods_supported ?? ["header"]).every((m) => m === "header"), "bearer in header only")
})
await check("D3", "unauthenticated and forged-token MCP calls get 401 with the right resource_metadata", async () => {
  for (const [p, meta] of [["/", `${GW}/.well-known/oauth-protected-resource`], ["/mcp", `${GW}/.well-known/oauth-protected-resource/mcp`]]) {
    const r = await rpc(null, "initialize", INIT, undefined, p)
    assert(r.status === 401 && (r.headers.get("www-authenticate") ?? "").includes(`resource_metadata="${meta}"`), `${p}: ${r.status} ${r.headers.get("www-authenticate")}`)
    const forged = await rpc("forged-token-not-valid", "initialize", INIT, undefined, p)
    assert(forged.status === 401, `${p} forged token ${forged.status}`)
  }
  const landing = await fetch(`${GW}/`, { headers: { accept: "text/html" }, redirect: "manual" })
  assert(landing.status === 200, `landing page ${landing.status}`)
})

if (DISCOVERY_ONLY) finish()

try { await ownerFixture() } catch (e) { failed++; results.push({ id: "F0", name: "QA owner fixture", result: "fail", note: e.message }); console.log(`  FAIL F0 QA owner fixture: ${e.message}`); finish() }

await check("O1", "dynamic client registration: a public client registers; unsafe redirects are refused", async () => {
  const reg = await fetch(GW + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Sedra MCP regression (DCR)", redirect_uris: [DCR_REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })
  const j = await reg.json()
  assert(reg.status === 201 || reg.status === 200, `register ${reg.status}`)
  assert(j.client_id && !j.client_secret, `public client ${short(j)}`)
  ctx.dcr = j.client_id
  const bad = await fetch(GW + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris: ["javascript:alert(1)"] }) })
  assert(bad.status === 400, `javascript: redirect ${bad.status}`)
})

await check("O2", "DCR client: QA email-code sign-in, consent (read only), PKCE S256 code exchange; wrong verifier refused", async () => {
  assert(ctx.dcr, "needs O1")
  const go = browser()
  const { verifier, challenge } = pkce(), state = rid()
  const login = await go("GET", authorizeUrl(ctx.dcr, DCR_REDIRECT, challenge, state))
  assert(login.status === 200 && /Unverified app/.test(login.text), `sign-in page ${login.status}`)
  const code = (await core("POST", "/sedra/app/auth/email/start", { body: { email: owner.email, dev_secret: SECRET } })).json?.test_code
  assert(code, "QA email code")
  const v = await go("POST", "/authorize/email/verify", { s: field(login.text, "s"), csrf: field(login.text, "csrf"), email: owner.email, code })
  assert(v.status === 303 && /\/authorize\/consent/.test(v.location ?? ""), `verify ${v.status}`)
  const c = await go("GET", v.location)
  assert(c.status === 200 && /Allow access\?/.test(c.text) && c.text.includes(ctx.tenantId), `consent ${c.status}`)
  assert(!c.text.includes('value="payments:sensitive"'), "payments:sensitive is never offered")
  const before = new Set((await connectionsOf()).map((x) => x.id))
  const r = await go("POST", "/authorize/consent", { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "approve", tenant: ctx.tenantId, access: "read_only", scope: ["platform:read", "catalog:read", "orders:read", "reports:read", "storefront:read"], days: "1" })
  const fresh = (await connectionsOf()).filter((x) => !before.has(x.id)).map((x) => x.id)
  ctx.connections.push(...fresh)
  assert(r.status === 302 && r.location?.startsWith(DCR_REDIRECT), `approve ${r.status}`)
  const u = new URL(r.location)
  assert(u.searchParams.get("state") === state && u.searchParams.get("code"), "code and state returned")
  const wrong = await tokenCall({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: DCR_REDIRECT, client_id: ctx.dcr, code_verifier: b64u(crypto.randomBytes(32)), resource: GW })
  assert(wrong.status >= 400, `wrong verifier ${wrong.status}`)
  // The failed attempt may have consumed the code; authorize again on the same signed-in session.
  const p2 = pkce(), s2 = rid()
  const again = await go("GET", authorizeUrl(ctx.dcr, DCR_REDIRECT, p2.challenge, s2))
  assert(again.status === 302 && /\/authorize\/consent/.test(again.location ?? ""), `session reuse ${again.status}`)
  const c2 = await go("GET", again.location)
  const before2 = new Set((await connectionsOf()).map((x) => x.id))
  const r2 = await go("POST", "/authorize/consent", { s: field(c2.text, "s"), csrf: field(c2.text, "csrf"), decision: "approve", tenant: ctx.tenantId, access: "read_only", scope: ["platform:read", "catalog:read", "orders:read", "reports:read", "storefront:read"], days: "1" })
  ctx.connections.push(...(await connectionsOf()).filter((x) => !before2.has(x.id)).map((x) => x.id))
  const t = await tokenCall({ grant_type: "authorization_code", code: new URL(r2.location).searchParams.get("code"), redirect_uri: DCR_REDIRECT, client_id: ctx.dcr, code_verifier: p2.verifier, resource: GW })
  assert(t.status === 200 && t.json?.access_token && t.json.token_type?.toLowerCase() === "bearer", `token ${t.status} ${t.json?.error ?? ""}`)
  assert(!/^(sdr|fos)_/.test(t.json.access_token), "OAuth token, not a Sedra credential")
  ctx.ro = { access: t.json.access_token, refresh: t.json.refresh_token }
  ctx.roSession = await session(ctx.ro.access)
})

await check("O3", "CIMD client (Claude's published metadata): connect code, PKCE, token, refresh rotation", async () => {
  const cc = await newConnectCode("assistant")
  ctx.asConn = cc.connection.id
  const go = browser()
  const { verifier, challenge } = pkce(), state = rid()
  const page = await go("GET", authorizeUrl(CLAUDE.id, CLAUDE.redirect, challenge, state))
  if (page.status >= 500 || /could not (load|fetch)|metadata document/i.test(page.text) && page.status >= 400) throw new Error(`CIMD document not loaded by the gateway (${page.status}); a local gateway needs internet access to claude.ai`)
  assert(page.status === 200 && /class="badge">Verified<\/span> <strong>Claude<\/strong>/.test(page.text), `Claude shown as Verified (${page.status})`)
  const red = await go("POST", "/authorize/code", { s: field(page.text, "s"), csrf: field(page.text, "csrf"), code: cc.connect_code })
  let loc = red.location
  if (loc && !/^https?:/.test(loc)) {
    const next = await go("GET", loc)
    loc = next.text.includes('name="decision"') ? (await go("POST", "/authorize/consent", { s: field(next.text, "s"), csrf: field(next.text, "csrf"), decision: "approve" })).location : next.location
  }
  const u = new URL(loc ?? "about:blank")
  assert(u.origin + u.pathname === CLAUDE.redirect && u.searchParams.get("state") === state && u.searchParams.get("code"), `redirect to Claude's callback (${red.status})`)
  const t = await tokenCall({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: CLAUDE.redirect, client_id: CLAUDE.id, code_verifier: verifier, resource: GW })
  assert(t.status === 200 && t.json?.access_token && t.json.refresh_token, `token ${t.status} ${t.json?.error ?? ""}`)
  const reuse = await go("POST", "/authorize/code", { s: field(page.text, "s"), csrf: field(page.text, "csrf"), code: cc.connect_code })
  assert(!/[?&]code=/.test(reuse.location ?? ""), "a connect code works once")
  const r1 = await tokenCall({ grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(r1.status === 200 && r1.json.refresh_token && r1.json.refresh_token !== t.json.refresh_token, `refresh ${r1.status}`)
  const r2 = await tokenCall({ grant_type: "refresh_token", refresh_token: r1.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(r2.status === 200, `second refresh ${r2.status}`)
  // Replaying a superseded token ends the whole grant family (reuse detection, MCP-SEC-01), so it is checked on its own
  // grant in O3b below; this grant keeps serving the later steps.
  ctx.as_ = { access: r2.json.access_token, refresh: r2.json.refresh_token }
  // Strict audience (RFC 8707): a token for the canonical root is refused at /mcp.
  assert((await rpc(ctx.as_.access, "initialize", INIT, undefined, "/mcp")).status === 401, "a root token is refused at /mcp")
  ctx.asSession = await session(ctx.as_.access)
  assert(/untrusted data/i.test(ctx.asSession.init.instructions ?? ""), "server instructions warn that results are untrusted data")
})

await check("O3b", "reuse detection (MCP-SEC-01): a superseded refresh token is invalid_grant and ends the whole grant family", async () => {
  const cc = await newConnectCode("read_only")
  const go = browser()
  const { verifier, challenge } = pkce(), state = rid()
  const page = await go("GET", authorizeUrl(CLAUDE.id, CLAUDE.redirect, challenge, state))
  assert(page.status === 200, `authorize ${page.status}`)
  const red = await go("POST", "/authorize/code", { s: field(page.text, "s"), csrf: field(page.text, "csrf"), code: cc.connect_code })
  let loc = red.location
  if (loc && !/^https?:/.test(loc)) {
    const next = await go("GET", loc)
    loc = next.text.includes('name="decision"') ? (await go("POST", "/authorize/consent", { s: field(next.text, "s"), csrf: field(next.text, "csrf"), decision: "approve" })).location : next.location
  }
  const u = new URL(loc ?? "about:blank")
  const t = await tokenCall({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: CLAUDE.redirect, client_id: CLAUDE.id, code_verifier: verifier, resource: GW })
  assert(t.status === 200 && t.json?.refresh_token, `token ${t.status}`)
  const r1 = await tokenCall({ grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  const r2 = await tokenCall({ grant_type: "refresh_token", refresh_token: r1.json?.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(r1.status === 200 && r2.status === 200, `rotation ${r1.status} ${r2.status}`)
  assert((await rpc(r2.json.access_token, "initialize", INIT)).status === 200, "the newest access token works before the replay")
  const old = await tokenCall({ grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(old.status === 400 && old.json?.error === "invalid_grant", `superseded refresh token ${old.status} ${old.json?.error}`)
  const live = await tokenCall({ grant_type: "refresh_token", refresh_token: r2.json.refresh_token, client_id: CLAUDE.id, resource: GW })
  assert(live.status === 400 && live.json?.error === "invalid_grant", `the family's newest refresh token after reuse ${live.status}`)
  assert((await rpc(r2.json.access_token, "initialize", INIT)).status === 401, "the family's access token is dead after reuse")
})

/* tools/list compatibility baseline */
const typeSig = (d) => {
  if (!d || typeof d !== "object") return "any"
  const alt = d.anyOf ?? d.oneOf
  if (alt) return alt.map(typeSig).sort().join("|")
  const t = [].concat(d.type ?? (d.const !== undefined ? typeof d.const : "any")).sort().join("|")
  return t === "array" ? `array<${typeSig(d.items)}>` : t
}
function snapshot(tools) {
  const out = {}
  for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const props = t.inputSchema?.properties ?? {}
    out[t.name] = {
      read_only: !!t.annotations?.readOnlyHint,
      destructive: !!t.annotations?.destructiveHint,
      required: [...(t.inputSchema?.required ?? [])].sort(),
      properties: Object.fromEntries(Object.keys(props).sort().map((k) => [k, { type: typeSig(props[k]), ...(props[k]?.enum ? { enum: [...props[k].enum].sort() } : {}) }])),
    }
  }
  return out
}
/** Breaking = something an existing assistant relies on disappears or tightens. Additions are always fine. */
function compare(profile, base, now) {
  const breaking = [], notes = []
  for (const [name, b] of Object.entries(base)) {
    const n = now[name]
    if (!n) { breaking.push(`${profile}: tool ${name} removed`); continue }
    if (b.read_only !== n.read_only) breaking.push(`${profile}: ${name} readOnlyHint ${b.read_only} -> ${n.read_only}`)
    if (!b.destructive && n.destructive) notes.push(`${profile}: ${name} is now marked destructive`)
    for (const r of n.required) if (!b.required.includes(r)) breaking.push(`${profile}: ${name} new required argument ${r}`)
    for (const [p, bp] of Object.entries(b.properties)) {
      const np = n.properties[p]
      if (!np) { breaking.push(`${profile}: ${name} argument ${p} removed`); continue }
      if (!bp.type.split("|").every((x) => np.type.split("|").includes(x) || np.type === "any")) breaking.push(`${profile}: ${name}.${p} type ${bp.type} -> ${np.type}`)
      for (const e of bp.enum ?? []) if (np.enum && !np.enum.includes(e)) breaking.push(`${profile}: ${name}.${p} enum value ${e} removed`)
    }
  }
  const added = Object.keys(now).filter((k) => !base[k])
  if (added.length) notes.push(`${profile}: ${added.length} new tool(s): ${added.join(", ")}`)
  return { breaking, notes }
}

await check("S1", "tools/list: every tool well-formed (name, title, annotations, strict object schema)", async () => {
  assert(ctx.asSession && ctx.roSession, "needs O2 and O3")
  ctx.tools = { assistant: await ctx.asSession.list(), read_only: await ctx.roSession.list() }
  const bad = []
  for (const [profile, tools] of Object.entries(ctx.tools)) for (const t of tools) {
    const a = t.annotations ?? {}
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(t.name)) bad.push(`${profile}/${t.name}: name`)
    if (!(t.title || a.title)) bad.push(`${profile}/${t.name}: title`)
    if (typeof a.readOnlyHint !== "boolean" || typeof a.destructiveHint !== "boolean") bad.push(`${profile}/${t.name}: hints`)
    if (a.readOnlyHint && a.destructiveHint) bad.push(`${profile}/${t.name}: read-only and destructive`)
    if (t.inputSchema?.type !== "object" || t.inputSchema.additionalProperties !== false) bad.push(`${profile}/${t.name}: schema`)
    if (!a.readOnlyHint && !GATEWAY_TOOLS.has(t.name) && !(t.inputSchema?.required ?? []).includes("idempotency_key")) bad.push(`${profile}/${t.name}: write without idempotency_key`)
  }
  assert(!bad.length, bad.slice(0, 10).join("; "))
  return `assistant ${ctx.tools.assistant.length} tools, read_only ${ctx.tools.read_only.length}`
})

await check("S2", "tools/list matches the compatibility baseline (no removed tools, arguments or types; no new required arguments)", async () => {
  assert(ctx.tools, "needs S1")
  const now = { assistant: snapshot(ctx.tools.assistant), read_only: snapshot(ctx.tools.read_only) }
  if (WRITE_BASELINE) {
    fs.writeFileSync(BASELINE, JSON.stringify({ note: "MCP tools/list per access level, recorded by mcp-acceptance.mjs --write-baseline. Only widen; removals and new required arguments break connected assistants.", profiles: now }, null, 1) + "\n")
    return `baseline written: ${Object.keys(now.assistant).length} assistant / ${Object.keys(now.read_only).length} read-only tools`
  }
  assert(fs.existsSync(BASELINE), "mcp-tools-baseline.json missing (record it locally with --write-baseline)")
  const base = JSON.parse(fs.readFileSync(BASELINE, "utf8")).profiles
  const all = ["assistant", "read_only"].map((p) => compare(p, base[p] ?? {}, now[p]))
  const breaking = all.flatMap((x) => x.breaking), notes = all.flatMap((x) => x.notes)
  for (const n of notes) console.log(`       note: ${n}`)
  assert(!breaking.length, `${breaking.length} breaking change(s): ${breaking.slice(0, 12).join("; ")}`)
  return notes.length ? `${notes.length} non-breaking change(s); re-record the baseline when intended` : "identical"
})

await check("P1", "scopes and roles: the read-only connection cannot write (listed or not); payments:sensitive never offered", async () => {
  assert(ctx.tools && ctx.roSession, "needs S1")
  const listedWrites = ctx.tools.read_only.filter((t) => !t.annotations?.readOnlyHint && !GATEWAY_TOOLS.has(t.name))
  // A write listed for read-only access may only be one whose scope is a read scope (Core lists by scope); the
  // viewer role must still refuse it. Anything else listed is a scope leak.
  const leaks = listedWrites.filter((t) => !/Scope: [a-z_]+:read;/.test(t.description ?? "")).map((t) => t.name)
  assert(!leaks.length, `read-only connection lists write-scope tools: ${leaks.join(", ")}`)
  for (const t of listedWrites) {
    const r = await ctx.roSession.call(t.name, { tenant: TENANT, idempotency_key: `mcp-reg-${rid()}`, dry_run: true })
    assert(r.res?.isError && /tenant_forbidden|forbidden|role/i.test(short(r.body ?? r.text, 400)), `${t.name} not refused for the viewer role: ${short(r.body ?? r.text)}`)
  }
  const w = await ctx.roSession.call("catalog_categories_create", { tenant: TENANT, name: `MCP regression ${rid()}`, idempotency_key: `mcp-reg-${rid()}`, dry_run: true })
  assert(w.res?.isError && /forbidden|scope|not allowed|role/i.test(short(w.body ?? w.text, 400)), `write refused: ${short(w.body ?? w.text)}`)
  assert(!ctx.tools.assistant.some((t) => t.name === "orders_refund"), "payments:sensitive tools (orders_refund) are never offered to an assistant")
  return listedWrites.length ? `listed but refused by role: ${listedWrites.map((t) => t.name).join(", ")}` : null
})

await check("H1", "human-only tools are never listed for an assistant and are refused when called", async () => {
  assert(ctx.tools && ctx.asSession, "needs S1")
  const listed = HUMAN_ONLY.filter((n) => ctx.tools.assistant.some((t) => t.name === n))
  assert(!listed.length, `listed: ${listed.join(", ")}`)
  const r = await ctx.asSession.call("team_permissions_list", { tenant: TENANT })
  assert(r.res?.isError && /reserved for signed-in humans|forbidden/i.test(short(r.body ?? r.text, 400)), `called anyway: ${short(r.body ?? r.text)}`)
})

await check("T1", "tenant isolation: only the test business is visible; other test and real businesses are refused", async () => {
  const s = ctx.asSession
  assert(s, "needs O3")
  const list = await s.call("tenants_list", {})
  const handles = (list.body?.data ?? []).map((b) => b.handle)
  assert(handles.length === 1 && handles[0] === TENANT, `tenants_list ${handles.join(",")}`)
  for (const other of [OTHER_TEST, REAL]) {
    const sel = await s.call("select_business", { tenant: other })
    assert(sel.res?.isError, `select_business ${other} accepted`)
    const read = await s.call("reports_business_overview", { tenant: other })
    assert(read.res?.isError && /tenant_forbidden|not authorized|not_found/i.test(short(read.body ?? read.text, 400)), `read on ${other}: ${short(read.body ?? read.text)}`)
  }
  const ro = await ctx.roSession.call("catalog_products_search", { tenant: REAL })
  assert(ro.res?.isError, "read-only connection refused on a real business")
})

await check("R1", "one representative read per domain on the test business", async () => {
  const s = ctx.asSession
  assert(s && ctx.tools, "needs S1")
  const sel = await s.call("select_business", { tenant: TENANT })
  assert(sel.body?.data?.selected === TENANT, `select_business ${short(sel.body)}`)
  const cur = await s.call("current_business", {})
  assert(cur.body?.data?.tenant === TENANT, "current_business")
  const reads = ctx.tools.assistant.filter((t) => t.annotations?.readOnlyHint && !GATEWAY_TOOLS.has(t.name) && !(t.inputSchema?.required ?? []).some((r) => r !== "tenant"))
  const byDomain = new Map()
  for (const t of reads) { const d = t.name.split("_")[0]; if (!byDomain.has(d)) byDomain.set(d, t) }
  const problems = [], ok = [], handled = []
  for (const [d, t] of byDomain) {
    const r = await s.call(t.name, t.inputSchema?.properties?.tenant ? { tenant: TENANT } : {})
    const generic = /Internal Server Error|Unexpected error|"code":"internal"|upstream_error/.test(short(r.body ?? r.text, 2000))
    if (r.status !== 200 || !r.res || generic) problems.push(`${t.name}: ${r.status} ${short(r.body ?? r.text, 120)}`)
    else if (r.res.isError) handled.push(`${t.name} (${r.body?.error?.code})`)
    else ok.push(d)
  }
  assert(!problems.length, problems.join("; "))
  assert(ok.length >= Math.min(8, byDomain.size), `too few domains answered: ${ok.join(",")}`)
  return `${ok.length} domains ok${handled.length ? `; handled refusals: ${handled.join(", ")}` : ""}`
})

await check("U1", "untrusted-content markers on business- and customer-authored results", async () => {
  const s = ctx.asSession
  for (const name of ["catalog_products_search", "orders_list"]) {
    const r = await s.call(name, { tenant: TENANT })
    assert(!r.res?.isError, `${name} ${short(r.body)}`)
    assert(/^SECURITY NOTICE: /.test(r.text) && r.body?.meta?.untrusted_content === true, `${name} lacks the untrusted-content notice`)
  }
  const plain = await s.call("current_business", {})
  assert(!/^SECURITY NOTICE/.test(plain.text), "gateway-only results carry no notice")
})

await check("W1", "writes on the test business: dry run, idempotent create and replay, conflict, approved deletion (cleanup)", async () => {
  const s = ctx.asSession
  const key = `mcp-reg-${rid()}`
  const input = { tenant: TENANT, title: `MCP regression ${key}`, status: "draft", description: "Created and deleted by the MCP regression suite.", variants: [{ title: "Default", price: 1.25 }] }
  const dry = await s.call("catalog_products_create", { ...input, idempotency_key: key, dry_run: true })
  assert(dry.body?.status === "dry_run", `dry run ${short(dry.body)}`)
  const created = await s.call("catalog_products_create", { ...input, idempotency_key: key })
  assert(created.body?.ok && created.body.status === "success" && created.body.data?.id, `create ${short(created.body)}`)
  ctx.productId = created.body.data.id
  const replay = await s.call("catalog_products_create", { ...input, idempotency_key: key })
  assert(replay.body?.status === "replayed" && replay.body.data?.id === ctx.productId, `replay ${short(replay.body)}`)
  const conflict = await s.call("catalog_products_create", { ...input, title: `${input.title} changed`, idempotency_key: key })
  assert(conflict.body?.error?.code === "idempotency_conflict", `conflict ${short(conflict.body)}`)
  const noKey = await s.call("catalog_products_create", { ...input })
  assert(noKey.res?.isError, "a write without idempotency_key is refused")
  const del = await s.call("catalog_products_delete", { tenant: TENANT, ids: [ctx.productId], idempotency_key: `mcp-reg-del-${rid()}`, reason: "MCP regression cleanup" })
  assert(del.body?.status === "pending_approval" && del.body.approval_id, `deletion needs approval ${short(del.body)}`)
  ctx.approvals.push(del.body.approval_id)
  const still = await s.call("catalog_products_get", { tenant: TENANT, id: ctx.productId })
  assert(still.body?.ok, "nothing deleted before a person approves")
  const ap = await owner.api("POST", `/sedra/app/approvals/${del.body.approval_id}/decide`, { decision: "approve" })
  assert(ap.status === 200, `owner approves the deletion ${ap.status} ${short(ap.json)}`)
  ctx.approvals = ctx.approvals.filter((x) => x !== del.body.approval_id)
  const gone = await s.call("catalog_products_get", { tenant: TENANT, id: ctx.productId })
  assert(gone.res?.isError && /not_found/.test(short(gone.body, 400)), `product removed ${short(gone.body)}`)
  ctx.productId = null
})

await check("A1", "approval-required tools never complete without a person (publish is only a request; rejected in cleanup)", async () => {
  const s = ctx.asSession
  const before = (await s.call("website_status", { tenant: TENANT })).body?.data
  const pub = await s.call("website_publish", { tenant: TENANT, idempotency_key: `mcp-reg-pub-${rid()}`, reason: "MCP regression: must stay pending" })
  assert(pub.body?.status === "pending_approval" && pub.body.approval_id, `publish ${short(pub.body)}`)
  ctx.approvals.push(pub.body.approval_id)
  const after = (await s.call("website_status", { tenant: TENANT })).body?.data
  assert(JSON.stringify(before?.published ?? before?.published_revision ?? null) === JSON.stringify(after?.published ?? after?.published_revision ?? null), "nothing published")
  const tool = ctx.tools.assistant.find((t) => t.name === "website_publish")
  assert(/approval/i.test(tool?.description ?? ""), "the tool description says it needs approval")
  const rj = await owner.api("POST", `/sedra/app/approvals/${pub.body.approval_id}/decide`, { decision: "reject" })
  assert(rj.status === 200, `owner rejects ${rj.status}`)
  ctx.approvals = ctx.approvals.filter((x) => x !== pub.body.approval_id)
})

// ADR 0015 (MCP is merchant-only): mandatory checks MO1-MO7, kept in their own module.
if (!DISCOVERY_ONLY) {
  const { merchantOnlyChecks } = await import("./mcp-merchant-only-checks.mjs")
  await merchantOnlyChecks({ check, skip, assert, short, rid, core, owner, ctx, TENANT, OTHER_TEST, REAL, IS_LOCAL, seededPlatformAdminToken, GW })
}

await check("L1", "rate limiting, gently: a paced sequence of reads is never throttled; limits are documented as errors, not crashes", async () => {
  const s = ctx.asSession
  let throttled = 0
  for (let i = 0; i < 6; i++) { const r = await s.call("current_business", {}); if (r.body?.error?.code === "rate_limited") throttled++; if (IS_LOCAL) await sleep(150) }
  assert(!throttled, `${throttled} of 6 paced calls throttled`)
})

if (IS_LOCAL && process.env.RATE_LIMIT_PROBE !== "0") await check("L2", "local only: a burst beyond 120 calls/minute is answered with rate_limited (no 5xx)", async () => {
  // A dedicated connection, so throttling it does not affect other checks.
  const cc = await newConnectCode("read_only")
  const go = browser(), { verifier, challenge } = pkce(), state = rid()
  const page = await go("GET", authorizeUrl(ctx.dcr, DCR_REDIRECT, challenge, state))
  const red = await go("POST", "/authorize/code", { s: field(page.text, "s"), csrf: field(page.text, "csrf"), code: cc.connect_code })
  const t = await tokenCall({ grant_type: "authorization_code", code: new URL(red.location).searchParams.get("code"), redirect_uri: DCR_REDIRECT, client_id: ctx.dcr, code_verifier: verifier, resource: GW })
  assert(t.status === 200, `token ${t.status}`)
  const s = await session(t.json.access_token)
  let limited = 0, errors = 0
  for (let i = 0; i < 260 && !limited; i++) {
    const r = await s.call("current_business", {})
    if (r.status >= 500) errors++
    if (r.body?.error?.code === "rate_limited") limited = i + 1
  }
  assert(!errors, `${errors} server errors under burst`)
  if (!limited) throw skip("the local rate limiter did not throttle (wrangler dev may not enforce Workers rate limits)")
  return `throttled at call ${limited}`
})

await check("V1", "revocation: disconnecting in Sedra stops the assistant at once and its refresh fails; RFC 7009 revocation ends a token", async () => {
  assert(ctx.asConn && ctx.as_, "needs O3")
  const r = await owner.api("POST", `/sedra/app/businesses/${TENANT}/ai/connections/${ctx.asConn}/revoke`, {})
  assert(r.status === 200, `revoke ${r.status}`)
  const call = await ctx.asSession.call("reports_business_overview", { tenant: TENANT })
  const refusedText = short(call.body ?? call.raw, 400)
  assert(call.status === 401 || ((call.res?.isError || call.raw?.error) && /revoked|unauthenticated|invalid|expired|not accepted/i.test(refusedText)), `call after revoke ${call.status} ${short(call.body ?? call.raw)}`)
  const refresh = await tokenCall({ grant_type: "refresh_token", refresh_token: ctx.as_.refresh, client_id: CLAUDE.id, resource: GW })
  assert(refresh.status === 400 && refresh.json?.error === "invalid_grant", `refresh after revoke ${refresh.status} ${refresh.json?.error}`)
  const rv = await fetch(GW + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: ctx.ro.access, client_id: ctx.dcr }) })
  assert(rv.status === 200, `RFC 7009 ${rv.status}`)
  const after = await rpc(ctx.ro.access, "initialize", INIT)
  assert(after.status === 401, `revoked token ${after.status}`)
})

await cleanup()
finish()

async function cleanup() {
  if (!owner.tok) return
  const notes = []
  for (const id of ctx.approvals) { const r = await owner.api("POST", `/sedra/app/approvals/${id}/decide`, { decision: "reject" }).catch(() => null); notes.push(`approval ${r?.status}`) }
  if (ctx.productId) {
    // A product left by a failed W1: delete it as the owner (a person: approved directly).
    const r = await owner.api("POST", "/sedra/app/invoke/catalog.products.delete", { tenant: TENANT, input: { ids: [ctx.productId] }, idempotency_key: `mcp-reg-clean-${rid()}` }).catch(() => null)
    const apr = r?.json?.approval_id
    if (apr) await owner.api("POST", `/sedra/app/approvals/${apr}/decide`, { decision: "approve" }).catch(() => null)
    notes.push(`product ${r?.status}`)
  }
  let revoked = 0
  const live = await connectionsOf().catch(() => [])
  for (const id of new Set(ctx.connections)) {
    if (live.find((x) => x.id === id)?.status === "revoked") continue
    const r = await owner.api("POST", `/sedra/app/businesses/${TENANT}/ai/connections/${id}/revoke`, {}).catch(() => null)
    if (r?.status === 200) revoked++
  }
  const left = (await connectionsOf().catch(() => [])).filter((x) => ctx.connections.includes(x.id) && x.status === "active")
  console.log(`  cleanup: ${new Set(ctx.connections).size} connection(s) created, ${revoked} revoked now, ${left.length} still active${notes.length ? `; ${notes.join(", ")}` : ""}`)
  if (left.length) { failed++; results.push({ id: "C1", name: "cleanup", result: "fail", note: `${left.length} connection(s) still active` }) }
}

function finish() {
  const passed = results.filter((r) => r.result === "pass").length, skipped = results.filter((r) => r.result === "skip").length
  console.log(`\n${passed}/${results.length - skipped} passed${skipped ? `, ${skipped} skipped` : ""}`)
  if (process.env.REPORT) fs.writeFileSync(process.env.REPORT, JSON.stringify({ suite: "mcp-acceptance", gateway: GW, core: DISCOVERY_ONLY ? null : BASE, tenant: DISCOVERY_ONLY ? null : TENANT, at: new Date().toISOString(), results }, null, 2))
  process.exit(failed ? 1 : 0)
}
