import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import jwt from "jsonwebtoken"
import { assertCustomerTokenCurrent, mintCustomerToken } from "./customer-auth"
import { sendError } from "./http"
import { FouladError } from "./errors"
import { assertSessionRefreshable } from "./customer-session"

/**
 * POST /auth/token/refresh for Sedra customer tokens (those with `auth_time`): Medusa's stock refresh mints a token
 * without custom claims, which would drop `auth_time` (when the person really signed in) and a phone session's
 * `sf_since` (its visibility window, step-up.ts). Here the token is re-minted with the same claims; `sedra_amr` is
 * derived again from the provider. The auth identity must still exist and belong to the same customer. Other tokens
 * (users, stock customer tokens) go to Medusa's route unchanged.
 */
export async function customerTokenRefresh(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const raw = String(req.headers.authorization ?? "")
    if (!/^Bearer\s+/i.test(raw)) return next()
    const { http } = (req.scope as any).resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
    let t: any
    try { t = jwt.verify(raw.replace(/^Bearer\s+/i, ""), http.jwtSecret) } catch { return next() }
    if (t?.actor_type !== "customer") return next()
    // EVERY customer token is checked against the sessions-valid-after marker first, with or without auth_time: Medusa's stock refresh (below,
    // for tokens without auth_time) issues a new iat, so an unchecked revoked token could refresh itself past the marker.
    await assertCustomerTokenCurrent(req.scope, String(t.actor_id), raw)
    if (typeof t.auth_time !== "number" || !t.auth_identity_id) return next()
    const [ai] = await (req.scope as any).resolve(Modules.AUTH).listAuthIdentities({ id: t.auth_identity_id }, { take: 1 })
    if (!ai || ai.app_metadata?.customer_id !== t.actor_id) throw new FouladError("unauthenticated", "Please sign in again", { reason: "session_revoked" })
    // D15: 90 days after the real sign-in the session cannot be extended (flag on only).
    assertSessionRefreshable(t.auth_time)
    const out = mintCustomerToken(req.scope, t.actor_id, ai.id, String(t.auth_provider ?? ""), { auth_time: t.auth_time, sf_since: typeof t.sf_since === "number" ? t.sf_since : null })
    res.status(200).json({ token: out.token })
  } catch (e) {
    sendError(res, e)
  }
}
