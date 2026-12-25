/**
 * A small generic MCP client for the ChatGPT-style acceptance harness (mcp-chatgpt-acceptance.mjs):
 * Streamable HTTP JSON-RPC, OAuth 2.1 with PKCE S256 (dynamic client registration) and the person's browser.
 * No UI, no model call, no dependency. LOCAL targets only: assertLocalTargets() refuses anything else, including
 * the production hosts, before any request is sent.
 */
import crypto from "node:crypto"

const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/

/** Throws unless every URL is a loopback address. Decided on the parsed hostname, never on a prefix. */
export function assertLocalTargets(...urls) {
  for (const u of urls) {
    let host = ""
    try { host = new URL(u).hostname } catch { /* refused below */ }
    if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) || !LOOPBACK.test(u)) {
      throw new Error(`Refusing to run against ${u}: this harness talks to a local stack only (localhost, 127.0.0.1 or ::1)`)
    }
  }
}

export const rid = () => crypto.randomBytes(5).toString("hex")
export const b64u = (b) => Buffer.from(b).toString("base64url")
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const short = (o, n = 240) => (typeof o === "string" ? o : JSON.stringify(o) ?? "").slice(0, n)
export const pkce = () => { const verifier = b64u(crypto.randomBytes(32)); return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) } }
const field = (h, n) => (h.match(new RegExp(`name="${n}" value="([^"]+)"`)) ?? [])[1]

/** The Sedra app API (Core), as a person or a credential. Retries once the rate limit allows. */
export function coreClient(base) {
  return async function core(method, p, { token, body, headers } = {}) {
    for (let i = 0; ; i++) {
      const r = await fetch(base + p, { method, headers: { "content-type": "application/json", "user-agent": "sedra-mcp-chatgpt-acceptance", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined })
      const json = await r.json().catch(() => null)
      if (r.status === 429 && i < 5) { await sleep(Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500)); continue }
      return { status: r.status, json }
    }
  }
}

/** The person's browser: a cookie jar that never follows redirects, so nothing is ever sent to a callback URL. */
export function browser(gw) {
  const jar = new Map()
  return async function go(method, p, form) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "user-agent": "Mozilla/5.0 Sedra-MCP-ChatGPT-Acceptance" }
    let body
    if (form) {
      body = new URLSearchParams()
      for (const [k, v] of Object.entries(form)) for (const x of [].concat(v)) body.append(k, x)
      headers["content-type"] = "application/x-www-form-urlencoded"; headers.origin = gw; headers["sec-fetch-site"] = "same-origin"
    }
    const r = await fetch(p.startsWith("http") ? p : gw + p, { method, headers, body, redirect: "manual" })
    for (const c of r.headers.getSetCookie?.() ?? []) { const [kv] = c.split(";"); const i = kv.indexOf("="); if (/Max-Age=0/i.test(c)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1)) }
    return { status: r.status, location: r.headers.get("location"), text: await r.text() }
  }
}

