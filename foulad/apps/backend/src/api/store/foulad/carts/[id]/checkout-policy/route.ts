import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../../../lib/foulad/http"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { rateLimit } from "../../../../../../lib/foulad/rate-limit"
import { clientIp } from "../../../../../../lib/foulad/client-ip"
import { cartCheckoutNotice } from "../../../../../../lib/foulad/checkout-policy"

/**
 * GET /store/sedra/carts/:id/checkout-policy — the checkout authentication policy that governs this cart (the
 * strictest business in it), for the requester, so a storefront or app can explain it BEFORE collecting checkout
 * details. Fixed public-safe shape (no `fields` parameter):
 *   { checkout: { sign_in_required, sign_in_available, verified_contact_required, reason: null | "business_policy" | "marketplace_strictest" |
 *     "sign_in_unavailable", businesses: [{ handle, name }], sign_in_methods: { email, apple, google, phone },
 *     password_registration, customer_auth_v2, may_checkout, refusal_reason: null | "sign_in_required" | "cart_not_signed_in" |
 *     "sign_in_unavailable" | "contact_unverified", user_message: null | { en, ar }, registration_note: null | { en, ar } } }
 * The same rule is enforced by Core on payment-session creation and cart completion either way.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    if (!rateLimit(`cart-policy:${clientIp(req as any)}`, 60).allowed) throw new FouladError("rate_limited", "Too many requests")
    const ctx = (req as any).auth_context
    const customerId = ctx?.actor_type === "customer" && ctx.actor_id ? String(ctx.actor_id) : null
    const n = await cartCheckoutNotice(req.scope, req.params.id, customerId)
    res.setHeader("Cache-Control", "no-store")
    // Explicit allow-list of public fields.
    res.json({
      checkout: {
        sign_in_required: n.sign_in_required,
        sign_in_available: n.sign_in_available,
        verified_contact_required: n.verified_contact_required,
        reason: n.reason,
        businesses: n.businesses.map((b) => ({ handle: b.handle, name: b.name })),
        sign_in_methods: { email: !!n.sign_in_methods.email, apple: !!n.sign_in_methods.apple, google: !!n.sign_in_methods.google, phone: !!n.sign_in_methods.phone },
        password_registration: n.password_registration,
        customer_auth_v2: n.customer_auth_v2 === true,
        may_checkout: n.may_checkout,
        refusal_reason: n.refusal_reason,
        user_message: n.user_message ? { en: n.user_message.en, ar: n.user_message.ar } : null,
        registration_note: n.registration_note ? { en: n.registration_note.en, ar: n.registration_note.ar } : null,
      },
    })
  } catch (e) {
    sendError(res, e)
  }
}
