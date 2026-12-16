import { erpContractViolation } from "../erp/events"
import { buildAssetEvent, buildBudgetEvent, buildCostCenterEvent, eventIdFor } from "../erp/purchasing"

const actor = { type: "user", id: "u1" }
const id = (t: any) => eventIdFor(t, "ten_1", actor, "key-12345678")

describe("ERP cost centers, assets and budgets contracts", () => {
  it("builds events exactly as ERP validates them", () => {
    expect(buildCostCenterEvent(id("cost_center.upserted"), { code: "OPS", name_en: "Operations" })).toMatchObject({ type: "cost_center.upserted", code: "OPS" })
    expect(buildAssetEvent(id("asset.acquired"), { date: "2026-12-01", name: "Oven", category: "equipment", cost: "1200.500", salvage_value: 0, useful_life_months: 60, cost_center: "OPS" })).toMatchObject({ cost: 1200.5, salvage_value: 0, useful_life_months: 60, cost_center: "OPS" })
    expect(buildBudgetEvent(id("budget.set"), { category: "rent", year: 2027, amount: "6000" })).toEqual({ type: "budget.set", event_id: id("budget.set"), category: "rent", year: 2027, amount: 6000 })
  })
  it("refuses what ERP would refuse", () => {
    const a = { date: "2026-12-01", name: "Oven", category: "equipment", cost: "100", useful_life_months: 60 }
    expect(() => buildAssetEvent(id("asset.acquired"), { ...a, category: "boat" })).toThrow(/category/)
    expect(() => buildAssetEvent(id("asset.acquired"), { ...a, useful_life_months: 2 })).toThrow(/useful_life_months/)
    expect(() => buildAssetEvent(id("asset.acquired"), { ...a, salvage_value: "100" })).toThrow(/salvage_value/)
    expect(() => buildAssetEvent(id("asset.acquired"), { ...a, cost: "1.2345" })).toThrow()
    expect(() => buildAssetEvent(id("asset.acquired"), { ...a, date: "2026-02-30" })).toThrow(/date/)
    expect(() => buildBudgetEvent(id("budget.set"), { category: "fun", year: 2027, amount: 1 })).toThrow(/category/)
    expect(() => buildBudgetEvent(id("budget.set"), { category: "rent", year: 1999, amount: 1 })).toThrow(/year/)
    expect(() => buildCostCenterEvent(id("cost_center.upserted"), { code: "A", name_en: "x", parent_code: "A" })).toThrow(/parent_code/)
    expect(erpContractViolation({ type: "budget.set", event_id: id("budget.set"), category: "rent", year: 2027, amount: 1, extra: 1 })).toMatch(/unknown field/)
  })
})
