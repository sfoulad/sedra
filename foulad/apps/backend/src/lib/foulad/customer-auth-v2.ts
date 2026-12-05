import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { AsyncLocalStorage } from "async_hooks"
import { FouladError } from "./errors"
import { isFlaggedTestBusiness } from "./production-metrics"

/** The only test-business flag: `settings.test_business === true` (production-metrics.ts); a `qa-` handle alone never counts. */
export { isFlaggedTestBusiness }

/**
 * Customer authentication v2 release flag (D15, ADR 0019). Default ON since 2026-12-05 (enable by default; production
 * already ran "1"): with the flag unset, the v2 policy below applies everywhere, including the guest checkout PROHIBITION
 * (owner decision 2026-12-04, ADR 0019 point 2). An explicit "0" restores the pre-v2 behaviour (ADR 0016: guest
 * checkout allowed unless a business opts out, email code, email and password) for development and tests only; it is
 * never set in production, where the guest checkout prohibition is permanent.
 *
 * SEDRA_CUSTOMER_AUTH_V2=1 switches the platform to the owner's customer authentication policy of 2026-12-02, as
 * amended on 2026-12-04. The owner sets it only after the sign-in methods are configured (a method must be live,
 * otherwise a checkout that requires sign-in is refused, never opened to guests):
 * - guest checkout is PROHIBITED for every business, marketplace cart, custom domain and online booking: sign-in is always
 *   required and a stored settings.checkout.guest_checkout is ignored by the server (checkout-policy.ts resolveCheckoutPolicy);
 * - the only customer sign-in methods are mobile number with a code, Apple and Google;
 * - customer email codes, customer email and password sign-in and registration are closed, in the API as well as in
 *   the storefront.
 * SEDRA_CUSTOMER_AUTH_V2=qa applies all of it ONLY to flagged test businesses (see CustomerAuthV2Mode below).
 * Merchant, vendor and platform-admin authentication are never affected (separate routes, ADR 0010): the same
 * emailpass provider and the same email-code store keep serving them.
 */
export const CUSTOMER_AUTH_V2_ENV = "SEDRA_CUSTOMER_AUTH_V2"

type Env = Record<string, string | undefined>

/**
 * The release switch has three states (D15 QA mode, owner 2026-12-02):
 * - "1"  -> "on":  every D15 behaviour, everywhere (unchanged meaning).
 * - "qa" -> "qa":  every D15 behaviour, but ONLY for businesses flagged `settings.test_business === true`, for carts and
 *                  marketplace carts made up only of such businesses, and for requests made in a QA context (below). Every
 *                  real business behaves exactly as with the switch off.
 * - unset -> "on": sign-in-first is the code default (enable by default, owner directive 2026-12-05).
 * - anything else ("0", "off", "true", "QA") -> "off": an explicit opt-out for development and tests only.
 */
export type CustomerAuthV2Mode = "off" | "on" | "qa"
export const customerAuthV2Mode = (env: Env = process.env): CustomerAuthV2Mode => {
  const v = env[CUSTOMER_AUTH_V2_ENV]
  return v === undefined || v === "" || v === "1" ? "on" : v === "qa" ? "qa" : "off"
}

/**
 * QA request context (qa mode only). Identity-level D15 behaviour (sign-in methods, linking, claim, sessions, step-up) has no
 * business or cart to look at, so it follows the request: a store request made with the publishable key of a flagged test
 * business, or a central request (sedra.one/account) carrying a valid signed QA storefront link (qa-link.ts). Set by
 * api/middlewares.ts through qa-context.ts, never by a client. A real business's key is never a QA context, whatever else the
 * request carries. Outside a request (jobs, webhooks, scripts) there is no context, so qa mode is off there.
 */
const qaContext = new AsyncLocalStorage<{ qa: boolean }>()
export const runInQaContext = <T>(qa: boolean, fn: () => T): T => qaContext.run({ qa }, fn)
export const inQaContext = (): boolean => qaContext.getStore()?.qa === true

/**
 * Identity-level: D15 applies to this request. True with "1"; with "qa" only inside a QA context; else false.
 * Business- and cart-scoped decisions (checkout policy, completion, confirmation, booking payments) must NOT use this: they use
 * customerAuthV2ForTenant / ForTenants / ForTenantId / ForCart below, which look at the businesses themselves.
 */
