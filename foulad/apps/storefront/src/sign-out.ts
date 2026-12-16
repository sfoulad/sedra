/**
 * Server-side sign-out (owner decision 2026-12-03, R3). Clearing cookies only forgets a token in one browser; a copied token stays valid
 * until it expires. Core keeps a per-customer "sessions valid after" marker, so on every sign-out (the hub, a store at sedra.one/<address>
 * and a store on its own domain alike) the Worker first asks Core to end ALL of the customer's sessions, then clears its cookies. Stores on
 * custom domains are not left out: Core refuses the revoked token on their next call (401 session_revoked) and the Worker then drops the
 * cookies there (`sessionRejected`, index.tsx). Nothing here decides who the customer is; Core takes the customer from the token only.
 */
import { Store, type Env } from "./medusa"

/** How long a sign-out waits for Core before it signs out locally anyway (the request carries on in the background). */
export const REVOKE_WAIT_MS = 4_000

/** Cookies a store ends when Core rejects its session. */
export const STORE_SESSION_COOKIES = ["fos_ct", "fos_cart"] as const

/**
 * Asks Core to revoke the customer's sessions with the first usable token (one call is enough: revocation is per customer). Best effort:
 * never throws, and the caller clears its cookies whatever the outcome. A 401 means the session is already over, which is what was wanted.
 * Returns whether Core confirmed (or the session was already revoked). Failures are logged without the token or any personal data.
 */
export async function revokeSessionsBestEffort(env: Env, tokens: (string | undefined | null)[], waitUntil?: (p: Promise<unknown>) => void, waitMs = REVOKE_WAIT_MS): Promise<boolean> {
  for (const token of [...new Set(tokens.filter((t): t is string => !!t))]) {
    const attempt = new Store(env, token).revokeSessions().then(
      () => true,
      (e: any) => {
        if (e?.status === 401) return true
        console.error(JSON.stringify({ msg: "storefront.sign_out_revoke_failed", status: typeof e?.status === "number" ? e.status : "error" }))
        return false
      },
    )
    waitUntil?.(attempt)
    let timer: any
    const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => { console.error(JSON.stringify({ msg: "storefront.sign_out_revoke_failed", status: "timeout" })); resolve(false) }, waitMs) })
    const ok = await Promise.race([attempt, timeout])
    clearTimeout(timer)
    if (ok) return true
  }
  return false
}

/** The execution context's waitUntil when there is one (none in unit tests). */
export function waitUntilOf(c: { executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } }): ((p: Promise<unknown>) => void) | undefined {
  try { const ex = c.executionCtx; return ex?.waitUntil ? ex.waitUntil.bind(ex) : undefined } catch { return undefined }
}

/** Whether a response already hands the browser a new, non-empty session cookie (a sign-in on this very request must not be undone). */
export function setsSessionCookie(headers: Headers): boolean {
  const all = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") ?? ""]
  return all.some((c) => /^fos_ct=[^;]/.test(c))
}
