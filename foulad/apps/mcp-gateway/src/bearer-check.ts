import { legacyRegistry } from "./claim"
import { userIdKind } from "./grant-id"
import { config, ipHash, tokenCheckEvent, type CheckKind } from "./monitor"
import { connectionOf, OAUTH_TOKEN } from "./token-format"
import { refreshGuard } from "./refresh-rotation"
import type { Env } from "./index"

/**
 * Token validation and abuse controls, run BEFORE any Durable Object or KV lookup of an OAuth token, authorization
 * code or refresh token (foulad/docs/security-standards.md). In order:
 *  1. Shape: exactly what the gateway issues (token-format.ts). Otherwise refused, no lookup.
 *  2. Authentic connection: a signed userId whose HMAC tag verifies (grants from this release on), or a bare
 *     connection id listed in the registry of grants that existed before (legacy). A forged tag or an unlisted bare
 *     id is refused, no lookup; rotating connection ids therefore costs the attacker nothing and us nothing.
 *  3. Known connections are limited per connection only, with the existing rate-limit bindings:
 *       MCP requests   RATE_LIMITER       key bearer:<connection>  120 / 60 s (the per-actor tool-call budget)
 *       /token          AUTH_RATE_LIMITER  key token:<connection>    10 / 60 s (one refresh an hour is normal)
 *     No per-IP limit applies to them: assistants send many people's requests from shared addresses.
 *     Lookups that find nothing (a made-up grant under a real connection id, e.g. a known legacy id) are limited per
 *     connection: each miss consumes AUTH_RATE_LIMITER key miss:<connection> (10 / 60 s); once over, this isolate
 *     refuses that connection's not-yet-seen grants before any lookup for 60 s, while grants it has seen answer (the
 *     real client's tokens) go on as before. Isolate memory holds that state because a Workers rate limiter cannot be
 *     read without consuming it.
 *  4. Only if the legacy registry cannot be read is a bare id "unknown": then it is looked up only within
 *     AUTH_RATE_LIMITER key unknown:ip:<ip hash> (10 / 60 s) and key unknown:global (10 / 60 s per location). Known
 *     connections never reach this step.
 */
type Limiter = { limit(o: { key: string }): Promise<{ success: boolean }> }
export type Gate = { ok: true; connection: string; grant: string } | { ok: false; reason: "malformed" | "forged" | "unknown_legacy" } | { ok: false; reason: "throttled"; kind: CheckKind }

let legacy: { ids: Set<string>; fetchedAt: number } | null = null
/** Grants whose tokens were found recently (isolate memory), and connections over their miss budget. */
const seen = new Map<string, number>()
const missBlocked = new Map<string, number>()
const SEEN_MS = 3600_000, SEEN_MAX = 10_000, MISS_BLOCK_MS = 60_000
/** Tests only. */
export const _resetLegacy = () => { legacy = null; seen.clear(); missBlocked.clear() }

/** A lookup found this grant's token: its later requests skip the miss check. */
export function grantSeen(connection: string, grant: string) {
  if (seen.size >= SEEN_MAX) seen.delete(seen.keys().next().value!)
  seen.set(`${connection}:${grant}`, Date.now() + SEEN_MS)
}
const recentlySeen = (connection: string, grant: string) => (seen.get(`${connection}:${grant}`) ?? 0) > Date.now()
/** A lookup for this connection found nothing: consumes its miss budget; over it, unseen grants are refused first. */
export async function recordMiss(env: Env, connection: string) {
  if (!(await within(env.AUTH_RATE_LIMITER, `miss:${connection}`))) missBlocked.set(connection, Date.now() + MISS_BLOCK_MS)
}

/** True/false from the registry; null when it cannot be read. */
async function legacyListed(env: Env, connection: string): Promise<boolean | null> {
  const cfg = config(env)
  if (!legacy || Date.now() - legacy.fetchedAt > cfg.legacyRefreshMs) {
    try {
      const r = await legacyRegistry(env.AUTHZ_CLAIM, cfg.legacyMaxAgeMs)
      legacy = { ids: new Set(r.ids), fetchedAt: Date.now() }
    } catch {
      if (!legacy) return null
    }
  }
  return legacy.ids.has(connection)
}