export const customerAuthV2 = (env: Env = process.env): boolean => {
  const m = customerAuthV2Mode(env)
  return m === "on" || (m === "qa" && inQaContext())
}

/** Platform-wide D15 settings (SMS cap, plan usage): only with "1". qa mode never changes them. */
export const customerAuthV2Platform = (env: Env = process.env): boolean => customerAuthV2Mode(env) === "on"

/** D15 for one business (tenant object): "1" yes; "qa" only when it is flagged test_business. */
export const customerAuthV2ForTenant = (t: any, env: Env = process.env): boolean => {
  const m = customerAuthV2Mode(env)
  return m === "on" || (m === "qa" && isFlaggedTestBusiness(t))
}

/** D15 for a set of businesses (a cart): "qa" only when there is at least one and EVERY one is a flagged test business. */
export const customerAuthV2ForTenants = (ts: any[], env: Env = process.env): boolean => {
  const m = customerAuthV2Mode(env)
  return m === "on" || (m === "qa" && ts.length > 0 && ts.every((t) => isFlaggedTestBusiness(t)))
}

type C = any
const tenantsOf = async (c: C, ids: string[]) => {
  const { TENANT_MODULE } = require("../../modules/tenant") as typeof import("../../modules/tenant")
  const svc = c.resolve(TENANT_MODULE)
  return Promise.all(ids.map((id) => svc.retrieveTenant(id)))
}

/** D15 for a business id. Looks the business up only in qa mode. A lookup failure propagates (callers fail closed). */
export async function customerAuthV2ForTenantId(c: C, tenantId: string | null | undefined, env: Env = process.env): Promise<boolean> {
  const m = customerAuthV2Mode(env)
  if (m !== "qa") return m === "on"
  if (!tenantId) return false
  return customerAuthV2ForTenants(await tenantsOf(c, [tenantId]), env)
}

/** D15 for a cart: the businesses in it (owner first, and every marketplace vendor with an item; strict, one retry). Looks them up only in qa mode. */
export async function customerAuthV2ForCart(c: C, cartId: string, env: Env = process.env): Promise<boolean> {
  const m = customerAuthV2Mode(env)
  if (m !== "qa") return m === "on"
  return customerAuthV2ForTenants(await tenantsOf(c, await cartTenantIds(c, cartId)), env)
}

/** Strict business list of a cart, with one retry of a failed (503 unavailable) marketplace listings read. */
export async function cartTenantIds(c: C, cartId: string): Promise<string[]> {
  const { tenantsOfCart } = require("./onboarding/commercial-gate") as typeof import("./onboarding/commercial-gate")
  try {
    return await tenantsOfCart(c, cartId, { strict: true })
  } catch (e: any) {
    if (e?.code !== "unavailable") throw e
    return await tenantsOfCart(c, cartId, { strict: true })
  }
}

/** Shown with the refusal of a retired customer sign-in method (also mirrored in REASON_USER_MESSAGE). */
export const RETIRED_METHOD_REASON = "customer_sign_in_method_retired"

/** Throws when v2 is on: customer email codes are retired (merchant email codes use their own routes). */
export function assertCustomerEmailSignInOpen(env: Env = process.env) {
  if (customerAuthV2(env)) throw new FouladError("forbidden", "Email sign-in is not available for customers. Sign in with your mobile number, Apple or Google.", { reason: RETIRED_METHOD_REASON, method: "email" })
}

/**
 * Express middleware for the stock Medusa customer password routes (POST /auth/customer/emailpass and its register,
 * reset-password, update and callback siblings) and customer self-registration (POST /store/customers). Closed when v2
 * is on. The route's actor type is "customer": /auth/user/emailpass (merchant and platform staff) is never matched.
 */
export function customerPasswordRoutesClosed(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (!customerAuthV2()) return next()
  const e = new FouladError("forbidden", "Email and password sign-in is not available for customers. Sign in with your mobile number, Apple or Google.", { reason: RETIRED_METHOD_REASON, method: "password" }).toJSON()
  return res.status(403).json({ ok: false, status: "error", type: "not_allowed", code: "customer_sign_in_method_retired", message: e.message, error: e })
}
