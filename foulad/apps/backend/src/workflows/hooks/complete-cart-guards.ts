import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import { assertCartMayComplete } from "../../lib/foulad/address/checkout-guard"
import { cartSignInCheck, isDeviceVendCart, signInRefusalMessage } from "../../lib/foulad/checkout-policy"
import { assertDeliveryOptionsUsable, isDeliveryOptionRefusal, type DeliveryOptionRefusal } from "../../lib/foulad/delivery-option-guard"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { assertCartEmailAllowed } from "../../lib/foulad/phone-checkout-email"
import { assertStillConfirmed } from "../../lib/foulad/checkout-confirmation"
import { assertQaCheckoutAllowed } from "../../lib/foulad/qa-customer"
import { customerAuthV2ForCart } from "../../lib/foulad/customer-auth-v2"
import { assertCartCustomerNotBlocked } from "../../lib/foulad/customer-block"
import { tenantsOfCart } from "../../lib/foulad/onboarding/commercial-gate"
import { FouladError } from "../../lib/foulad/errors"

/** The cart already became an order (webhook redelivery, retry): completion returns that order, nothing new is placed. */
async function alreadyCompleted(container: any, id: string) {
  // The order link alone decides: it is the record that an order exists for this cart (completed_at is not used).
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: id } })
  return !!(data as any[])[0]?.order_id
}

/**
 * Enforces the commercial lock, the structured delivery address and the checkout authentication policy inside cart
 * completion itself, so payment webhooks and server-side completions cannot bypass the HTTP middlewares. Runs before
 * the order is created and before payment authorization; a thrown error stops the workflow (and its compensation
 * reverts a payment that was already captured, see ADR 0016).
 */
export async function validateCartCompletion({ input, cart }: { input: any; cart: any }, { container, idempotencyKey }: { container: any; idempotencyKey?: string }) {
  const id = cart?.id ?? input.id
  await assertCartMayComplete(container, id)
  // Checkout authentication policy, cart-level: a cart that needs sign-in (strictest business in it) only becomes an
  // order for a registered customer account, also when a payment webhook completes it. The HTTP route also checks
  // the requester (lib/foulad/checkout-sign-in-guards.ts). Not re-checked for a cart that already has its order.
  if (await alreadyCompleted(container, id)) return
  // A customer blocked by a business in the cart cannot complete a new order there, also by webhook or server-side completion. A cart whose
  // payment was already authorized completes (the customer paid before the block). Uses the cart's own identity (customer, email, phone).
  try {
    await assertCartCustomerNotBlocked(container, id, await tenantsOfCart(container, id), { allowPaid: true })
  } catch (e) {
    if (e instanceof FouladError) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `${e.message} Reason: customer_blocked`)
    throw e
  }
  // A phone session's cart never completes with the account's older email it did not enter (also by webhook).
  try {
    await assertCartEmailAllowed(container, id)
  } catch (e: any) {
    if (/checkout_email_required/.test(String(e?.message))) await recordEmailRefusal(container, id)
    throw e
  }
  // A QA identity (a Firebase test number, a QA sign-in) completes carts of test businesses only, also by webhook (every flag mode).
  await assertQaCheckoutAllowed(container, id).catch((e: any) => { throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `${e?.message ?? e} Reason: qa_identity_test_businesses_only`) })
  const r = await cartSignInCheck(container, id)
  if (!r.ok) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, signInRefusalMessage(r.reason))
  // D15 criterion 8 (flag on): the cart must still match what the shopper confirmed, and the payment amount must equal the total.
  // A change between the HTTP guard and this point (a concurrent price change) aborts the completion: no order, reconfirmation.
  try {
    // In-person device vending carts are created and completed by Core for a device (no shopper to confirm).
    if ((await customerAuthV2ForCart(container, id)) && !(await isDeviceVendCart(container, id))) await assertStillConfirmed(container, id, idempotencyKey)
  } catch (e: any) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, String(e?.message ?? e))
  }
  // Delivery option still usable (exists, enabled, the cart's business, right kind): a merchant may have disabled or
  // deleted it after it was added to the cart. Not re-checked once the order exists (see above).
  // Money safety (ADR 0016): the HTTP guards refuse before a payment session exists, so this refusal is reached only
  // when the option changed between session creation and completion. A payment webhook that already captured is
  // then refunded by completeCartWorkflow's compensation, with no order and no message to the shopper: the refusal
  // is logged and written to the audit trail so support can explain the refund (runbook "Payment taken but checkout
  // refused").
  try {
    await assertDeliveryOptionsUsable(container, id)
  } catch (e) {
    if (isDeliveryOptionRefusal(e)) {
      await recordDeliveryOptionRefusal(container, id, e)
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `${e.message} Reason: delivery_option_unavailable`)
    }
    throw e
  }
}

/** Warning log + audit row (cart, cause, option, business) for a completion refused over its delivery option. */
async function recordDeliveryOptionRefusal(container: any, cartId: string, e: DeliveryOptionRefusal) {
  const a = e.audit ?? { cart_id: cartId, tenant_ids: [], cause: (e.details as any)?.cause, option_id: (e.details as any)?.option_id ?? null }
  const tenantId = a.tenant_ids[0] ?? null
  try {
    container.resolve(ContainerRegistrationKeys.LOGGER)?.warn?.(`[sedra] cart completion refused: Reason: delivery_option_unavailable cart=${cartId} cause=${a.cause} option=${a.option_id ?? "-"} tenant=${tenantId ?? "-"}`)
  } catch {}
  try {
    await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: "sedra", tenant_id: tenantId, capability: "checkout.complete.delivery_option_refused", action_class: "write",
      status: "denied", channel: "checkout", input_redacted: { cart_id: cartId, cause: a.cause, option_id: a.option_id, tenant_ids: a.tenant_ids }, result_summary: null, duration_ms: 0,
    })
  } catch {}
}

/**
 * Warning log + audit row for a completion refused because a phone session's cart carries the account's older email
 * (lib/foulad/phone-checkout-email.ts). Reached at a payment webhook too, where a captured payment is then refunded
 * by the workflow's compensation: support can explain the refund (runbook "Payment taken but checkout refused").
 */
async function recordEmailRefusal(container: any, cartId: string) {
  try {
    container.resolve(ContainerRegistrationKeys.LOGGER)?.warn?.(`[sedra] cart completion refused: Reason: checkout_email_required cart=${cartId}`)
  } catch {}
  try {
    await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: "sedra", tenant_id: null, capability: "checkout.complete.email_refused", action_class: "write",
      status: "denied", channel: "checkout", input_redacted: { cart_id: cartId, reason: "checkout_email_required" }, result_summary: null, duration_ms: 0,
    })
  } catch {}
}

completeCartWorkflow.hooks.validate(validateCartCompletion)
