import { scheduleOf, termsOf } from "../erp/installments"
import { buildInvoicedEvent, erpContractViolation } from "../erp/events"

const order = (metadata?: unknown) => ({
  id: "order01HZZ", currency_code: "bhd", created_at: "2026-12-10T08:00:00Z", metadata,
  items: [{ id: "i1", variant_id: "v1", quantity: 1, subtotal: 100, tax_total: 10, adjustments: [], variant: { sku: "SKU1" } }],
  shipping_methods: [], total: 110,
})

describe("instalments over the existing ERP payment_plan", () => {
  it("splits the invoice into equal instalments that add up exactly, the last one carrying the remainder", () => {
    const rows = scheduleOf({ count: 3, interval_days: 30 }, "2026-12-10", 100, "bhd")
    expect(rows.map((r) => r.due_date)).toEqual(["2026-12-10", "2027-01-09", "2027-02-08"])
    expect(rows.map((r) => r.amount)).toEqual([33.333, 33.333, 33.334])
    expect(Math.round(rows.reduce((s, r) => s + r.amount, 0) * 1000)).toBe(100000)
  })

  it("ignores missing or invalid terms", () => {
    expect(termsOf(undefined)).toBeNull()
    expect(termsOf({ installments: { count: 1, interval_days: 30 } })).toBeNull()
    expect(termsOf({ installments: { count: 4, interval_days: 3 } })).toBeNull()
    expect(termsOf({ installments: { count: 4, interval_days: 30 } })).toEqual({ count: 4, interval_days: 30 })
  })

  it("adds a payment_plan to order.invoiced only when the order has terms, and it passes the contract mirror", () => {
    const plain = buildInvoicedEvent(order(), { vatRegistered: true })
    expect(plain.ok && (plain.event as any).payment_plan).toBeUndefined()
    const built = buildInvoicedEvent(order({ installments: { count: 4, interval_days: 30 } }), { vatRegistered: true })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const plan = (built.event as any).payment_plan
    expect(plan).toHaveLength(4)
    expect(plan[0].due_date).toBe("2026-12-10")
    expect(Math.round(plan.reduce((s: number, r: any) => s + r.amount, 0) * 1000)).toBe(Math.round(built.core.expected_invoice_total * 1000))
    expect(erpContractViolation(built.event)).toBeNull()
    expect(erpContractViolation({ ...built.event, payment_plan: [plan[0]] })).toMatch(/payment_plan/)
  })
})
