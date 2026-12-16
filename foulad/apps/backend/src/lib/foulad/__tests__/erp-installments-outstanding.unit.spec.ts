import { outstandingOf } from "../erp/installments"

const data = { overdue_total_bhd: "40.000", plans: [
  { invoice: "INV-1", order_id: "order01", customer: "A", currency: "BHD", instalments: [
    { due_date: "2026-11-01", amount: "50.000", paid: "50.000", status: "paid" },
    { due_date: "2026-12-01", amount: "40.000", paid: "0.000", status: "overdue" },
    { due_date: "2027-01-01", amount: "40.000", paid: "10.000", status: "partial" } ] },
  { invoice: "INV-2", order_id: null, customer: "B", currency: "BHD", instalments: [{ due_date: "2026-12-20", amount: "30.000", paid: "0.000", status: "upcoming" }] } ] }

describe("outstanding instalments", () => {
  it("lists unpaid instalments by due date with remaining amounts and counts", () => {
    const r = outstandingOf(data)
    expect(r.instalments.map((x) => [x.invoice, x.due_date, x.remaining])).toEqual([["INV-1", "2026-12-01", "40.000"], ["INV-2", "2026-12-20", "30.000"], ["INV-1", "2027-01-01", "30.000"]])
    expect(r.counts).toEqual({ overdue: 1, upcoming: 1, partial: 1 })
    expect(r.overdue_total_bhd).toBe("40.000")
  })
  it("filters by status and tolerates empty data", () => {
    expect(outstandingOf(data, "overdue").instalments).toHaveLength(1)
    expect(outstandingOf(undefined).instalments).toEqual([])
  })
})
