import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

/**
 * How many orders applied each promotion code. Medusa 2.x keeps no usage counter on the promotion itself (campaign_budget.used
 * exists only for a promotion with a budget), so the authoritative record is what orders actually carry: the code on their
 * line item and shipping method adjustments. Discount codes are tenant-prefixed, so a code identifies one business's promotion.
 * Canceled orders still count: the code was used and the record is kept.
 */
export async function promotionUsage(c: any, codes: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(codes.map((x) => [x, 0]))
  if (!codes.length) return out
  const q = c.resolve(ContainerRegistrationKeys.QUERY)
  const om = c.resolve(Modules.ORDER)
  const wanted = new Set(codes)
  const orders = new Map<string, Set<string>>()
  const note = (orderId: string, code: unknown) => {
    if (typeof code !== "string" || !wanted.has(code)) return
    ;(orders.get(code) ?? orders.set(code, new Set()).get(code)!).add(orderId)
  }
  // The adjustments carrying the code, then the orders that own those lines (a nested adjustments filter is not supported by the order graph).
  const lines = [...new Set<string>((await om.listOrderLineItemAdjustments({ code: codes }, { select: ["id", "code", "item_id"] })).map((a: any) => a.item_id).filter(Boolean))]
  const methods = [...new Set<string>((await om.listOrderShippingMethodAdjustments({ code: codes }, { select: ["id", "code", "shipping_method_id"] })).map((a: any) => a.shipping_method_id).filter(Boolean))]
  for (let k = 0; k < lines.length; k += 200) {
    const { data } = await q.graph({ entity: "order", fields: ["id", "items.id", "items.adjustments.code"], filters: { items: { id: lines.slice(k, k + 200) } } })
    for (const o of data as any[]) for (const it of o.items ?? []) for (const a of it.adjustments ?? []) note(o.id, a.code)
  }
  for (let k = 0; k < methods.length; k += 200) {
    const { data } = await q.graph({ entity: "order", fields: ["id", "shipping_methods.id", "shipping_methods.adjustments.code"], filters: { shipping_methods: { shipping_method_id: methods.slice(k, k + 200) } } })
    for (const o of data as any[]) for (const sm of o.shipping_methods ?? []) for (const a of sm.adjustments ?? []) note(o.id, a.code)
  }
  for (const [code, set] of orders) out.set(code, set.size)
  return out
}
