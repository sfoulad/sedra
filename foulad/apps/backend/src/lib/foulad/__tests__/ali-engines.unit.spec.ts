import { changePct, dailyStats, daysOfCover, reorderPlan, roundUp, transferQty, zFor } from "../workforce/ops-engines"

describe("ops engines", () => {
  it("z follows the service level and is monotonic", () => {
    expect(zFor(95)).toBeCloseTo(1.645, 3)
    expect(zFor(90)).toBeCloseTo(1.282, 3)
    expect(zFor(92.5)).toBeGreaterThan(zFor(90))
    expect(zFor(92.5)).toBeLessThan(zFor(95))
  })
  it("daily stats count zero days", () => {
    expect(dailyStats([])).toEqual({ mean: 0, sd: 0 })
    const s = dailyStats([0, 0, 4, 0])
    expect(s.mean).toBe(1)
    expect(s.sd).toBeCloseTo(1.732, 3)
  })
  it("days of cover is null without demand and never negative", () => {
    expect(daysOfCover(10, 0)).toBeNull()
    expect(daysOfCover(10, 2)).toBe(5)
    expect(daysOfCover(-3, 2)).toBe(0)
  })
  it("reorder plan: point = lead demand + safety, quantity up to the cover days, rounded to the multiple", () => {
    const p = reorderPlan({ rate: 2, sd: 0, available: 10, lead_days: 7, order_cover_days: 30, service_pct: 95, multiple: 12 })
    expect(p.reorder_point).toBe(14)
    expect(p.order_up_to).toBe(74)
    expect(p.reorder_now).toBe(true)
    expect(p.suggested_qty).toBe(72) // 74 - 10 = 64 -> 72
    const none = reorderPlan({ rate: 2, sd: 0, available: 20, lead_days: 7, order_cover_days: 30, service_pct: 95, multiple: 1 })
    expect(none).toMatchObject({ reorder_now: false, suggested_qty: 0 })
    expect(reorderPlan({ rate: 0, sd: 0, available: 0, lead_days: 7, order_cover_days: 30, service_pct: 95, multiple: 1 }).suggested_qty).toBe(0)
  })
  it("safety stock grows with variability", () => {
    const a = reorderPlan({ rate: 2, sd: 0, available: 0, lead_days: 9, order_cover_days: 0, service_pct: 95, multiple: 1 })
    const b = reorderPlan({ rate: 2, sd: 2, available: 0, lead_days: 9, order_cover_days: 0, service_pct: 95, multiple: 1 })
    expect(b.safety_stock).toBeGreaterThan(a.safety_stock)
  })
  it("helpers", () => {
    expect(roundUp(13, 12)).toBe(24)
    expect(changePct(10, 12)).toBe(20)
    expect(changePct(0, 5)).toBeNull()
    expect(transferQty(20, 1, { short_units: 3, min: 2 })).toBe(8)
    expect(transferQty(4, 1, { short_units: 3, min: 2 })).toBe(0)
    expect(transferQty(20, 9, { short_units: 3, min: 2 })).toBe(0)
  })
})
