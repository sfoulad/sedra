import {
  buildCancelledEvent, buildCapturedEvent, buildChargebackEvent, buildCustomerEvent, buildDeliveryItemEvent, buildDepositEvent, buildInvoicedEvent, buildProductEvent, buildProfile,
  buildRefundedEvent, buildReturnedEvent, buildSettledEvent, profileEventId,
} from "../erp/events"

/** One realistic sample of every ERP event type, built by the real builders (used by the contract fixture test). */
export const sampleOrder = (over: any = {}) => ({
  id: "order_01ABC", currency_code: "bhd", created_at: "2026-12-03T22:30:00.000Z", customer_id: "cus_1", total: 11.55,
  customer: { first_name: "Test", last_name: "Shopper" },
  items: [
    { id: "ordli_1", product_id: "prod_1", quantity: 2, variant_id: "variant_1", variant_sku: "SYN-WIDGET", subtotal: 9.99, discount_subtotal: 0, tax_total: 0.999 },
    { id: "ordli_2", product_id: "prod_2", quantity: 3, variant_id: "variant_2", variant_sku: null, subtotal: 1, discount_subtotal: 0.1, tax_total: 0.09 },
  ],
  shipping_methods: [{ amount: 0.5, subtotal: 0.5, discount_subtotal: 0, tax_total: 0.05 }],
  ...over,
})

export function sampleEvents(): Record<string, any> {
  const tz = { timeZone: "Asia/Bahrain" }
  const ok = <T extends { ok: boolean }>(b: T): any => {
    if (!b.ok) throw new Error("sample did not build")
    return (b as any).event
  }
  const order = sampleOrder()
  return {
    "order.invoiced": ok(buildInvoicedEvent(order, { ...tz, vatRegistered: true })),
    "order.invoiced.walkin": ok(buildInvoicedEvent(sampleOrder({ customer_id: null, customer: null }), { ...tz, vatRegistered: false })),
    "payment.captured": ok(buildCapturedEvent({ id: "pay_1", currency_code: "bhd", amount: 5.495, provider_id: "pp_tap_sedra", captures: [{ amount: 5.495, created_at: "2026-12-04T08:00:00Z" }] }, "order_01ABC", tz)),
    "order.cancelled": ok(buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd", canceled_at: "2026-12-05T08:00:00Z" }, tz)),
    "order.returned": ok(buildReturnedEvent(order, { id: "return_01XYZ", received_at: "2026-12-06T08:00:00Z", items: [{ item_id: "ordli_1", received_quantity: 1 }] }, tz)),
    "payment.refunded": ok(buildRefundedEvent({ id: "refund_01R", amount: "4.995", created_at: "2026-12-06T09:00:00Z" }, "order_01ABC", "bhd", tz)),
    "deposit.received": ok(buildDepositEvent({ id: "pay_dep1", currency_code: "bhd", amount: 3, captures: [{ amount: 3, created_at: "2026-12-04T08:00:00Z" }] }, { customer_id: "cus_1", customer_name: "Test Shopper" }, tz)),
    "payout.settled": ok(buildSettledEvent({ provider: "tap", reference: "settle_2026_12_07", amount: 120.5, settled_at: "2026-12-07T05:00:00Z" }, tz)),
    "chargeback.opened": ok(buildChargebackEvent({ id: "dsp_01", order_id: "order_01ABC", provider: "tap", amount: 5.495, fee: 2, opened_at: "2026-12-08T05:00:00Z" }, tz)),
    "product.upserted": ok(buildProductEvent({ id: "prod_1", title: "Synthetic Widget", metadata: { title_ar: "أداة" }, categories: [{ name: "Widgets" }] }, { id: "variant_1", sku: "SYN-WIDGET", title: "Large", manage_inventory: true }, 1)),
    "product.upserted.delivery": buildDeliveryItemEvent(1),
    "customer.upserted": ok(buildCustomerEvent({ id: "cus_1", first_name: "Test", last_name: "Shopper", company_name: "", metadata: {}, addresses: [{ is_default_billing: true, address_1: "Building 1", city: "Manama", postal_code: "123" }] }, 1)),
    "customer.upserted.company": ok(buildCustomerEvent({ id: "cus_2", first_name: "A", last_name: "B", company_name: "Gulf Trading WLL", metadata: { vat_number: "200000000000003", name_ar: "الخليج" }, addresses: [] }, 3)),
    "profile.updated": (() => {
      const p = buildProfile({ tenant: { name: "Synthetic Trading" }, vat: { registered: true, number: "200000000000003" }, names: { legal_en: "Synthetic Trading WLL", trading_en: "Synthetic" }, cr_number: "123456-1", address: { line1: "Building 1, Road 2", city: "Manama" }, phone: "+97333334444", email: "ops@example.com" }, 2)
      if (!p.ok) throw new Error("profile")
      return { type: "profile.updated", event_id: profileEventId("sb0123abcd", 2), profile: p.profile }
    })(),
  }
}