async function within(l: Limiter | undefined, key: string) {
  return !l || (await l.limit({ key })).success
}

/** Steps 1 to 4 for one credential (`where`: "mcp" bearer validation or "token" endpoint). */
export async function gate(env: Env, request: Request | undefined, credential: string, where: "mcp" | "token"): Promise<Gate> {
  const m = OAUTH_TOKEN.exec(credential)
  if (!m) return { ok: false, reason: "malformed" }
  const userId = m[1], grant = m[2], connection = connectionOf(userId)
  const kind = await userIdKind(env.SESSION_ENCRYPTION_KEY, userId)
  if (kind === "forged") return { ok: false, reason: "forged" }
  if (kind === "legacy") {
    const listed = await legacyListed(env, connection)
    if (listed === false) return { ok: false, reason: "unknown_legacy" }
    if (listed === null) {
      const ip = await ipHash(env, request?.headers.get("cf-connecting-ip"))
      if (!(await within(env.AUTH_RATE_LIMITER, `unknown:ip:${ip}`))) return { ok: false, reason: "throttled", kind: "throttled_unknown_ip" }
      if (!(await within(env.AUTH_RATE_LIMITER, "unknown:global"))) return { ok: false, reason: "throttled", kind: "throttled_unknown_global" }
    }
  }
  if (where === "mcp" && (missBlocked.get(connection) ?? 0) > Date.now() && !recentlySeen(connection, grant)) return { ok: false, reason: "throttled", kind: "throttled_miss" }
  const limited = where === "mcp" ? !(await within(env.RATE_LIMITER, `bearer:${connection}`)) : !(await within(env.AUTH_RATE_LIMITER, `token:${connection}`))
  if (limited) return { ok: false, reason: "throttled", kind: where === "mcp" ? "throttled_connection" : "throttled_token_endpoint" }
  return { ok: true, connection, grant }
}

/** Logs the outcome of a gate (monitor.ts). */
export async function logGate(env: Env, request: Request | undefined, g: Gate) {
  const kind: CheckKind = g.ok ? "ok" : g.reason === "throttled" ? g.kind : g.reason
  await tokenCheckEvent(env, kind, { request, connection: g.ok ? g.connection : null })
}

const oauthError = (status: number, error: string, description: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error, error_description: description }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", ...extra } })

/**
 * The token endpoint's gate, before the OAuth library: the code (authorization_code), refresh token (refresh_token)
 * or token (RFC 7009 revocation) must pass `gate`. Refused: invalid_grant (400) for a code or refresh token, 200 for a
 * revocation (RFC 7009 2.2: an invalid token is not an error), 429 when throttled. Null: let the library handle it.
 */
export async function tokenEndpointGate(env: Env, request: Request): Promise<Response | null> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/token") return null
  const form = await request.clone().formData().catch(() => null)
  if (!form) return null
  const grantType = String(form.get("grant_type") ?? "")
  const credential = grantType === "authorization_code" ? form.get("code") : grantType === "refresh_token" ? form.get("refresh_token") : !grantType ? form.get("token") : null
  if (typeof credential !== "string" || !credential) return null
  const g = await gate(env, request, credential, "token")
  await logGate(env, request, g)
  // Refresh tokens: reuse detection and single-use rotation (refresh-rotation.ts), after the structural gate.
  if (g.ok) return grantType === "refresh_token" ? refreshGuard(env, request, form, credential) : null
  if (g.reason === "throttled") return oauthError(429, "temporarily_unavailable", "Too many requests; try again shortly", { "retry-after": "60" })
  if (!grantType) return new Response("", { status: 200, headers: { "cache-control": "no-store" } })
  // A bare connection id the registry does not list yet (a grant created by an older version during a rollback, not
  // yet in the registry): temporary, so a real client keeps its refresh token and retries after the next rebuild.
  if (g.reason === "unknown_legacy") return oauthError(503, "temporarily_unavailable", "Try again shortly", { "retry-after": "300" })
  return oauthError(400, "invalid_grant", grantType === "authorization_code" ? "Invalid authorization code" : "Invalid refresh token")
}
