import { RETURNED_ORDERS_CAP, returnedAddBacks } from "../sales-aggregates"

jest.mock("../scope", () => ({ TenantScope: {} }))

const money = (value: string) => ({ value, precision: 20 })
const order = (id: string, refunded: string) => ({ id, currency_code: "bhd", day: "2026-12-01", refunded })
// 2 mugs at 4.995 + 10% VAT, one received back.
const item = (order_id: string, over: any = {}) => ({ order_id, item_id: `i_${order_id}`, version: 1, raw_quantity: money("2"), raw_unit_price: money("4.995"), is_tax_inclusive: false, raw_return_received_quantity: money("1"), raw_return_dismissed_quantity: money("0"), ...over })

/** A fake query runner answering the four statements of returnedAddBacks in order. */
const fake = (orders: any[], items: any[], taxes: any[] = [{ item_id: "i_a", raw_rate: money("10") }]) => {
  const answers = [orders, items, taxes, []]
  return { raw: jest.fn(async () => ({ rows: answers.shift() ?? [] })) }
}

describe("returned goods in the exact sales aggregation", () => {
  it("adds back the returned value up to the refunded amount, in exact decimals", async () => {
    const full = await returnedAddBacks(fake([order("a", "5.4945")], [item("a")]), "true", [])
    expect(full).toMatchObject({ invalid: 0, capped: false })
    expect(full.backs.map((b) => b.add.toString())).toEqual(["5.4945"])
    const part = await returnedAddBacks(fake([order("a", "2")], [item("a")]), "true", [])
    expect(part.backs.map((b) => b.add.toString())).toEqual(["2"])
    const none = await returnedAddBacks(fake([order("a", "0")], [item("a")]), "true", [])
    expect(none.backs.map((b) => b.add.toString())).toEqual(["0"])
  })
  it("makes no further statements when no order has returned units", async () => {
    const q = fake([], [])
    expect(await returnedAddBacks(q, "true", [])).toMatchObject({ backs: [], invalid: 0, capped: false })
    expect(q.raw).toHaveBeenCalledTimes(1)
  })
  it("declares itself capped past the order cap, and counts an unreadable amount as invalid, never as 0", async () => {
    const many = Array.from({ length: RETURNED_ORDERS_CAP + 1 }, (_, i) => order(`o${i}`, "1"))
    expect(await returnedAddBacks(fake(many, []), "true", [])).toMatchObject({ capped: true, backs: [] })
    const bad = await returnedAddBacks(fake([order("a", "5")], [item("a", { raw_unit_price: money("abc") })]), "true", [])
    expect(bad).toMatchObject({ invalid: 1, backs: [] })
  })
})
