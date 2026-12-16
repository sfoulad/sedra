import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../../../lib/foulad/http"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { rateLimit } from "../../../../../../lib/foulad/rate-limit"
import { clientIp } from "../../../../../../lib/foulad/client-ip"
import { customerAuthV2ForCart } from "../../../../../../lib/foulad/customer-auth-v2"
import { checkoutPolicyOfCart, mayCompleteCart, signInRefusal } from "../../../../../../lib/foulad/checkout-policy"
import { issueConfirmation } from "../../../../../../lib/foulad/checkout-confirmation"

/**
 * POST /store/sedra/carts/:id/checkout-confirmation (D15 criterion 8; SEDRA_CUSTOMER_AUTH_V2 only ("qa": carts of test businesses only), else 403
 * checkout_confirmation_not_available). For the signed-in owner of the cart: Core revalidates prices, discounts, tax, delivery fees and
 * stock from authoritative data and answers the snapshot to show the shopper, a one-time `token` (15 minutes) and `can_confirm`.
 * Send the token as the X-Sedra-Checkout-Confirmation header on payment-session creation and on POST /store/carts/:id/complete.
 * If anything changed since, those calls answer 409 (total_changed, stock_changed, payment_amount_changed, confirmation_required) with an
 * EN/AR explanation and a fresh `details.confirmation`; nothing is ordered or charged until the shopper confirms again.
 * { confirmation: { token, expires_in, total, currency_code, can_confirm, snapshot } }
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    if (!(await customerAuthV2ForCart(req.scope, req.params.id))) throw new FouladError("forbidden", "Checkout confirmation is not available", { reason: "checkout_confirmation_not_available" })
    if (!rateLimit(`cart-confirm:${clientIp(req as any)}`, 30).allowed) throw new FouladError("rate_limited", "Too many requests")
    const ctx = (req as any).auth_context
    const customerId = ctx?.actor_type === "customer" && ctx.actor_id ? String(ctx.actor_id) : null
    const policy = await checkoutPolicyOfCart(req.scope, req.params.id)
    if (policy?.sign_in_required) {
      const r = await mayCompleteCart(req.scope, req.params.id, policy, customerId)
      if (!r.ok) { const x = signInRefusal(r.reason, policy.sign_in_methods, policy.requiring.map(({ handle, name }) => ({ handle, name })), policy.customer_auth_v2); return res.status(x.status).json(x.body) }
    }
    const i = await issueConfirmation(req.scope, req.params.id, customerId)
    res.setHeader("Cache-Control", "no-store")
    res.json({ confirmation: { token: i.token, expires_in: i.expires_in, total: i.snapshot.total, currency_code: i.snapshot.currency_code, can_confirm: i.can_confirm, snapshot: i.snapshot } })
  } catch (e) {
    sendError(res, e)
  }
}
