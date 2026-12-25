import { returnedValue, summariseSales } from "../currency-reports"

const item = (detail: any = {}, extra: any = {}) => ({ title: "Mug", quantity: 2, unit_price: 4.995, tax_lines: [{ rate: 10 }], adjustments: [], detail, ...extra })
// 2 mugs at 4.995 + 10% VAT = 10.989, plus a 12.5 lamp + VAT = 13.75; one mug returned: Medusa's total drops to 19.2445.
const order = (total: number, detail: any, refunded: number) => ({
  id: "o", currency_code: "bhd", status: "completed", created_at: "2026-12-01T00:00:00Z", total,
  items: [item(detail), { title: "Lamp", quantity: 1, unit_price: 12.5, tax_lines: [{ rate: 10 }], adjustments: [], detail: {} }],
  payment_collections: [{ refunded_amount: refunded }],
})

describe("sales summary after a return", () => {
  const range = [new Date("2026-12-01"), new Date("2026-12-02")] as const
  it("subtracts a returned and refunded item once", () => {
    const s: any = summariseSales([order(19.2445, { return_received_quantity: 1 }, 5.495)], ...range)
    expect(s.currencies[0]).toMatchObject({ revenue: "24.739", refunded: "5.495", net_revenue: "19.244" })
  })
  it("adds nothing back without a refund (unpaid order), and only up to a partial refund", () => {
    const only = (refunded: number) => ({ ...order(0, {}, refunded), items: [{ title: "Box", quantity: 1, unit_price: 10, tax_lines: [], adjustments: [], detail: { return_received_quantity: 1 } }] })
    expect((summariseSales([only(0)], ...range) as any).currencies[0]).toMatchObject({ revenue: "0.000", net_revenue: "0.000" })
    expect((summariseSales([only(4)], ...range) as any).currencies[0]).toMatchObject({ revenue: "4.000", refunded: "4.000", net_revenue: "0.000" })
    expect((summariseSales([only(10)], ...range) as any).currencies[0]).toMatchObject({ revenue: "10.000", net_revenue: "0.000" })
  })
  it("counts damaged (dismissed) units and discounts exactly", () => {
    const i = item({ return_dismissed_quantity: 1 }, { adjustments: [{ amount: 1 }] })
    expect(returnedValue({ items: [i] }).toString()).toBe("4.9445")
  })
  it("adds nothing without a return, or for a vendor share", () => {
    expect(returnedValue({ items: [item({ return_requested_quantity: 1 })] }).toString()).toBe("0")
    expect(returnedValue({ vendor_share: {}, items: [item({ return_received_quantity: 1 })] }).toString()).toBe("0")
  })
})
