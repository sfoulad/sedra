import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

// The per-order credit LOCK lives in ../order-credit-lock.ts (withOrderCreditLock): the one canonical lock of every credit path. This leaf module
// only reads stored credits; callers read them INSIDE that lock (see docs/contracts/order-credit-lock.md).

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
