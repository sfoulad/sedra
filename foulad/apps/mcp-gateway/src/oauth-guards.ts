/**
 * Hardening in front of the OAuth provider library (workers-oauth-provider 1.4.0), which the gateway cannot patch:
 *  - MCP-SEC-05/07: dynamic client registration is size-bounded and refuses wildcard redirect URIs.
 *  - MCP-SEC-02: the two anonymous endpoints that write KV (POST /register, GET /authorize) get a per-IP rate limit.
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

export type Limiter = { limit(o: { key: string }): Promise<{ success: boolean }> } | undefined

/**
 * Returns a refusal for POST /register that is too large, malformed in the ways above, or over the per-IP limit; null to
 * let the library handle it. The limiter is optional (absent locally and in tests): without it only the size checks run.
 */
export async function registerGuard(request: Request, limiter: Limiter): Promise<Response | null> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/register") return null
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
  if (limiter && !(await limiter.limit({ key: `register:${ip}` })).success) return json(429, "temporarily_unavailable", "Too many registrations; try again shortly", { "retry-after": "60" })
  const length = Number(request.headers.get("content-length") ?? "0")
  if (length > DCR_LIMITS.bodyBytes) return json(400, "invalid_client_metadata", "Registration request is too large")
  const text = await request.clone().text().catch(() => "")
  if (new TextEncoder().encode(text).length > DCR_LIMITS.bodyBytes) return json(400, "invalid_client_metadata", "Registration request is too large")
  let body: unknown
  try { body = JSON.parse(text) } catch { return null }
  const problem = dcrProblem(body)
  return problem ? json(400, problem.includes("redirect") ? "invalid_redirect_uri" : "invalid_client_metadata", problem) : null
}

/** Per-IP limit on GET /authorize (each one stores the pending authorization). Null: allowed. */
export async function authorizeGuard(request: Request, limiter: Limiter): Promise<Response | null> {
  if (!limiter || request.method !== "GET" || new URL(request.url).pathname !== "/authorize") return null
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
  return (await limiter.limit({ key: `authorize:${ip}` })).success ? null : json(429, "temporarily_unavailable", "Too many sign-in attempts; try again shortly", { "retry-after": "60" })
}

/** The scopes this server issues: a requested scope outside this set is dropped, never echoed into the token (MCP-SEC-03). */
export const SUPPORTED_SCOPES = ["sedra"] as const
export const grantableScopes = (requested: readonly string[] | undefined) => {
  const ok = (requested ?? []).filter((s) => (SUPPORTED_SCOPES as readonly string[]).includes(s))
  return ok.length ? [...new Set(ok)] : ["sedra"]
}

/**
 * Daily budget for the anonymous endpoints that write KV (each POST /register and each GET /authorize stores a record).
 * The per-IP limiter alone allows 30 a minute from one address, far over the 1,000 a day free KV write allowance, so the
 * anonymous flow also has its own budget: past it, new registrations and authorizations are refused with 503 until the
 * next UTC day, while open sessions, refreshes and every authenticated request are untouched (they never pass here).
 * The budget is counted per isolate (no extra Durable Object request per call), so the total across isolates is at most
 * budget x isolates; ANON_DAILY_BUDGET (default 150) is a vars override. A global count needs the usage object to
 * return anonymous totals (follow-up).
 */
const anon = { day: "", n: 0 }
export function anonBudgetRefusal(request: Request, env: { ANON_DAILY_BUDGET?: string }, now = Date.now()): Response | null {
  const path = new URL(request.url).pathname
  const starts = (request.method === "POST" && path === "/register") || (request.method === "GET" && path === "/authorize")
  if (!starts) return null
  const day = new Date(now).toISOString().slice(0, 10)
  if (anon.day !== day) { anon.day = day; anon.n = 0 }
  const budget = Number(env.ANON_DAILY_BUDGET ?? "150")
  if (++anon.n > (Number.isFinite(budget) && budget > 0 ? budget : 150)) return json(503, "temporarily_unavailable", "Sedra is at capacity for new connections today. Try again later.", { "retry-after": "3600" })
  return null
}
export const resetAnonBudget = () => { anon.day = ""; anon.n = 0 }
