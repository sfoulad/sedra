import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import jwt from "jsonwebtoken"
import { assertCustomerTokenCurrent } from "./customer-auth"
import { sendError } from "./http"
import { FouladError } from "./errors"

/**
 * Server-owned customer metadata. Keys starting with `sedra_` or `foulad_` are written by Sedra only (for example the
 * QA test-identity flag `sedra_qa_identity`, account notices and email-conflict records). Medusa's stock store routes
 * let a shopper write `metadata` on their own customer record and addresses, so on those routes:
 * - `metadata` must be absent or a plain object (null, arrays and scalars are refused: an ORM write of null or of a
 *   bare object REPLACES the column and would wipe the server-owned keys);
 * - reserved keys are refused (400);
 * - on POST /store/customers/me, the customer's current server-owned keys are copied into the submitted metadata, so a
 *   replacing write can never drop them. That needs the customer: a bearer token is required to send metadata there.
 */
export const RESERVED_METADATA_KEY = /^(sedra|foulad)_/i

export function reservedMetadataKeys(body: unknown): string[] {
  const meta = (body as any)?.metadata
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return []
  return Object.keys(meta).filter((k) => RESERVED_METADATA_KEY.test(k))
}
const isPlainObject = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v)
const refuse = (res: MedusaResponse, message: string) => { res.status(400).json({ type: "invalid_data", message }) }

export async function storeCustomerMetadataGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const body: any = (req as any).body
    if (!body || typeof body !== "object" || !("metadata" in body)) return next()
    if (!isPlainObject(body.metadata)) return refuse(res, "metadata must be an object.")
    if (reservedMetadataKeys(body).length) return refuse(res, "Metadata keys starting with sedra_ or foulad_ are reserved.")
    const path = String((req as any).originalUrl ?? (req as any).path ?? "").split("?")[0]
    if (/^\/store\/customers\/me\/?$/.test(path)) {
      const customerId = bearerCustomerId(req)
      if (!customerId) return refuse(res, "Send a bearer token to update metadata.")
      const [cu] = await (req.scope as any).resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
      const kept = Object.fromEntries(Object.entries(cu?.metadata ?? {}).filter(([k]) => RESERVED_METADATA_KEY.test(k)))
      ;(req as any).body = { ...body, metadata: { ...body.metadata, ...kept } }
      if ((req as any).validatedBody) (req as any).validatedBody = { ...(req as any).validatedBody, metadata: { ...body.metadata, ...kept } }
    }
    next()
  } catch (e) {
    sendError(res, e)
  }
}

function bearerCustomerId(req: MedusaRequest): string | null {
  const raw = String(req.headers.authorization ?? "")
  if (!/^Bearer\s+/i.test(raw)) return null
  try {
    const { http } = (req.scope as any).resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
    const claims: any = jwt.verify(raw.replace(/^Bearer\s+/i, ""), http.jwtSecret)
    return claims?.actor_type === "customer" ? String(claims.actor_id) : null
  } catch { return null }
}

/**
 * Stock /store/customers/me* routes: a revoked customer bearer token (support recovery, ADR 0017) is refused there too
 * (401), not only on Sedra's own customer routes. Tokens are verified with the project's JWT secret first; anything
 * that is not a valid customer bearer token is left to Medusa's own authentication. Cookie sessions are not covered.
 *
 * It is also the central customer session guard (sign-out revocation, owner decision 2026-12-03): registered on every /store/* and
 * /sedra|foulad/customer/* request (api/middlewares.ts), so no route has to remember to check. A token that predates the customer's
 * "sessions valid after" marker gets 401 details.reason "session_revoked". Sign-in routes (/auth/*, except the handoff start, which
 * needs a live session) are never blocked by an old token a browser still sends. A passed check is remembered on the request
 * (`sedraSessionChecked`) so the customer route wrapper does not repeat the lookup.
 */
export const isCustomerSignInPath = (path: string) => /\/auth\//.test(path) && !/\/auth\/handoff\/?$/.test(path)

/**
 * Customers use bearer tokens only (storefronts, hub and apps send nothing else). Medusa's stock POST /auth/session would copy a customer
 * token into a cookie session that no sign-out marker could reach, so customer cookie sessions do not exist here: they cannot be created
 * (refuseCustomerCookieSession on POST /auth/session) and one that somehow exists is refused by the guard below.
 */
const customerSessionUnsupported = () => new FouladError("unauthenticated", "Customer cookie sessions are not supported", { reason: "customer_session_unsupported" }, {
  en: "Please sign in again.", ar: "يرجى تسجيل الدخول مرة أخرى.",
})
const sessionActor = (req: MedusaRequest) => (req as any).session?.auth_context?.actor_type

export async function refuseCustomerCookieSession(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const raw = String(req.headers.authorization ?? "")
    if (sessionActor(req) === "customer") throw customerSessionUnsupported()
    if (/^Bearer\s+/i.test(raw)) {
      const { http } = (req.scope as any).resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
      let claims: any
      try { claims = jwt.verify(raw.replace(/^Bearer\s+/i, ""), http.jwtSecret) } catch { return next() }
      if (claims?.actor_type === "customer") throw customerSessionUnsupported()
    }
    next()
  } catch (e) {
    sendError(res, e)
  }
}

export async function storeCustomerTokenGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const raw = String(req.headers.authorization ?? "")
    const path = String((req as any).originalUrl ?? (req as any).path ?? "").split("?")[0]
    if (!isCustomerSignInPath(path) && sessionActor(req) === "customer") throw customerSessionUnsupported()
    if (!/^Bearer\s+/i.test(raw)) return next()
    if (isCustomerSignInPath(path)) return next()
    const { http } = (req.scope as any).resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
    let claims: any
    try { claims = jwt.verify(raw.replace(/^Bearer\s+/i, ""), http.jwtSecret) } catch { return next() }
    if (claims?.actor_type !== "customer") return next()
    await assertCustomerTokenCurrent(req.scope, String(claims.actor_id), raw)
    ;(req as any).sedraSessionChecked = raw
    next()
  } catch (e) {
    sendError(res, e)
  }
}
