jest.mock("../scope", () => ({ TenantScope: {} }))
import { erpContractViolation } from "../erp/events"
import { buildOpeningEvent, openingEventId } from "../erp/opening"

const order = (o: any = {}) => ({ id: "order_01ABCDEF", currency_code: "bhd", created_at: "2026-11-01T10:00:00Z", total: "25.500", customer_id: "cus_1", customer: { first_name: "Sam", last_name: "Q" }, ...o })

describe("opening receivables", () => {
  it("is the total less what was paid before the books, one event id per order", () => {
    const b: any = buildOpeningEvent(order(), "10.000", {})
    expect(b.ok).toBe(true)
    expect(b.event).toMatchObject({ type: "opening.receivable", event_id: openingEventId("order_01ABCDEF"), order_id: "order_01ABCDEF", amount: 15.5, customer_id: "cus_1", date: "2026-11-01" })
    expect(erpContractViolation(b.event)).toBeNull()
  })
  it("uses the walk-in party without a customer", () => {
    const b: any = buildOpeningEvent(order({ customer_id: null, customer: null }), "0", {})
    expect(b.event.walkin_key).toBe("walkin")
    expect(b.event.customer_id).toBeUndefined()
    expect(erpContractViolation(b.event)).toBeNull()
  })
  it("sends nothing for settled, cancelled and non-BHD orders", () => {
    expect(buildOpeningEvent(order(), "25.500", {})).toMatchObject({ ok: false, reason: "settled" })
    expect(buildOpeningEvent(order(), "30.000", {})).toMatchObject({ ok: false, reason: "settled" })
    expect(buildOpeningEvent(order({ canceled_at: "2026-11-02" }), "0", {})).toMatchObject({ ok: false, reason: "cancelled" })
    expect(buildOpeningEvent(order({ currency_code: "usd" }), "0", {})).toMatchObject({ ok: false, reason: "unsupported_currency" })
  })
  it("the contract mirror refuses unknown fields and a missing party", () => {
    expect(erpContractViolation({ type: "opening.receivable", event_id: "ord_x1234567:opening", order_id: "order_01ABCDEF", date: "2026-11-01", amount: 1, customer_id: "c1", extra: 1 })).toMatch(/unknown field/)
    expect(erpContractViolation({ type: "opening.receivable", event_id: "ord_x1234567:opening", order_id: "order_01ABCDEF", date: "2026-11-01", amount: 1 })).toMatch(/exactly one/)
  })
})
