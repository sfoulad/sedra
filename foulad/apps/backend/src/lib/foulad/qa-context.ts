import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { TenantScope } from "./scope"
import { customerAuthV2Mode, runInQaContext } from "./customer-auth-v2"
import { isFlaggedTestBusiness } from "./production-metrics"
import { QA_LINK_HEADER, verifyQaLinkToken } from "./qa-link"

/**
 * QA request context for customer authentication v2 in qa mode (SEDRA_CUSTOMER_AUTH_V2=qa; customer-auth-v2.ts).
 *
 * A request is in the QA context when:
 * 1. it carries the publishable key of a business flagged `settings.test_business === true` (a store view of a test business); or
 * 2. it carries NO publishable key (the central account, sedra.one/account) and a valid signed QA storefront link (qa-link.ts)
 *    naming a business that is still flagged and active.
 * A real business's publishable key is never a QA context, whatever link accompanies it. Any failure means "not QA" (the
 * request then behaves exactly as with the switch off). Outside qa mode this middleware does nothing and costs nothing.
 */
type C = any
const PK = /^pk_[A-Za-z0-9]{20,}$/
const TTL_MS = 30_000
const MAX = 500
const keyCache = new Map<string, { at: number; qa: boolean }>()

export const jwtSecretOf = (c: C): string | undefined => {
  try { return c.resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig?.http?.jwtSecret } catch { return undefined }
}

/** The flagged, active test business a valid link names, else null. The flag is re-read on every use: a token never outlives it. */
export async function qaLinkBusiness(c: C, token: unknown, nowMs: number = Date.now()) {
  const claims = verifyQaLinkToken(jwtSecretOf(c), token, nowMs)
  if (!claims) return null
  try {
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(claims.tenantId)
    return t && t.status === "active" && isFlaggedTestBusiness(t) ? t : null
  } catch {
    return null
  }
}

/** Whether the publishable key belongs to an active business flagged test_business (cached 30 s). */
async function testKey(c: C, pk: string): Promise<boolean> {
  const hit = keyCache.get(pk)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.qa
  let qa = false
  try {
    const [key] = await c.resolve(Modules.API_KEY).listApiKeys({ token: pk, type: "publishable", revoked_at: null }, { take: 1 })
    const tenantId = key ? await TenantScope.tenantOfApiKey(c, key.id) : null
    if (tenantId) {
      const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
      qa = t.status === "active" && isFlaggedTestBusiness(t)
    }
  } catch { qa = false }
  if (keyCache.size >= MAX) keyCache.clear()
  keyCache.set(pk, { at: Date.now(), qa })
  return qa
}

export const clearQaContextCache = () => keyCache.clear()

const one = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" ? v : "")

export async function isQaContext(req: MedusaRequest): Promise<boolean> {
  const pk = one(req.headers["x-publishable-api-key"])
  if (pk) return PK.test(pk) && (await testKey(req.scope, pk))
  const link = one(req.headers[QA_LINK_HEADER])
  return link ? !!(await qaLinkBusiness(req.scope, link)) : false
}

/**
 * Express middleware: runs the rest of the request in the QA context ("qa" and "on" modes). Under "on" (production) the context is read only by the
 * App Check exemption for a configured fictional test number (shopper-phone/flow.ts appCheckExempt); every other use of inQaContext() is also
 * gated on mode "qa", and business- and cart-scoped decisions use the tenant-scoped functions, so nothing else changes.
 */
export async function qaContextMiddleware(req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) {
  if (customerAuthV2Mode() === "off") return next()
  let qa = false
  try { qa = await isQaContext(req) } catch { qa = false }
  return runInQaContext(qa, () => next())
}
