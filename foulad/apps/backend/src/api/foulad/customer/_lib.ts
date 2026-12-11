import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { z } from "zod"
import { FouladError } from "../../../lib/foulad/errors"
import { sendError } from "../../../lib/foulad/http"
import { rateLimit } from "../../../lib/foulad/rate-limit"
import { TenantScope } from "../../../lib/foulad/scope"
import { TENANT_MODULE } from "../../../modules/tenant"
import { clientIp } from "../../../lib/foulad/client-ip"
import { requirePhoneGate, type PhoneGate } from "../../../lib/foulad/step-up"
import { assertCustomerTokenCurrent } from "../../../lib/foulad/customer-auth"

/**
 * Sedra customer accounts (/sedra/customer/*): shopper sign-in and "My Account" on every Sedra store and at
 * sedra.one/account. Customer tokens are Medusa customer JWTs (separate from merchant and platform sessions).
 * An optional x-publishable-api-key narrows a view to that store's business.
 */
/**
 * stepUp (lib/foulad/step-up.ts): "strong" = a recent sign-in with a proven non-phone method (account changes,
 * links, deletion, export); "history" = a phone session is refused while the account has data older than its sign-in;
 * "never" = a phone session is always refused; { table, param } = one item, visible to a phone session only when
 * created after its sign-in; a function decides per request (returns a gate or null).
 * Every authenticated customer route declares one (phone-session-routes.unit.spec.ts walks them all).
 */
type StepUp = PhoneGate | ((body: any, req: MedusaRequest, customerId: string) => PhoneGate | null | Promise<PhoneGate | null>)
export function route<T extends z.ZodTypeAny>(opts: { auth?: boolean; body?: T; limit?: number; stepUp?: StepUp }, fn: (req: MedusaRequest, body: z.infer<T>, customerId: string | null, tenantId: string | null, res: MedusaResponse) => Promise<any>) {
  return async (req: MedusaRequest, res: MedusaResponse) => {
    try {
      const ip = clientIp(req as any)
      const rl = rateLimit(`cust:${req.path}:${ip}`, opts.limit ?? 120)
      if (!rl.allowed) { res.setHeader("Retry-After", String(Math.ceil((rl.retryAfterMs ?? 60_000) / 1000))); throw new FouladError("rate_limited", "Too many requests", { retry_after_ms: rl.retryAfterMs }) }
      const ac = (req as any).auth_context
      const customerId = ac?.actor_type === "customer" ? ac.actor_id : null
      if (opts.auth !== false && !customerId) throw new FouladError("unauthenticated", "Sign in to your Sedra account")
      // The central guard (middlewares.ts) has usually checked this token already on this request; checked again only when it did not.
      if (customerId && (req as any).sedraSessionChecked !== req.headers.authorization) await assertCustomerTokenCurrent(req.scope, customerId, req.headers.authorization)
      const gateCtx = { scope: req.scope, headers: req.headers, auth_context: ac, customerId, params: req.params, body: req.body } as any
      // A fixed gate runs before anything else is read (also before body validation); a per-request gate needs the body.
      if (customerId && opts.stepUp && typeof opts.stepUp !== "function") await requirePhoneGate(gateCtx, opts.stepUp)
      let body: any = req.body ?? {}
      if (opts.body) {
        const p = opts.body.safeParse(body)
        if (!p.success) throw new FouladError("invalid_input", "Invalid request", z.treeifyError(p.error))
        body = p.data
      }
      if (customerId && typeof opts.stepUp === "function") {
        const gate = await opts.stepUp(body, req, customerId)
        if (gate) await requirePhoneGate(gateCtx, gate)
      }
      res.setHeader("Cache-Control", "no-store")
      const out = await fn(req, body, customerId, await storeTenantOf(req), res)
      // A handler that sends its own response (a file download) has already responded.
      if (!res.headersSent) res.json(out)
    } catch (e) {
      sendError(res, e)
    }
  }
}

/** The business of the optional publishable key (store view), or null (central account at sedra.one/account). */
export async function storeTenantOf(req: MedusaRequest): Promise<string | null> {
  const pk = String(req.headers["x-publishable-api-key"] ?? "")
  if (!/^pk_[A-Za-z0-9]{20,}$/.test(pk)) return null
  const [key] = await (req.scope as any).resolve(Modules.API_KEY).listApiKeys({ token: pk, type: "publishable", revoked_at: null }, { take: 1 })
  if (!key) return null
  const t = await TenantScope.tenantOfApiKey(req.scope, key.id)
  if (!t) return null
  const tn = await (req.scope as any).resolve(TENANT_MODULE).retrieveTenant(t)
  return tn.status === "active" ? t : null
}

