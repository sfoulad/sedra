/**
 * Hardening in front of the OAuth provider library (workers-oauth-provider 1.4.0), which the gateway cannot patch:
 *  - MCP-SEC-05/07: dynamic client registration is size-bounded and refuses wildcard redirect URIs.
 *  - MCP-SEC-02: the two anonymous endpoints that write KV (POST /register, GET /authorize) get a per-client rate limit and
 *    a daily budget (see "Anonymous budget" below for the model and its failure modes).
 * Nothing here widens access: it only refuses earlier. Pure helpers are unit-tested (test/oauth-guards.test.mjs).
 */

export const DCR_LIMITS = { bodyBytes: 16 * 1024, redirectUris: 10, redirectUriChars: 512, nameChars: 100, otherChars: 2048 } as const

/** Why a registration body is refused, or null. A body that is not a JSON object is left to the library to refuse. */
export function dcrProblem(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  const uris = b.redirect_uris
  if (Array.isArray(uris)) {
    if (uris.length > DCR_LIMITS.redirectUris) return `at most ${DCR_LIMITS.redirectUris} redirect URIs`
    for (const u of uris) {
      if (typeof u !== "string") return "redirect URIs must be strings"
      if (u.length > DCR_LIMITS.redirectUriChars) return `a redirect URI is longer than ${DCR_LIMITS.redirectUriChars} characters`
      if (u.includes("*")) return "wildcard redirect URIs are not allowed"
    }
  }
  if (typeof b.client_name === "string" && b.client_name.length > DCR_LIMITS.nameChars) return `client_name is longer than ${DCR_LIMITS.nameChars} characters`
  for (const [k, v] of Object.entries(b)) {
    if (k !== "client_name" && typeof v === "string" && v.length > DCR_LIMITS.otherChars) return `${k} is too long`
  }
  return null
}

const json = (status: number, error: string, description: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error, error_description: description }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } })

/** The OAuth library's CORS treatment (withCorsHeaders in workers-oauth-provider): reflect Origin, expose Retry-After. */
export function withCors(response: Response, request: Request): Response {
  const origin = request.headers.get("origin")
  if (!origin) return response
  const h = new Headers(response.headers)
  const set = (k: string, v: string) => { if (!h.has(k)) h.set(k, v) }
  set("access-control-allow-origin", origin)
  set("access-control-allow-methods", "*")
  set("access-control-allow-headers", "Authorization, *")
  set("access-control-max-age", "86400")
  h.append("vary", "Origin")
  h.append("access-control-expose-headers", "WWW-Authenticate")
  h.append("access-control-expose-headers", "Retry-After")
  return new Response(response.body, { status: response.status, headers: h })
}

export type Limiter = { limit(o: { key: string }): Promise<{ success: boolean }> } | undefined

/**
 * The key a client is limited and budgeted under: the exact IPv4 address, or the /64 of an IPv6 address (one subscriber
 * normally holds a whole /64, so per-address keys would let one machine mint unlimited identities). IPv4-mapped IPv6
 * (::ffff:a.b.c.d) is keyed as that IPv4. A value that is not an IP is used as given ("unknown" when absent).
 */
