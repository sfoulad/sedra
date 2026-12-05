import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "./http"
import { cartOfPaymentCollection } from "./onboarding/commercial-gate"
import { checkoutPolicyOfCart, mayCompleteCart, signInRefusal } from "./checkout-policy"
import { customerAuthV2ForTenantId, customerAuthV2Mode } from "./customer-auth-v2"
import { BOOKING_MODULE } from "../../modules/booking"
import { isStaffRecorded, staffRecordedNoOnlinePayment } from "./booking/staff-customer"
import { liveSignInMethods } from "./checkout-policy"

/** The signed-in customer making the request (Medusa customer auth), or null. */
const requester = (req: MedusaRequest) => {
  const auth = (req as any).auth_context
  return auth?.actor_type === "customer" && auth.actor_id ? String(auth.actor_id) : null
}

/**
 * Store-route guards for the checkout authentication policy (checkout-policy.ts, ADR 0016), registered in
 * api/middlewares.ts. The completion hook (workflows/hooks/complete-cart-guards.ts) applies the cart-level rule to
 * webhook and server-side completions.
 */

/** POST /store/carts/:id/complete: only the signed-in owner of an account cart, when any business in the cart requires sign-in. */
export async function checkoutSignInGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const policy = await checkoutPolicyOfCart(req.scope, req.params.id)
    if (!policy || !policy.sign_in_required) return next()
    const r = await mayCompleteCart(req.scope, req.params.id, policy, requester(req))
    if (r.ok) return next()
    const x = signInRefusal(r.reason, policy.sign_in_methods, policy.requiring.map(({ handle, name }) => ({ handle, name })), policy.customer_auth_v2)
    return res.status(x.status).json(x.body)
  } catch (e) {
    sendError(res, e)
  }
}

/**
 * POST /store/payment-collections/:id/payment-sessions: the same rule as completion, before a payment session
 * starts, so a hosted-redirect gateway never takes money for a cart that completion would refuse, and nobody but
 * the signed-in owner of the account cart can start a session on it (api/middlewares.ts authenticates the
 * customer on this route, unauthenticated requests allowed). Device vending carts never come through this route
 * (Core creates their sessions directly; lib/foulad/devices.ts).
 */
export async function checkoutSignInSessionGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const cartId = await cartOfPaymentCollection(req.scope, req.params.id)
    if (!cartId) {
      // D15 (flag on): a payment collection without a cart (a booking deposit, or anything else) is paid only by a signed-in
      // customer, and a booking's deposit only by the customer the booking belongs to. No guest payment bypass.
      // With the "qa" flag this applies only to a booking of a flagged test business; a collection that is no booking's, or a
      // real business's booking, is left exactly as it was with the flag off.
      const [b] = await (req.scope as any).resolve(BOOKING_MODULE).listBookings({ payment_collection_id: req.params.id }, { take: 1 })
      // A booking recorded by staff (staff_recorded) never takes an online payment, with the sign-in flag on or off (no collection is created for it either).
      if (b && isStaffRecorded(b)) throw staffRecordedNoOnlinePayment()
      if (customerAuthV2Mode() === "off") return next()
      if (customerAuthV2Mode() === "qa" && !(b && (await customerAuthV2ForTenantId(req.scope, b.tenant_id)))) return next()
      const who = requester(req)
      if (!who) { const x = signInRefusal("sign_in_required", liveSignInMethods(), undefined, true); return res.status(x.status).json(x.body) }
      // Deny by default: a collection with neither a cart nor a matching booking of this customer is nobody's to pay.
      if (!b || b.customer_id !== who) return res.status(404).json({ ok: false, status: "error", type: "not_found", code: "not_found", message: "Booking not found" })
      return next()
    }
    const policy = await checkoutPolicyOfCart(req.scope, cartId)
    if (!policy || !policy.sign_in_required) return next()
    const r = await mayCompleteCart(req.scope, cartId, policy, requester(req))
    if (r.ok) return next()
    const x = signInRefusal(r.reason, policy.sign_in_methods, policy.requiring.map(({ handle, name }) => ({ handle, name })), policy.customer_auth_v2)
    return res.status(x.status).json(x.body)
  } catch (e) {
    sendError(res, e)
  }
}
