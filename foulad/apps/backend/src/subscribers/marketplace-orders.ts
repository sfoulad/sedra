import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { TenantScope, vendorsOfProducts } from "../lib/foulad/scope"
import { TENANT_MODULE } from "../modules/tenant"
import { MARKETPLACE_MODULE } from "../modules/marketplace"
import { isSedraMarketplace } from "../lib/foulad/architecture"

/**
 * Marketplace order split. The customer pays once (one Medusa order); each vendor
 * gets a VendorOrder share with its items, subtotal, commission and payout, which
 * scopes what the vendor sees and can fulfil. Status follows fulfilment/cancel events.
 */
export default async function marketplaceOrders({ event, container }: SubscriberArgs<{ id?: string; order_id?: string }>) {
  const orderId = event.data.order_id ?? event.data.id
  if (!orderId) return
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const mk: any = container.resolve(MARKETPLACE_MODULE)
  const { data: [order] }: any = await query.graph({
    entity: "order",
    fields: ["id", "status", "currency_code", "sales_channel_id", "items.id", "items.product_id", "items.quantity", "items.unit_price", "items.detail.fulfilled_quantity"],
    filters: { id: orderId },
  })
  if (!order) return
  if (!order.sales_channel_id) return
  const tenantId = await TenantScope.tenantOfSalesChannel(container, order.sales_channel_id)
  if (!tenantId) return
  const tenant = await (container.resolve(TENANT_MODULE) as any).retrieveTenant(tenantId)
  if (tenant.mode !== "marketplace") return

  if (event.name === "order.placed") {
    const groups = new Map<string, any[]>()
    const vendorOf = await vendorsOfProducts(container, (order.items ?? []).map((i: any) => i.product_id))
    for (const item of order.items ?? []) {
      const vendorId = item.product_id ? vendorOf.get(item.product_id) ?? null : null
      if (!vendorId) continue // operator-owned product
      groups.set(vendorId, [...(groups.get(vendorId) ?? []), item])
    }
    for (const [vendorId, items] of groups) {
      const [existing] = await mk.listVendorOrders({ order_id: order.id, vendor_id: vendorId }, { take: 1 })
      if (existing) continue // idempotent on event redelivery
      const [vendor] = await mk.listVendors({ id: vendorId }, { take: 1 })
      // Commission basis: vendor line value (unit price x quantity), before order-level discounts, shipping and VAT.
      const subtotal = items.reduce((s: any, i: any) => MathBN.add(s, MathBN.mult(i.unit_price ?? 0, i.quantity ?? 0)), MathBN.convert(0))
      const commission = MathBN.div(MathBN.mult(subtotal, vendor?.commission_rate ?? 0), 100)
      await mk.createVendorOrders({
        tenant_id: tenantId, vendor_id: vendorId, order_id: order.id, item_ids: items.map((i: any) => i.id),
        currency_code: order.currency_code, subtotal, commission, payout: MathBN.sub(subtotal, commission), status: "open",
        commission_rate: Number(vendor?.commission_rate ?? 0), commission_basis: "vendor_line_subtotal",
        commission_recipient: isSedraMarketplace(tenant) ? "sedra" : "operator", settlement_status: "pending",
      })
    }
    return
  }

  const shares = await mk.listVendorOrders({ order_id: order.id }, { take: 100 })
  for (const s of shares) {
    let status = s.status
    if (event.name === "order.canceled") status = "canceled"
    else {
      const mine = (order.items ?? []).filter((i: any) => (s.item_ids as string[]).includes(i.id))
      if (mine.length && mine.every((i: any) => Number(i.detail?.fulfilled_quantity ?? 0) >= Number(i.quantity))) status = "fulfilled"
    }
    if (status !== s.status) {
      const settlement = s.settlement_status === "settled" ? "settled" : status === "canceled" ? "reversed" : status === "fulfilled" ? "payable" : "pending"
      await mk.updateVendorOrders({ id: s.id, status, settlement_status: settlement })
    }
  }
}

export const config: SubscriberConfig = { event: ["order.placed", "order.canceled", "order.fulfillment_created"] }
