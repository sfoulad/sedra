import { customerAuthV2 } from "./customer-auth-v2"
import { FouladError } from "./errors"

/**
 * Customer session lifetime (D15, owner decision 2026-12-02): 30 days rolling, 90 days maximum.
 * - Rolling: every sign-in and every refresh mints a token valid for 30 days.
 * - Maximum: no token outlives 90 days after the real sign-in (`auth_time`, which a refresh and the store handoff
 *   keep unchanged), and a token whose 90 days are over cannot be refreshed: the person signs in again.
 * Only with SEDRA_CUSTOMER_AUTH_V2=1; with the flag off the lifetime stays Medusa's `http.jwtExpiresIn`.
 */
export const SESSION_ROLLING_DAYS = 30
export const SESSION_MAX_DAYS = 90
const DAY_S = 86_400

/**
 * Seconds a token minted `now` is valid, for a sign-in at `authTime` (both in seconds): 30 days, cut to the 90 day
 * limit. Null when the flag is off (the caller keeps Medusa's configured lifetime). 0 means the limit is over.
 */
export function customerSessionTtl(authTime: number, now = Math.floor(Date.now() / 1000), env: Record<string, string | undefined> = process.env): number | null {
  if (!customerAuthV2(env)) return null
  const left = authTime + SESSION_MAX_DAYS * DAY_S - now
  return Math.max(0, Math.min(SESSION_ROLLING_DAYS * DAY_S, left))
}

/** Refresh is refused once the 90 day maximum is over (flag on): 401 session_expired. */
export function assertSessionRefreshable(authTime: number, now = Math.floor(Date.now() / 1000), env: Record<string, string | undefined> = process.env) {
  if (customerSessionTtl(authTime, now, env) === 0) {
    throw new FouladError("unauthenticated", "Your session has expired. Please sign in again.", { reason: "session_expired", max_days: SESSION_MAX_DAYS }, {
      en: "Your session has ended. Please sign in again.", ar: "انتهت جلستك. يرجى تسجيل الدخول مرة أخرى.",
    })
  }
}

/** The `expiresIn` to sign with: the v2 session lifetime, else the configured one. */
export function jwtExpiresIn(configured: unknown, authTime: number, now?: number) {
  return customerSessionTtl(authTime, now) ?? configured
}
