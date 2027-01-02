import { ContainerRegistrationKeys, getLineItemTotals } from "@medusajs/framework/utils"
import { DELIVERY_SKU, ORDER_FIELDS, REFUND_TAX_ORDER_FIELDS_EXTRA, buildInvoicedEvent, invoicedEventId } from "./events"
import { invoiceBasisTotal, returnNoteValue } from "./external-refund-event"
import { priorCredits } from "./credit-state"
import { addMoney, compareMoney, sumMoney, subMoney } from "../finance/money"

/** A return credit note that would take the invoice over its posted total: recorded `held` with this reason (released only once it fits). */
export const HELD_CREDIT_EXCEEDS = "credit_exceeds_invoice"

/** A cancellation whose credit cannot be built within the posted invoice (amended order) while part of it is uncredited: recorded `held` with the amounts, never releasable. */
export const HELD_CANCEL_UNCREDITED = "cancel_remainder_uncredited"

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

async function orderOf(c: any, orderId: string, fields: string[]) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields, filters: { id: orderId } })
  return order ?? null
}

/**
 * Is a FULL cancellation credit note of the order stored and bound for the ledger (order.cancelled without credit_amount: it credits the
 * whole posted invoice)? priorCredits does not return it (it has no amount of its own), so a credit judged against the invoice would
 * otherwise see nothing credited. The held marker of an uncredited remainder carries no credit and is not one; a cancellation held as
 * unplaced has no built event (no date) and is not counted either. Same exclusion and `after` rules as priorCredits.
 */
async function fullCancellationStored(c: any, tenantId: string, orderId: string, excludeEventId: string | string[], trx?: any, after?: { created_at: Date | string; id: string }): Promise<boolean> {
  const exclude = [...new Set(Array.isArray(excludeEventId) ? excludeEventId : [excludeEventId])]
  const afterSql = after ? ` and not (status = 'held' and (created_at, id) > (?::timestamptz, ?))` : ""
  const { rows } = await (trx ?? pg(c)).raw(
    `select 1 from foulad_erp_outbox where deleted_at is null and tenant_id = ? and payload->>'order_id' = ? and type = 'order.cancelled'
        and status not in ('failed_permanent', 'skipped') and coalesce(last_error_reason, '') <> 'cancel_remainder_uncredited'
        and not jsonb_exists(payload, 'credit_amount') and jsonb_exists(payload, 'date') and event_id not in (${exclude.map(() => "?").join(", ")})${afterSql} limit 1`,
    [tenantId, orderId, ...exclude, ...(after ? [new Date(after.created_at).toISOString(), after.id] : [])])
  return rows.length > 0
}

/**
 * The order's credit position on the invoice's own rounding basis: the posted total, what earlier refunds and returns already credit, and the
 * value of `thisReturn` (null: whatever is left). `trx` and `after` are the release revalidation's (see priorCredits).
 */
export async function returnCredit(c: any, tenantId: string, orderId: string, thisReturn: { sku: string; qty: number }[] | null, excludeEventId: string | string[], trx?: any, after?: { created_at: Date | string; id: string }): Promise<{ posted: string; credited: string; refunded: string; mine: string }> {
  const { standalone, returns: earlierReturns } = await priorCredits(c, tenantId, orderId, excludeEventId, trx, after)
  const taxOrder = await invoicedOrderOf(c, orderId)
  // One rounding basis: the posted invoice total, against each credit note rounded the same way (returnNoteValue). No tolerance.
  const posted = await invoicedTotalOf(c, tenantId, taxOrder)
  // A full cancellation credit note (no credit_amount) credits the whole posted invoice: a money-only credit, like a standalone refund.
  const fullCancel = await fullCancellationStored(c, tenantId, orderId, excludeEventId, trx, after)
  const standaloneRefunded = standalone.reduce((s: string, r: any) => addMoney(s, r.type === "order.cancelled" ? r.payload.credit_amount : r.payload.amount), fullCancel ? posted : "0.000")
  const returned = sumMoney(earlierReturns.map((r) => returnNoteValue(taxOrder, r)))
  const mine = thisReturn ? returnNoteValue(taxOrder, thisReturn) : compareMoney(posted, returned) > 0 ? subMoney(posted, returned) : "0.000"
  return { posted, credited: sumMoney([standaloneRefunded, returned]), refunded: standaloneRefunded, mine }
}

