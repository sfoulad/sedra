import { FouladError } from "../errors"
import { orderCreditKey, withOrderCreditLock } from "../order-credit-lock"

/**
 * Thin wrapper over the per-order credit lock (`withOrderCreditLock` in `order-credit-lock.ts`, PR #409). Every refund, return, cancellation,
 * external refund and release of held events takes the SAME lock (key `sedra:order-credit:<tenant id>:<order id>`), so a correction made here
 * serialises with them and re-reads its caps inside the lock. The wait is bounded (default 4 s); on timeout nothing was changed and the caller
 * gets a retryable 409 `refund_in_progress`.
 *
 * Kept as its own name so the callers of the corrections do not change.
 */
export const orderCreditLockKey = orderCreditKey

export async function withCreditLock<T>(c: any, tenantId: string, orderId: string, fn: () => Promise<T>, waitMs?: number): Promise<T> {
  if (!tenantId || !orderId) throw new FouladError("internal", "The order credit lock needs the tenant id and the order id", { reason: "order_credit_lock_tenant_required" })
  return withOrderCreditLock(c, tenantId, orderId, fn, waitMs === undefined ? {} : { waitMs })
}
