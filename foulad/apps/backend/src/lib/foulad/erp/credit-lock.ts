import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "../errors"

/**
 * Thin, swappable wrapper over the per-order credit lock (PR #409, `withOrderCreditLock` in `order-credit-lock.ts`, not merged into this base).
 * It takes the SAME advisory lock the PR takes: a transaction-scoped `pg_advisory_xact_lock(hashtextextended(key, 0))` with
 * key = `sedra:order-credit:<tenant id>:<order id>`, so once #409 merges, a correction made here and every refund, return, cancellation or external
 * refund that uses `withOrderCreditLock` serialise on one lock. To adopt the PR's helper, replace the body of `withCreditLock` with
 * `withOrderCreditLock(c, tenantId, orderId, fn)`; callers do not change.
 *
 * Until #409 merges the refund paths do not take this lock, so the guarantee here is: two corrections never overlap, and a correction re-reads the
 * caps inside the lock. A credit written by a path that does not take the lock can still land between the read and the write; ERP's own cumulative cap
 * (`refund_exceeds_invoice`, one transaction with row locks) stays the final backstop.
 *
 * The lock lives on ONE dedicated connection (the transaction); `fn` uses the ordinary pool. The wait is bounded (4 s); on timeout nothing was changed
 * and the caller gets a retryable 409 `refund_in_progress`, the same code #409 uses.
 */
export const orderCreditLockKey = (tenantId: string, orderId: string) => `sedra:order-credit:${tenantId}:${orderId}`
const WAIT_MS = 4000

export async function withCreditLock<T>(c: any, tenantId: string, orderId: string, fn: () => Promise<T>, waitMs: number = WAIT_MS): Promise<T> {
  if (!tenantId || !orderId) throw new FouladError("internal", "The order credit lock needs the tenant id and the order id", { reason: "order_credit_lock_tenant_required" })
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return pg.transaction(async (trx: any) => {
    await trx.raw("select set_config('lock_timeout', ?, true)", [`${Math.max(1, waitMs)}ms`])
    try {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [orderCreditLockKey(tenantId, orderId)])
    } catch (e: any) {
      if (e?.code === "55P03" || /lock timeout/i.test(String(e?.message ?? ""))) throw new FouladError("conflict", "Another credit on this order is in progress; try again in a moment", { reason: "refund_in_progress", retryable: true })
      throw e
    }
    return fn()
  })
}
