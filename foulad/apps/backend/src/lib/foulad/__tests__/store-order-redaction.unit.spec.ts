import { redactStoreOrderBody, storeOrderMetadataRedaction } from "../store-order-redaction"

/** Shoppers never receive the merchant's internal note or other staff-only order metadata from the store API. */
describe("store order metadata redaction", () => {
  const order = { id: "order_1", metadata: { note: "call before delivery, rude last time", sedra_building_contribution: { at: "x" }, sedra_delivery: { area: "Seef" } } }

  it("removes staff-only keys from a single order and keeps the shopper's own metadata", () => {
    const out = redactStoreOrderBody({ order })
    expect(out.order.metadata).toEqual({ sedra_delivery: { area: "Seef" } })
    expect(order.metadata.note).toBeDefined() // the stored object is not mutated
  })

  it("removes them from every order in a list", () => {
    const out = redactStoreOrderBody({ orders: [order, { id: "order_2", metadata: null }, { id: "order_3" }], count: 3 })
    expect(out.orders[0].metadata).toEqual({ sedra_delivery: { area: "Seef" } })
    expect(out.orders[1]).toEqual({ id: "order_2", metadata: null })
    expect(out.orders[2]).toEqual({ id: "order_3" })
    expect(out.count).toBe(3)
  })

  it("leaves other bodies alone", () => {
    expect(redactStoreOrderBody({ message: "Not found" })).toEqual({ message: "Not found" })
    expect(redactStoreOrderBody(null)).toBeNull()
  })

  it("the middleware wraps res.json", () => {
    const sent: any[] = []
    const res: any = { json: (b: any) => { sent.push(b); return res } }
    const next = jest.fn()
    storeOrderMetadataRedaction()({}, res, next)
    expect(next).toHaveBeenCalled()
    res.json({ order })
    expect(sent[0].order.metadata.note).toBeUndefined()
  })
})