/** The total of the invoice as posted (Core's figure on the order.invoiced row); the order's own lines while no invoice row carries one. */
export async function invoicedTotalOf(c: any, tenantId: string, order: any): Promise<string> {
  const { rows } = await pg(c).raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where deleted_at is null and tenant_id = ? and event_id = ? and status <> 'skipped' limit 1`, [tenantId, invoicedEventId(order.id)])
  if (rows[0]?.total) return addMoney("0.000", rows[0].total)
  const built = buildInvoicedEvent(order, { vatRegistered: true })
  return built.ok ? addMoney("0.000", built.core.expected_invoice_total) : invoiceBasisTotal(order, DELIVERY_SKU)
}

/**
 * Medusa reduces a line's totals by the units already received, so after a receipt the order no longer shows what was invoiced. The cap
 * judges returned units at the invoice's own line figures: the totals of each line for its full quantity.
 */
const asInvoiced = (order: any) => ({ ...order, items: (order.items ?? []).map((i: any) => (i.unit_price === undefined ? i : { ...i, ...getLineItemTotals({ ...i, detail: undefined } as any, {}) })) })

/**
 * The order as it was invoiced: each line at its full quantity (asInvoiced) and without a return's own shipping method, which was never
 * invoiced. Every credit figure that also subtracts the returns themselves must start here, or a received return is subtracted twice.
 */
export async function invoicedOrderOf(c: any, orderId: string): Promise<any> {
  const order = await orderOf(c, orderId, [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA, "items.unit_price", "items.is_tax_inclusive", "items.adjustments.*", "items.tax_lines.*", "shipping_methods.id"])
  if (!order) return null
  const taxOrder = asInvoiced(order)
  const { rows: returnShipping } = await pg(c).raw(`select shipping_method_id as id from order_shipping where order_id = ? and return_id is not null and deleted_at is null`, [orderId])
  taxOrder.shipping_methods = (taxOrder.shipping_methods ?? []).filter((m: any) => !returnShipping.some((r: any) => r.id === m.id))
  return taxOrder
}

/**
 * The most a cancellation correction may credit when units have been received back: the posted total less earlier refunds and the credit
 * notes of those returns, recorded or still to come, on the invoice's own rounding. Without it, a correction worked out from the order as
 * Medusa reduced it can be a fils above what the return's own credit note leaves. undefined: nothing was returned, no cap.
 */
export async function cancelCap(c: any, tenantId: string, orderId: string, excludeEventId: string | string[], trx?: any, after?: { created_at: Date | string; id: string }): Promise<string | undefined> {
  const order = await orderOf(c, orderId, [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA, "items.detail.return_received_quantity", "items.detail.return_dismissed_quantity"])
  if (!(order?.items ?? []).some((i: any) => Number(i.detail?.return_received_quantity ?? 0) + Number(i.detail?.return_dismissed_quantity ?? 0) > 0)) return undefined
  const { rows } = await (trx ?? pg(c)).raw(
    `select a.details->>'reference_id' as item_id, sum((a.details->>'quantity')::numeric)::text as quantity from "return" r
       join order_change_action a on a.return_id = r.id and a.applied = true and a.deleted_at is null and a.action in ('RECEIVE_RETURN_ITEM', 'RECEIVE_DAMAGED_RETURN_ITEM')
      where r.order_id = ? and r.deleted_at is null group by 1`, [orderId])
  const recorded = (await priorCredits(c, tenantId, orderId, excludeEventId, trx, after)).returns.flat()
  const toCome = new Map<string, number>()
  for (const r of rows) {
    const line = (order.items ?? []).find((i: any) => i.id === r.item_id)
    if (!line) continue
    const sku = String(line.variant_sku || line.variant_id || line.id)
    toCome.set(sku, (toCome.get(sku) ?? 0) + Number(r.quantity))
  }
  for (const l of recorded) if (toCome.has(l.sku)) toCome.set(l.sku, toCome.get(l.sku)! - Number(l.qty))
  const lines = [...toCome].filter(([, qty]) => qty > 0).map(([sku, qty]) => ({ sku, qty }))
  const { posted, credited, mine } = await returnCredit(c, tenantId, orderId, lines, excludeEventId, trx, after)
  const used = sumMoney([credited, mine])
  return compareMoney(posted, used) > 0 ? subMoney(posted, used) : "0.000"
}
