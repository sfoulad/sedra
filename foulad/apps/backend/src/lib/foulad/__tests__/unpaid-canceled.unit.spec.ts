import { includeCanceledParam, SaleRow, transactionRows } from "../reporting"

const row = (id: string, payment_status: string, canceled: boolean): SaleRow => ({
  kind: "order", id, reference: `#${id}`, created_at: new Date("2026-11-01T10:00:00Z"), tenant_id: "t1", handle: "shop", business: "Shop",
  channel: "website", currency_code: "bhd", environment: "production", payment_method: "cash_on_delivery", payment_status, canceled,
  gross: 1, discounts: 0, refunds: 0, shipping: 0, tax: 0, total: 1, paid: 0,
})

describe("unpaid transaction lists leave canceled orders out", () => {
  const unpaid = [row("open", "not_paid", false), row("cancelled", "not_paid", true)]
  const partial = [row("deposit", "partially_paid", false), row("cancelled-deposit", "partially_paid", true)]

  it("not_paid hides canceled rows by default", () => {
    expect(transactionRows(unpaid, "not_paid").map((r) => r.id)).toEqual(["open"])
  })
  it("partially_paid hides canceled rows by default", () => {
    expect(transactionRows(partial, "partially_paid").map((r) => r.id)).toEqual(["deposit"])
  })
  it("include_canceled=true brings them back", () => {
    expect(transactionRows(unpaid, "not_paid", true).map((r) => r.id)).toEqual(["open", "cancelled"])
  })
  it("other filters keep canceled rows (unchanged behaviour), unless include_canceled=false", () => {
    const paid = [row("p", "paid", false), row("pc", "paid", true)]
    expect(transactionRows(paid, "paid").map((r) => r.id)).toEqual(["p", "pc"])
    expect(transactionRows([...unpaid, ...paid], undefined).length).toBe(4)
    expect(transactionRows([...unpaid, ...paid], undefined, false).map((r) => r.id)).toEqual(["open", "p"])
  })
  it("parses the query parameter strictly", () => {
    expect(includeCanceledParam("true")).toBe(true)
    expect(includeCanceledParam("false")).toBe(false)
    expect(includeCanceledParam(true)).toBe(true)
    expect(includeCanceledParam("1")).toBeUndefined()
    expect(includeCanceledParam(undefined)).toBeUndefined()
  })
})