export function clientKey(ip: string | null | undefined): string {
  const raw = (ip ?? "").trim().toLowerCase()
  if (!raw) return "unknown"
  if (!raw.includes(":")) return raw
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw)
  if (mapped) return mapped[1]
  let addr = raw.replace(/%.*$/, "")
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr)
  if (v4) addr = addr.slice(0, -v4[1].length) + "0:0"
  const halves = addr.split("::")
  if (halves.length > 2) return raw
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - left.length - right.length
  if (halves.length === 1 ? left.length !== 8 : missing < 1) return raw
  const groups = halves.length === 1 ? left : [...left, ...Array(missing).fill("0"), ...right]
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return raw
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`
}
const ipOf = (request: Request) => clientKey(request.headers.get("cf-connecting-ip"))

/**
 * Reads a request body of at most `max` bytes. Returns null when it is larger: refused from Content-Length alone when that
 * says so, and otherwise while streaming, counting real bytes (a missing or lying Content-Length changes nothing), so at most
 * `max` bytes plus one chunk are ever held. The stream is cancelled at the limit; nothing past it is read.
 */
export async function readBounded(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length") ?? "0")
  if (declared > max) { await request.body?.cancel().catch(() => {}); return null }
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > max) { await reader.cancel().catch(() => {}); return null }
      chunks.push(value)
    }
  } catch { return new Uint8Array(0) }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.byteLength }
  return out
}

export type RegisterOutcome = { refusal: Response } | { request: Request }

/**
 * Guard for POST /register, in this order, cheapest and least trusting first:
 *  1. per-client rate limit (so refused traffic stops here and spends nothing below);
 *  2. bounded streamed body read (16 KiB), then size and metadata validation;
 *  3. only a request that passed 1 and 2 is charged to the anonymous budget (anonBudgetCharge).
 * Returns the request to hand to the library (its body was consumed here, so it is rebuilt from the bytes read), or a
 * refusal that carries the library's CORS headers. Other requests are returned unchanged. The limiter is optional
 * (absent locally and in tests): without it only the size checks and the budget run.
 */
export async function registerGuard(request: Request, limiter: Limiter, env: BudgetEnv = {}, now = Date.now()): Promise<RegisterOutcome> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/register") return { request }
  const refuse = (r: Response): RegisterOutcome => ({ refusal: withCors(r, request) })
  const key = ipOf(request)
  if (limiter && !(await limiter.limit({ key: `register:${key}` })).success) return refuse(json(429, "temporarily_unavailable", "Too many registrations; try again shortly", { "retry-after": "60" }))
  const bytes = await readBounded(request, DCR_LIMITS.bodyBytes)
  if (!bytes) return refuse(json(400, "invalid_client_metadata", "Registration request is too large"))
  let body: unknown
  try { body = JSON.parse(new TextDecoder().decode(bytes)) } catch { body = undefined }
  const problem = dcrProblem(body)
  if (problem) return refuse(json(400, problem.includes("redirect") ? "invalid_redirect_uri" : "invalid_client_metadata", problem))
  // Only a body that is a JSON object can become a registration; anything else is the library's to refuse and writes nothing.
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const over = anonBudgetCharge(key, env, now)
    if (over) return refuse(over)
  }
  return { request: new Request(request, { body: bytes }) }
}

/** Per-client limit on GET /authorize (runs first). Null: allowed. The budget is charged later, once the request validated. */
export async function authorizeGuard(request: Request, limiter: Limiter): Promise<Response | null> {
  if (!limiter || request.method !== "GET" || new URL(request.url).pathname !== "/authorize") return null
  return (await limiter.limit({ key: `authorize:${ipOf(request)}` })).success ? null : withCors(json(429, "temporarily_unavailable", "Too many sign-in attempts; try again shortly", { "retry-after": "60" }), request)
}

/** The scopes this server issues: a requested scope outside this set is dropped, never echoed into the token (MCP-SEC-03). */
export const SUPPORTED_SCOPES = ["sedra"] as const
export const grantableScopes = (requested: readonly string[] | undefined) => {
  const ok = (requested ?? []).filter((s) => (SUPPORTED_SCOPES as readonly string[]).includes(s))
  return ok.length ? [...new Set(ok)] : ["sedra"]
}

/*
 * Anonymous budget (MCP-SEC-02). The anonymous starts that write KV (a registration, an authorization page) have a daily
 * budget, because the per-client limiter alone allows 30 a minute from one address, far over the free KV write allowance
 * (1,000 a day; one /authorize can cost about 3 writes: the authorization record, the login binding, a session).
 *
 * Model:
 *  - Order: per-client limiter first; the budget is charged only by a request that passed it AND validated (registration:
 *    size and metadata checks; authorization: the library's parse, the redirect policy). Rate-limited, oversized,
 *    malformed or invalid traffic never spends budget, so it cannot lock anyone out through it.
 *  - Two counters per UTC day: a share per client key (exact IPv4 or IPv6 /64; ANON_DAILY_PER_IP, default 10) and a total
 *    (ANON_DAILY_BUDGET, default 150). A client past its share is refused 429 and the total is untouched, so one address
 *    can consume at most its share of the total, never all of it.
 *  - Per isolate: counts live in memory (no extra Durable Object or KV call per request), so the real total across isolates
 *    is at most budget x isolates, and a recycled isolate starts the day over. It is a brake, not an exact ledger.
 *  - Failure modes: (1) an attacker that sends VALID starts from many distinct IPv4 addresses or IPv6 /64s can still spend
 *    the total, after which new connections get 503 until UTC midnight or an isolate recycle; open sessions, refreshes
 *    and authenticated traffic never pass here. That needs real address diversity (the Cloudflare edge sees the true
 *    client address), is bounded by the free KV allowance either way, and is the same exposure the allowance itself has;
 *    the monitor (monitor.ts) alerts on KV writes. (2) The per-client table holds at most MAX_KEYS entries; past that the
 *    oldest key is forgotten, which only ever gives a client a fresh share. (3) An honest client behind a shared NAT
 *    shares that address's share of 10 a day.
 *  - Monitoring: anonymous work counts toward alerts but never toward the hard stop (monitor.ts).
 */
export type BudgetEnv = { ANON_DAILY_BUDGET?: string; ANON_DAILY_PER_IP?: string }
const MAX_KEYS = 5000
const anon = { day: "", total: 0, perKey: new Map<string, number>() }
const positive = (v: string | undefined, fallback: number) => { const n = Number(v ?? ""); return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback }

/** Charges one validated anonymous start to `key` and the day total; a refusal if either is spent, else null. */
export function anonBudgetCharge(key: string, env: BudgetEnv, now = Date.now()): Response | null {
  const day = new Date(now).toISOString().slice(0, 10)
  if (anon.day !== day) { anon.day = day; anon.total = 0; anon.perKey.clear() }
  const used = anon.perKey.get(key) ?? 0
  if (used >= positive(env.ANON_DAILY_PER_IP, 10)) {
    const toMidnight = Math.max(60, Math.ceil((Date.parse(`${day}T00:00:00Z`) + 86_400_000 - now) / 1000))
    return json(429, "temporarily_unavailable", "Too many new connections from this network today. Try again tomorrow.", { "retry-after": String(toMidnight) })
  }
  if (anon.total >= positive(env.ANON_DAILY_BUDGET, 150)) return json(503, "temporarily_unavailable", "Sedra is at capacity for new connections today. Try again later.", { "retry-after": "3600" })
  anon.total++
  anon.perKey.delete(key)
  anon.perKey.set(key, used + 1)
  if (anon.perKey.size > MAX_KEYS) anon.perKey.delete(anon.perKey.keys().next().value as string)
  return null
}

/** The /authorize charge: call after the request validated, before anything is stored. Null: allowed. */
export const authorizeBudget = (request: Request, env: BudgetEnv, now = Date.now()) => {
  const r = anonBudgetCharge(ipOf(request), env, now)
  return r ? withCors(r, request) : null
}
export const resetAnonBudget = () => { anon.day = ""; anon.total = 0; anon.perKey.clear() }
