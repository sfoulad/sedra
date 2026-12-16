/**
 * Customer session in the browser (D15, owner decision 2026-12-02): 30 days rolling, 90 days maximum. Pure, unit-tested.
 * - The cookies (`fos_ct` on a store, `sedra_ct` on the central account) last 30 days and are renewed (re-set) whenever the session is
 *   used more than a day after its token was minted, by asking Core for a refreshed token (POST /auth/token/refresh). Core keeps the
 *   real sign-in time (`auth_time`) and refuses a refresh 90 days after it (401 session_expired); the cookie is then dropped.
 * - Nothing here decides who the customer is: the token is only decoded to know its age, never trusted for authorization.
 */
export const SESSION_COOKIE_S = 60 * 60 * 24 * 30
export const SESSION_MAX_S = 60 * 60 * 24 * 90
/** A token older than this is refreshed on use (the cookie then lasts another 30 days). */
export const ROLL_AFTER_S = 60 * 60 * 24

export type SessionState = "fresh" | "roll" | "over"

/** The unverified claims of a JWT (age only), or null for anything that is not one. */
export function tokenClaims(token: string | undefined | null): { iat?: number; exp?: number; auth_time?: number } | null {
  const part = String(token ?? "").split(".")[1]
  if (!part) return null
  try {
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="))
    const c = JSON.parse(json)
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
    return { iat: n(c.iat), exp: n(c.exp), auth_time: n(c.auth_time) }
  } catch { return null }
}

/** Tokens minted with the v2 session policy last about 30 days; earlier ones about a day. Only v2 tokens get the 30 day cookie and rolling. */
const V2_LIFETIME_S = 60 * 60 * 24 * 20
export const isV2Token = (token: string | undefined | null) => { const c = tokenClaims(token); return !!c && c.iat !== undefined && c.exp !== undefined && c.exp - c.iat >= V2_LIFETIME_S }
/** The cookie lifetime for a freshly minted token: 30 days for a v2 token, the earlier 14 days otherwise (flag off: unchanged). */
export const cookieMaxAge = (token: string | undefined | null) => (isV2Token(token) ? SESSION_COOKIE_S : 60 * 60 * 24 * 14)

/** over: the token expired or its 90 days are used up; roll: older than a day, renew it; fresh: leave it. */
export function sessionState(token: string | undefined | null, nowS = Math.floor(Date.now() / 1000)): SessionState {
  const c = tokenClaims(token)
  if (!c) return "fresh" // not a Sedra token we can read: Core decides (a 401 clears the cookie)
  if (!isV2Token(token)) return "fresh" // flag off: no rolling, nothing changes
  if ((c.exp !== undefined && c.exp <= nowS) || (c.auth_time !== undefined && c.auth_time + SESSION_MAX_S <= nowS)) return "over"
  return c.iat !== undefined && nowS - c.iat > ROLL_AFTER_S ? "roll" : "fresh"
}

/**
 * Renews a session token when due. `refresh` asks Core for a new token. Returns the token to keep (the same one when nothing is due or
 * Core could not refresh yet) or null when the session is over (the caller clears the cookie).
 */
export async function rollSession(token: string, refresh: () => Promise<string | null>, nowS?: number): Promise<string | null> {
  const s = sessionState(token, nowS)
  if (s === "over") return null
  if (s === "fresh") return token
  try { return (await refresh()) ?? token } catch (e: any) { return e?.status === 401 ? null : token }
}

/** The central account's "signed out at" marker (sedra.one, Path=/): every store at sedra.one/<address> receives it. */
export const SIGNED_OUT_COOKIE = "sedra_so"

/**
 * Whether a store session token predates a central sign-out at `signedOutAt` (unix seconds). The session's sign-in time is `auth_time`,
 * which Core keeps through refreshes (so a rolled token cannot outlive the marker), else `iat`. Fails closed: with a marker present, a
 * token that cannot be read or carries no time counts as signed out. No marker (or an unreadable one): nothing changes.
 */
export function supersededBySignOut(token: string | undefined | null, signedOutAt: string | undefined | null): boolean {
  if (!token || !signedOutAt || !/^\d{9,11}$/.test(signedOutAt)) return false
  const c = tokenClaims(token)
  const at = c?.auth_time ?? c?.iat
  return at === undefined || at < Number(signedOutAt)
}
