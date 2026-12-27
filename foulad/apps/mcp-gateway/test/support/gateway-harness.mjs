/**
 * Offline harness for the security regression tests (test/chatgpt-*.test.mjs). It bundles the REAL Worker entry
 * (src/index.ts: routing, capacity gate, token gate, OAuth library, authorize pages, session binding) with esbuild and
 * replaces only what cannot run outside the Workers runtime:
 *   - `cloudflare:workers` (stand-in base classes),
 *   - `agents/mcp` (the MCP session library): McpAgent.serve() returns a recording stub, so tests see exactly which
 *     requests passed authentication and with which props,
 * and supplies in-memory KV, a Durable Object namespace running the real AuthzClaim class, a rate limiter that
 * enforces its limits, and a stubbed Sedra Core (global fetch). No network, no secrets, no model calls.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const gw = path.join(here, "../..")
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatgpt-sec-"))

const stubs = {
  name: "stubs",
  setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" }))
    b.onResolve({ filter: /^agents\/mcp$/ }, () => ({ path: "agents-mcp", namespace: "stub" }))
    b.onLoad({ filter: /^cloudflare:workers$/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}; export class DurableObject {}", loader: "js" }))
    b.onLoad({ filter: /^agents-mcp$/, namespace: "stub" }, () => ({
      loader: "js",
      contents: `
        export const reached = (globalThis.__reached = [])
        export class McpAgent {
          static serve(p) {
            return { async fetch(req, env, ctx) {
              const body = req.method === "POST" ? await req.clone().json().catch(() => null) : null
              const ids = Array.isArray(body) ? body : [body]
              reached.push({ path: p, method: req.method, rpc: ids.map((m) => m?.method), headers: Object.fromEntries(req.headers), startProps: ctx.props })
              const h = { "content-type": "application/json" }
              if (ids.some((m) => m?.method === "initialize")) h["mcp-session-id"] = [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, "0")).join("")
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { status: 200, headers: h })
            } }
          }
        }`,
    }))
  },
}
await build({
  entryPoints: [path.join(gw, "src/index.ts")], bundle: true, format: "esm", platform: "node", mainFields: ["module", "main"], plugins: [stubs], logLevel: "silent",
  outfile: path.join(dir, "index.mjs"), banner: { js: 'import {createRequire as __cr} from "node:module"; const require = __cr(import.meta.url);' },
})
for (const m of ["security", "authorize", "pages", "tools", "session-binding", "bearer-check"]) {
  await build({ entryPoints: [path.join(gw, `src/${m}.ts`)], bundle: true, format: "esm", platform: "node", mainFields: ["module", "main"], plugins: [stubs], logLevel: "silent", outfile: path.join(dir, `${m}.mjs`) })
}
// Enables the OAuth library's Client ID Metadata Document support, as the `global_fetch_strictly_public` flag does in the Worker.
globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } }
const load = (f) => import(pathToFileURL(path.join(dir, f)).href)
export const worker = (await load("index.mjs")).default
export const { AuthzClaim } = await load("index.mjs")
export const security = await load("security.mjs")
export const authorize = await load("authorize.mjs")
export const tools = await load("tools.mjs")
export const sessionBinding = await load("session-binding.mjs")

export const ORIGIN = "https://mcp.sedra.one"
export const MCP = `${ORIGIN}/mcp`
export const KEY = "k".repeat(40)
export const SHARED = "g".repeat(40)
export const CALLBACK = "http://127.0.0.1:43123/callback"
export const b64u = (b) => Buffer.from(b).toString("base64url")
export const pkce = () => { const verifier = randomBytes(32).toString("base64url"); return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") } }

export function kv() {
  const m = new Map()
  return { m, get: async (k, o) => { const v = m.get(k) ?? null; return v !== null && (o === "json" || o?.type === "json") ? JSON.parse(v) : v }, put: async (k, v) => { m.set(k, String(v)) }, delete: async (k) => { m.delete(k) },
    list: async ({ prefix = "" } = {}) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true }) }
}
export function limiter(limit) {
  const w = new Map()
  return { limit: async ({ key }) => { const k = `${Math.floor(Date.now() / 60_000)}:${key}`; w.set(k, (w.get(k) ?? 0) + 1); return { success: w.get(k) <= limit } } }
}
function claimNamespace(envRef) {
  const objects = new Map()
  return {
    idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) {
        const data = new Map()
        const storage = { get: async (k) => data.get(k), put: async (k, v) => { data.set(k, v) }, delete: async (k) => { for (const x of [].concat(k)) data.delete(x) }, deleteAll: async () => data.clear(),
          list: async ({ prefix = "" } = {}) => new Map([...data].filter(([k]) => k.startsWith(prefix))), setAlarm: async () => {} }
        objects.set(id, { obj: new AuthzClaim({ storage }, envRef()), queue: Promise.resolve() })
      }
      const o = objects.get(id)
      return { fetch: (u, init) => { const run = o.queue.then(() => o.obj.fetch(new Request(u, init))); o.queue = run.catch(() => {}); return run } }
    },
  }
}
/** In-memory session object namespace implementing the binding RPC of FouladMCP. */
function sessionNamespace() {
  const o = new Map()
  return { idFromName: (n) => n, get: (id) => ({
    sedraBindCredential: async (h) => { if (o.has(id)) return o.get(id) === h; o.set(id, h); return true },
    sedraCredentialMatches: async (h) => o.get(id) === h,
  }) }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
export const connectionId = () => `apic_${[...randomBytes(26)].map((b) => CROCKFORD[b % 32]).join("")}`

/** A fake Sedra Core. `connections` maps an API credential to its state; tests flip `status` to revoke. */
export function fakeCore() {
  const core = { calls: [], connections: new Map(), reachable: true, activate: 200 }
  core.add = (token, o = {}) => core.connections.set(token, { status: "active", id: connectionId(), ...o })
  core.handler = async (url, init) => {
    const u = new URL(String(url)), h = new Headers(init?.headers ?? {})
    core.calls.push({ path: u.pathname, auth: h.get("authorization"), headers: h, body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null })
    if (!core.reachable) throw new Error("unreachable")
    const tok = (h.get("authorization") ?? "").replace(/^Bearer /, "")
    const c = core.connections.get(tok)
    if (u.pathname === "/sedra/agent/capabilities") return c && c.status === "active" ? Response.json({ actor: { id: c.id, name: "QA", scopes: [], memberships: {} }, capabilities: [] }) : Response.json({ ok: false, status: "error", error: { code: "unauthorized", message: "revoked" } }, { status: 401 })
    if (u.pathname === "/sedra/agent/connect/activate") return Response.json({}, { status: core.activate })
    return Response.json({})
  }
  return core
}

export function makeEnv(o = {}) {
  const e = { OAUTH_KV: kv(), MCP_OBJECT: sessionNamespace(), FOULAD_API_URL: "https://api.sedra.test", PUBLIC_URL: ORIGIN, SESSION_ENCRYPTION_KEY: KEY, MCP_GATEWAY_SHARED_SECRET: SHARED,
    ANON_DAILY_PER_IP: "100000", ANON_DAILY_BUDGET: "100000", RATE_LIMITER: limiter(120), AUTH_RATE_LIMITER: limiter(10), LOG_SAMPLE_RATE: "0", USAGE_DAILY_DO_ALLOWANCE: "100000000", USAGE_DAILY_KV_READ_ALLOWANCE: "100000000", USAGE_DAILY_KV_WRITE_ALLOWANCE: "100000000", ...o }
  e.AUTHZ_CLAIM = claimNamespace(() => e)
  return e
}
const ctx = { waitUntil() {}, passThroughOnException() {} }
export const call = (env, req) => worker.fetch(req, env, ctx)

/**
 * Registers a public client (DCR, as ChatGPT does), then drives /authorize for it and returns what a test needs.
 * Approval itself is done through the library API (the consent UI is covered by consent-*.test.mjs): `approve`.
 */
export async function register(env, meta = {}) {
  const r = await call(env, new Request(`${ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "QA client", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], ...meta }) }))
  return { status: r.status, body: await r.json().catch(() => null) }
}
export const authorizeUrl = (o) => `${ORIGIN}/authorize?${new URLSearchParams({ response_type: "code", redirect_uri: CALLBACK, code_challenge_method: "S256", state: "st", scope: "sedra", resource: MCP, ...o })}`
export const tokenReq = (f) => new Request(`${ORIGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.5" }, body: new URLSearchParams(f) })

export const reached = () => globalThis.__reached

/** A Sedra developer credential in the shape the gateway accepts (sdr_ai_<12 hex>_<43 chars>). */
export const credential = () => `sdr_ai_${randomBytes(6).toString("hex")}_${randomBytes(33).toString("base64url").slice(0, 43)}`

/** Full authorization through the credential form (the consent UI has its own tests). Returns tokens and ids. */
export async function grant(env, core, o = {}) {
  const cred = o.credential ?? credential()
  if (!core.connections.has(cred)) core.add(cred)
  const reg = o.client ?? (await register(env, o.meta)).body
  const { verifier, challenge } = o.pkce ?? pkce()
  const page = await call(env, new Request(authorizeUrl({ client_id: reg.client_id, code_challenge: challenge, ...(o.query ?? {}) })))
  const html = await page.text()
  const s = /name="s" value="([^"]+)"/.exec(html)?.[1], csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
  if (!s) return { page, html, reg }
  const post = await call(env, new Request(`${ORIGIN}/authorize/code`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: new URLSearchParams({ s, csrf, token: cred }) }))
  const loc = post.headers.get("location")
  const code = loc ? new URL(loc).searchParams.get("code") : null
  return { page, html, s, csrf, post, loc, code, reg, verifier, cred }
}
export async function exchange(env, g, extra = {}) {
  const f = { grant_type: "authorization_code", code: g.code, redirect_uri: CALLBACK, client_id: g.reg.client_id, code_verifier: g.verifier, resource: MCP, ...extra }
  for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k]
  const r = await call(env, tokenReq(f))
  return { status: r.status, body: await r.json().catch(() => null) }
}
export const refresh = async (env, clientId, rt, extra = {}) => { const r = await call(env, tokenReq({ grant_type: "refresh_token", refresh_token: rt, client_id: clientId, ...extra })); return { status: r.status, body: await r.json().catch(() => null) } }
export const mcpCall = (env, token, body, h = {}, path = "/mcp") => call(env, new Request(ORIGIN + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "203.0.113.7", ...h }, body: JSON.stringify(body) }))
export const rpc = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params })
