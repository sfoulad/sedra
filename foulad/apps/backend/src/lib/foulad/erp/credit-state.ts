import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Standalone refunds already credited to the order's invoice, and the earlier returns, from Core's own outbox (never failed or skipped rows).
 * Used to hold a return or cancellation that would credit the invoice a second time (see creditWithinInvoice), and again at release time
 * (release-revalidate.ts). Tenant-scoped; a leaf module so the release path does not load the emitters.
 */
export async function priorCredits(c: any, tenantId: string, orderId: string, excludeEventId: string | string[], trx?: any, after?: { created_at: Date | string; id: string }) {
  // `trx`: the release handler passes its transaction so the read happens under the row locks. `after`: at release time, a HELD credit created
  // after this row (created_at, id) is not a prior credit of it: held credits of one order are judged in creation order, so of two held credits
  // that together exceed the invoice the earlier one is valid and the later one is blocked. The rule depends only on stored rows, never on
  // which ids a release names, so a preview and its verification agree. Credits in any other status (pending, sent, applied) always count.
  const exclude = [...new Set(Array.isArray(excludeEventId) ? excludeEventId : [excludeEventId])]
  const afterSql = after ? ` and not (status = 'held' and (created_at, id) > (?::timestamptz, ?))` : ""
  const { rows } = await (trx ?? c.resolve(ContainerRegistrationKeys.PG_CONNECTION)).raw(
    `select type, event_id, payload from foulad_erp_outbox where deleted_at is null and tenant_id = ? and payload->>'order_id' = ? and status not in ('failed_permanent', 'skipped') and event_id not in (${exclude.map(() => "?").join(", ")})${afterSql}
        and (type = 'order.returned' or (type = 'payment.refunded' and jsonb_exists(payload, 'invoice_ref')) or (type = 'order.cancelled' and jsonb_exists(payload, 'credit_amount')))`,
    [tenantId, orderId, ...exclude, ...(after ? [new Date(after.created_at).toISOString(), after.id] : [])])
  return {
    // A cancellation with credit_amount is a money-only credit like a standalone refund.
    standalone: rows.filter((r: any) => r.type === "payment.refunded" || r.type === "order.cancelled"),
    returns: rows.filter((r: any) => r.type === "order.returned").map((r: any) => (r.payload.lines ?? []) as { sku: string; qty: number }[]),
    returnRows: rows.filter((r: any) => r.type === "order.returned") as { type: string; event_id: string; payload: any }[],
  }
}

/**
 * Per-order credit lock. A new credit row (standalone refund with invoice_ref, return, amount-bearing cancellation) is created by an
 * emitter after it READ the credits already stored; the release of a held credit reads them too. Row locks cover only rows that exist,
 * so without one lock per (tenant, order) a release and a concurrent emitter, or two emitters, can both pass their check and together credit
 * the invoice beyond its total. Everything that decides on, or writes, a credit of an order takes this transaction-scoped advisory lock first
 * and holds it until its transaction commits (or rolls back: the lock is released on error too).
 *
 * LOCK ORDER (one, everywhere): 1. order credit lock(s), in sorted key order; 2. outbox row locks (FOR UPDATE) and writes. Emitters take only
 * (1) and then insert/update an outbox row; the release handler takes (1) for every order of its credit rows BEFORE its row locks. Never
 * the reverse, so no cycle. Scope is (tenant, order): other orders and tenants never wait. Non-credit types take no lock.
 * An emitter's lock is held on its own short transaction while its reads and its insert run on other connections; the insert is committed
 * before the lock is released, which is what makes decision and insert atomic for the release and for other emitters.
 */
export const CREDIT_LOCK_TYPES = ["order.cancelled", "order.returned", "payment.refunded"]
export const orderCreditLockKey = (tenantId: string, orderId: string) => `${tenantId}:credit:${orderId}`
/** Does this stored/built event carry a credit against an invoice (a refund only when it names the invoice)? */
export const isCreditBearing = (type: string, payload: any) => CREDIT_LOCK_TYPES.includes(type) && typeof payload?.order_id === "string" && (type !== "payment.refunded" || payload?.invoice_ref !== undefined)

/** Takes the locks on `trx` (a transaction the caller owns), in sorted key order, de-duplicated. */
export async function lockOrdersInTrx(trx: any, tenantId: string, orderIds: string[]) {
  for (const k of [...new Set(orderIds.map((o) => orderCreditLockKey(tenantId, o)))].sort()) await trx.raw(`select pg_advisory_xact_lock(hashtextextended(?, 0))`, [k])
}

/** Runs `fn` (reads, decision and the enqueue) while holding the order's credit lock; released on commit or error. */
export async function withOrderCreditLock<T>(c: any, tenantId: string, orderId: string, fn: () => Promise<T>): Promise<T> {
  return c.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (trx: any) => {
    await lockOrdersInTrx(trx, tenantId, [orderId])
    return fn()
  })
}
