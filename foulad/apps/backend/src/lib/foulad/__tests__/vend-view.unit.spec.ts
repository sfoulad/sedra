import { vendOrderReason, vendView, vendViews } from "../vend-view"

const vend = (over: any) => ({ id: "vend_1", device_id: "dev_1", tenant_id: "ten_1", cart_id: "cart_1", order_id: null, status: "created", amount: "1.5", currency_code: "bhd", failure_reason: null, created_at: "2026-12-01", ...over })
const containerOf = (links: any[], orders: any[]) => ({
  resolve: () => ({ graph: async ({ entity, filters }: any) => ({ data: entity === "order_cart" ? links.filter((l) => ([] as any[]).concat(filters.cart_id).includes(l.cart_id)) : orders.filter((o) => ([] as any[]).concat(filters.id).includes(o.id)) }) }),
})

describe("devices.vends.list order reference", () => {
  it("says why there is no order instead of a silent null", () => {
    expect(vendOrderReason("created", false)).toBe("not_paid_yet")
    expect(vendOrderReason("cancelled", false)).toBe("cancelled_before_payment")
    for (const s of ["paid", "dispensed", "dispense_failed", "refund_requested", "refunded"]) expect(vendOrderReason(s, false)).toBe("order_not_found")
    expect(vendOrderReason("paid", true)).toBeNull()
  })

  it("keeps every published field and adds the order number", () => {
    expect(vendView(vend({ status: "dispensed", order_id: "order_1" }), { id: "order_1", display_id: 12 })).toEqual({
      id: "vend_1", device_id: "dev_1", status: "dispensed", order_id: "order_1", order_display_id: 12, order_reference_reason: null, amount: 1.5, currency_code: "bhd", failure_reason: null, created_at: "2026-12-01",
    })
  })

  it("resolves the order number for a stored order id, for paid, failed and refunded vends alike", async () => {
    const rows = [vend({ id: "v1", status: "dispensed", order_id: "order_1" }), vend({ id: "v2", status: "refunded", order_id: "order_2" }), vend({ id: "v3", status: "dispense_failed", order_id: "order_3" })]
    const out = await vendViews(containerOf([], [{ id: "order_1", display_id: 1 }, { id: "order_2", display_id: 2 }, { id: "order_3", display_id: 3 }]), rows)
    expect(out.map((v) => [v.order_id, v.order_display_id, v.order_reference_reason])).toEqual([["order_1", 1, null], ["order_2", 2, null], ["order_3", 3, null]])
  })

  it("recovers a paid vend whose order_id was never stored through the cart's order link", async () => {
    const out = await vendViews(containerOf([{ cart_id: "cart_9", order_id: "order_9" }], [{ id: "order_9", display_id: 9 }]), [vend({ id: "v9", cart_id: "cart_9", status: "paid" })])
    expect(out[0]).toMatchObject({ order_id: "order_9", order_display_id: 9, order_reference_reason: null })
  })

  it("an unpaid or cancelled vend has no order and an explicit reason; a paid vend with no order anywhere is order_not_found", async () => {
    const out = await vendViews(containerOf([], []), [vend({ id: "a", status: "created" }), vend({ id: "b", status: "cancelled" }), vend({ id: "c", status: "paid" })])
    expect(out.map((v) => [v.order_id, v.order_reference_reason])).toEqual([[null, "not_paid_yet"], [null, "cancelled_before_payment"], [null, "order_not_found"]])
  })

  it("a stored order id whose order is gone keeps the id and has no number", async () => {
    const out = await vendViews(containerOf([], []), [vend({ status: "dispensed", order_id: "order_x" })])
    expect(out[0]).toMatchObject({ order_id: "order_x", order_display_id: null, order_reference_reason: null })
  })

  it("does not look up carts of unpaid vends", async () => {
    let asked = 0
    const c = { resolve: () => ({ graph: async () => { asked++; return { data: [] } } }) }
    await vendViews(c, [vend({ status: "created" }), vend({ status: "cancelled" })])
    expect(asked).toBe(0)
  })
})
