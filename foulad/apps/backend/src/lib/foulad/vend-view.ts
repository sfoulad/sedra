import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * How a vending transaction is shown (devices.vends.list). A vend row only carries order_id after payment is confirmed
 * (devices.ts confirmVendPayment creates the order from the cart, then stores order_id), so a vend that is not paid yet has no order
 * by design, and a vend whose order_id write was lost after the order was created is recovered through the cart's order link.
 * `order_display_id` is the number people know (#12); `order_reference_reason` says why there is no order reference instead of a
 * silent null.
 */
export type VendOrderReason = "not_paid_yet" | "cancelled_before_payment" | "order_not_found"

/** Statuses a vend only reaches after its order was created. */
const AFTER_PAYMENT = new Set(["paid", "dispensed", "dispense_failed", "refund_requested", "refunded"])

export function vendOrderReason(status: string, hasOrder: boolean): VendOrderReason | null {
  if (hasOrder) return null
  if (status === "created") return "not_paid_yet"
  if (status === "cancelled") return "cancelled_before_payment"
  return AFTER_PAYMENT.has(status) ? "order_not_found" : "not_paid_yet"
}

export function vendView(v: any, order: { id: string; display_id: number | null } | null) {
  return {
    id: v.id, device_id: v.device_id, status: v.status,
    order_id: order?.id ?? null, order_display_id: order?.display_id ?? null, order_reference_reason: vendOrderReason(v.status, !!order),
    amount: v.amount ? Number(v.amount) : null, currency_code: v.currency_code, failure_reason: v.failure_reason, created_at: v.created_at,
  }
}

/** Resolves each vend's order (display number included). Only the vend rows' own order ids and carts are read, so a business never reaches another's order. */
export async function vendViews(container: any, rows: any[]) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const orderOf = new Map<string, string>()
  for (const v of rows) if (v.order_id) orderOf.set(v.id, v.order_id)
  const lost = rows.filter((v) => !v.order_id && v.cart_id && AFTER_PAYMENT.has(v.status))
  if (lost.length) {
    const { data } = await query.graph({ entity: "order_cart", fields: ["order_id", "cart_id"], filters: { cart_id: lost.map((v) => v.cart_id) } })
    for (const v of lost) { const l = (data as any[]).find((x) => x.cart_id === v.cart_id); if (l?.order_id) orderOf.set(v.id, l.order_id) }
  }
  const ids = [...new Set(orderOf.values())]
  const found = new Map<string, any>()
  if (ids.length) {
    const { data } = await query.graph({ entity: "order", fields: ["id", "display_id"], filters: { id: ids } })
    for (const o of data as any[]) found.set(o.id, o)
  }
  return rows.map((v) => {
    const id = orderOf.get(v.id)
    const o = id ? found.get(id) : null
    // A stored order id whose order no longer exists still reads as an order the vend belongs to (id kept), with no display number.
    return vendView(v, o ? { id: o.id, display_id: o.display_id ?? null } : id ? { id, display_id: null } : null)
  })
}