/** Gateway client: JSON-RPC over Streamable HTTP plus the OAuth endpoints. */
export function gatewayClient(gw, mcpPath = "/") {
  const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sedra-chatgpt-like-client", version: "1" } }
  async function rpc(token, method, params = {}, sid, p = mcpPath) {
    const r = await fetch(gw + p, { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }) })
    const text = await r.text()
    let data = null
    try { data = text.includes("data:") ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5)) : text ? JSON.parse(text) : null } catch { data = { raw: text.slice(0, 200) } }
    return { status: r.status, sid: r.headers.get("mcp-session-id"), data }
  }
  /** initialize, then tools/list and tools/call the way a chat assistant does. `call` returns the structured result. */
  async function session(token, p = mcpPath) {
    const init = await rpc(token, "initialize", INIT, undefined, p)
    if (init.status !== 200 || init.data?.result?.serverInfo?.name !== "sedra") throw new Error(`initialize ${init.status} ${short(init.data)}`)
    await rpc(token, "notifications/initialized", {}, init.sid, p).catch(() => null)
    return {
      token, sid: init.sid, init: init.data.result,
      list: async () => (await rpc(token, "tools/list", {}, init.sid, p)).data?.result?.tools ?? [],
      call: async (name, args = {}) => {
        let r
        for (let i = 0; ; i++) {
          r = await rpc(token, "tools/call", { name, arguments: args }, init.sid, p)
          // A polite client honours rate limits (Core per-class limits and the gateway's): wait for retry_after_ms, then retry.
          const rl = JSON.stringify(r.data ?? "").match(/rate_limited[^]*?retry_after_ms\\?":(\d+)/)
          if ((r.status === 429 || rl) && i < 4) { await sleep(Math.min(65_000, Number(rl?.[1] ?? 10_000) + 500)); continue }
          break
        }
        const res = r.data?.result
        let body = res?.structuredContent
        if (!body && res?.content?.[0]?.text) { try { body = JSON.parse(res.content[0].text.replace(/^SECURITY NOTICE[^\n]*\n\n/, "")) } catch { body = null } }
        return { status: r.status, res, body, text: res?.content?.[0]?.text ?? "", raw: r.data, isError: !!res?.isError || !!r.data?.error || r.status >= 400 }
      },
    }
  }
  const tokenCall = async (o) => { const r = await fetch(gw + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) }); return { status: r.status, json: await r.json().catch(() => null) } }
  async function register(redirect, name = "ChatGPT-like client") {
    const r = await fetch(gw + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })
    return { status: r.status, json: await r.json().catch(() => null) }
  }
  /**
   * The whole OAuth 2.1 connection a person makes from an assistant: authorize with PKCE, sign in on the Sedra page
   * with the QA email code, consent (business, access level, scopes, duration), code exchange. Returns the tokens.
   */
  async function oauthConnect({ core, secret, email, tenantId, access, scopes, days = "1", redirect, clientId, resource = gw, replace }) {
    const go = browser(gw)
    const { verifier, challenge } = pkce(), state = rid()
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state, scope: "sedra", resource })
    let g = await go("GET", `/authorize?${q}`)
    if (g.status === 200) {
      const code = (await core("POST", "/sedra/app/auth/email/start", { body: { email, dev_secret: secret } })).json?.test_code
      if (!code) throw new Error("no QA email code (is developer sign-in enabled on the local backend?)")
      g = await go("POST", "/authorize/email/verify", { s: field(g.text, "s"), csrf: field(g.text, "csrf"), email, code })
    }
    if (!/\/authorize\/consent/.test(g.location ?? "")) throw new Error(`authorize: ${g.status} ${g.location ?? ""}`)
    const c = await go("GET", g.location)
    if (c.status !== 200) throw new Error(`consent page ${c.status}`)
    // scopes "all": every permission the page offers (a person ticking everything); never payments:sensitive (not offered).
    const offered = [...c.text.matchAll(/name="scope" value="([a-z_]+:[a-z_]+)"/g)].map((m) => m[1])
    const r = await go("POST", "/authorize/consent", { s: field(c.text, "s"), csrf: field(c.text, "csrf"), decision: "approve", tenant: tenantId, access, scope: scopes === "all" ? offered : scopes, days: String(days), ...(replace ? { replace: "1" } : {}) })
    if (r.status !== 302 || !r.location?.startsWith(redirect)) throw new Error(`consent: ${r.status} ${r.location ?? ""} ${short(r.text, 160)}`)
    const u = new URL(r.location)
    if (u.searchParams.get("state") !== state || !u.searchParams.get("code")) throw new Error(`no code/state in ${r.location}`)
    const t = await tokenCall({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource })
    if (t.status !== 200 || !t.json?.access_token) throw new Error(`token ${t.status} ${t.json?.error ?? ""}`)
    return { access: t.json.access_token, refresh: t.json.refresh_token, expiresIn: t.json.expires_in, browser: go }
  }
  return { rpc, session, tokenCall, register, oauthConnect, INIT }
}
