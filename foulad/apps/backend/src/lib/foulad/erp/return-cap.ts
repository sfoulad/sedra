import { ContainerRegistrationKeys, getLineItemTotals } from "@medusajs/framework/utils"
import { DELIVERY_SKU, ORDER_FIELDS, REFUND_TAX_ORDER_FIELDS_EXTRA, buildInvoicedEvent, invoicedEventId } from "./events"
import { invoiceBasisTotal, returnNoteValue } from "./external-refund-event"
import { priorCredits } from "./credit-state"
import { addMoney, compareMoney, sumMoney, subMoney } from "../finance/money"

/** A return credit note that would take the invoice over its posted total: recorded `held` with this reason (released only once it fits). */
export const HELD_CREDIT_EXCEEDS = "credit_exceeds_invoice"

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

async function orderOf(c: any, orderId: string, fields: string[]) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields, filters: { id: orderId } })
  return order ?? null
}

/**
 * The order's credit position on the invoice's own rounding basis: the posted total, what earlier refunds and returns already credit, and the
 * value of `thisReturn` (null: whatever is left). `trx` and `after` are the release revalidation's (see priorCredits).
 */
export async function returnCredit(c: any, tenantId: string, orderId: string, thisReturn: { sku: string; qty: number }[] | null, excludeEventId: string | string[], trx?: any, after?: { created_at: Date | string; id: string }): Promise<{ posted: string; credited: string; refunded: string; mine: string }> {
  const { standalone, returns: earlierReturns } = await priorCredits(c, tenantId, orderId, excludeEventId, trx, after)
  const standaloneRefunded = standalone.reduce((s: string, r: any) => addMoney(s, r.type === "order.cancelled" ? r.payload.credit_amount : r.payload.amount), "0.000")
  const taxOrder = asInvoiced(await orderOf(c, orderId, [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA, "items.unit_price", "items.is_tax_inclusive", "items.adjustments.*", "items.tax_lines.*", "shipping_methods.id"]))
  // A return's own shipping method was never invoiced: it must not raise the ceiling.
  const { rows: returnShipping } = await pg(c).raw(`select shipping_method_id as id from order_shipping where order_id = ? and return_id is not null and deleted_at is null`, [orderId])
  taxOrder.shipping_methods = (taxOrder.shipping_methods ?? []).filter((m: any) => !returnShipping.some((r: any) => r.id === m.id))
  // One rounding basis: the posted invoice total, against each credit note rounded the same way (returnNoteValue). No tolerance.
  const posted = await invoicedTotalOf(c, tenantId, taxOrder)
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
