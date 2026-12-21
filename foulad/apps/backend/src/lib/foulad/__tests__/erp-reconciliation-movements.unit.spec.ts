import { buildMovementsPage, exactAmount, movementItem, movementTotals } from "../erp/reconciliation-movements"

const r = (id: string, mv: any, type = "payment.refunded") => ({ event_id: id, type, source_id: `src_${id}`, meta: { movement: mv } })

describe("reconciliation movements (pure)", () => {
  it("keeps amounts exact: BHD to 3 decimals, never rounded, never floats", () => {
    expect(exactAmount("1250.5", "BHD")).toBe("1250.500")
    expect(exactAmount("0.001", "BHD")).toBe("0.001")
    expect(exactAmount("0.1", "BHD")).toBe("0.100")
    expect(exactAmount("1.2345", "BHD")).toBe("1.2345")
    expect(exactAmount(2, "BHD")).toBe("2.000")
    expect(exactAmount("abc", "BHD")).toBeNull()
    expect(exactAmount(undefined, "BHD")).toBeNull()
    expect(exactAmount("1e3", "BHD")).toBeNull()
  })

  it("maps a row with en/ar labels and tolerates meta as a JSON string or a missing movement", () => {
    const i = movementItem({ event_id: "e1", type: "chargeback.opened", source_id: "s", meta: JSON.stringify({ movement: { amount: "3", currency: "bhd", at: "2026-01-02T00:00:00.000Z", direction: "in" } }) })
    expect(i).toMatchObject({ amount: "3.000", currency: "BHD", direction: "in", date: "2026-01-02T00:00:00.000Z", reconciliation_status: "outstanding" })
    expect(i.type_label.ar).toBeTruthy()
    expect(i.reconciliation_status_label.ar).toBeTruthy()
    expect(movementItem({ event_id: "e2", type: "x", source_id: "s", meta: null })).toMatchObject({ amount: null, currency: null, direction: "out", date: null })
  })

  it("totals per currency exactly and never across currencies", () => {
    const items = [r("a", { amount: "0.1", currency: "BHD", direction: "out" }), r("b", { amount: "0.2", currency: "BHD", direction: "out" }), r("c", { amount: "5", currency: "USD", direction: "in" }), r("d", { amount: "x", currency: "BHD", direction: "in" })].map(movementItem)
    const { totals, unavailable } = movementTotals(items)
    expect(unavailable).toBe(1)
    expect(totals).toEqual([{ currency: "BHD", count: 2, in: "0.000", out: "0.300", net: "-0.300" }, { currency: "USD", count: 2 - 1, in: "5", out: "0", net: "5" }])
  })

  it("pages after the before cursor, caps the limit and refuses an unknown cursor", () => {
    const rows = ["e5", "e4", "e3", "e2", "e1"].map((id) => r(id, { amount: "1", currency: "BHD", direction: "out" }))
    const p = buildMovementsPage(rows, { limit: 2 })
    expect(p.items.map((i) => i.event_id)).toEqual(["e5", "e4"])
    expect(p).toMatchObject({ has_more: true, next_before: "e4", count: 5 })
    const q = buildMovementsPage(rows, { limit: 2, before: "e2" })
    expect(q.items.map((i) => i.event_id)).toEqual(["e1"])
    expect(q).toMatchObject({ has_more: false, next_before: null })
    expect(buildMovementsPage(rows, { limit: 1000 }).items).toHaveLength(5)
    expect(() => buildMovementsPage(rows, { before: "nope" })).toThrow(/page marker/)
    expect(buildMovementsPage([], {})).toMatchObject({ items: [], totals: [], count: 0, has_more: false })
  })
})
