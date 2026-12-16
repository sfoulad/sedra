import { MedusaError } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { assertCartCommercial, assertCartSandboxAllowed, cartPaidBeforeLock, isSandboxTestCart } from "../onboarding/commercial-gate"
import { deliveryAddressCheck } from "./delivery"
import { assertCartStoreOnline } from "../website-availability"

type C = any

/**
 * Rules every cart completion must pass, whatever the path: the store HTTP route (where the middlewares in
 * api/middlewares.ts already answer with clear errors), payment webhooks (processPaymentWorkflow →
 * completeCartAfterPaymentStep) and server-side completions. Called from the completeCartWorkflow validate hook
 * (workflows/hooks/complete-cart-guards.ts).
 *
 * 1. Commercial lock (onboarding): unchanged helpers, with the same sandbox test-checkout exception as the
 *    commercialCartGuard middleware (isSandboxTestCart).
 * 0. Sandbox payments only for test businesses (assertCartSandboxAllowed): a real business's cart with a sandbox
 *    session never completes.
 * 2. Structured delivery address when delivery_address_enforcement is "enforce" (no sandbox exception, as in the
 *    deliveryAddressGuard middleware).
 */
export async function assertCartMayComplete(c: C, cartId: string) {
  try {
    await assertCartSandboxAllowed(c, cartId)
  } catch (e) {
    if (e instanceof FouladError) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `${e.message}. Reason: ${(e.details as any)?.reason ?? e.code}`)
    throw e
  }
  // Website taken offline or never published (N5): no new orders, except a cart whose payment was already authorized (no charge without order).
  try {
    await assertCartStoreOnline(c, cartId, { allowPaid: true })
  } catch (e) {
    // Offline store: its own reason; a never-published store answers with the generic locked-business text only (N5).
    if (e instanceof FouladError) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, (e.details as any)?.reason === "website_unpublished" ? `${e.message} Reason: website_unpublished` : e.message)
    throw e
  }
  // Suspension / commercial lock: not applied to a cart whose payment is already authorized or captured (cartPaidBeforeLock).
  if (!(await isSandboxTestCart(c, cartId)) && !(await cartPaidBeforeLock(c, cartId))) {
    try {
      await assertCartCommercial(c, cartId, "checkout")
    } catch (e) {
      if (e instanceof FouladError) throw new MedusaError(MedusaError.Types.NOT_ALLOWED, e.message)
      throw e
    }
  }
  const r: any = await deliveryAddressCheck(c, cartId)
  if (!r.ok && r.enforcement === "enforce") {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `Complete the delivery address (building, road, block and the map location). Reason: ${r.reason ?? "delivery_address_incomplete"}`)
  }
}
