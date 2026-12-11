jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { forecast, type ForecastInput } from "../workforce/finance-forecast"
import { buildVatPreview, previousQuarter } from "../workforce/finance-vat"
import { computeRatios } from "../workforce/finance-ratios"
import { detectRecurring } from "../workforce/finance-recurring"

const base = (o: Partial<ForecastInput> = {}): ForecastInput => ({ today: "2026-12-10", opening_cash: 1000, receivables: [], late_days: {}, instalments: [], payables: [], purchase_orders: [], recurring: [], ...o })

describe("cash forecast", () => {
  it("returns no forecast when the ledger's cash is unknown", () => {
    expect(forecast(base({ opening_cash: NaN }))).toBeNull()
    expect(forecast(base({ opening_cash: undefined as any }))).toBeNull()
  })
  it("labels itself a projection, keeps actual cash separate and discloses assumptions", () => {
    const f = forecast(base())!
    expect(f.kind).toBe("projection")
    expect(f.actual.opening_cash).toBe(1000)
    expect(f.assumptions.some((a) => a.en.includes("not included"))).toBe(true)
    expect(f.scenarios.map((s) => s.name)).toEqual(["expected", "delayed_30"])
  })
  it("collects on the due date plus the customer's usual lateness, and the delayed scenario is never better", () => {
    const f = forecast(base({ receivables: [{ invoice: "I1", customer: "Acme", due_date: "2026-12-20", outstanding: 500 }], late_days: { Acme: 10 } }))!
    expect(f.flows[0]).toMatchObject({ date: "2012-12-30".replace("2012", "2026"), amount: 500 })
    expect(f.scenarios[0].horizons[0].closing_cash).toBe(1500)
    expect(f.scenarios[1].horizons[0].closing_cash).toBe(1000)
    expect(f.scenarios[1].horizons[1].closing_cash).toBe(1500)
  })
  it("never counts a credit note as cash and excludes old overdue invoices and instalments, with the stated number of days", () => {
    const f = forecast(base({ stale_overdue_days: 45,
      receivables: [{ invoice: "CN1", customer: "A", due_date: "2026-12-01", outstanding: -100 }, { invoice: "OLD", customer: "B", due_date: "2026-09-01", outstanding: 300 }],
      instalments: [{ invoice: "P1", customer: "C", due_date: "2026-08-01", remaining: 200 }] }))!
    expect(f.scenarios[0].horizons[2].inflow).toBe(0)
    expect(f.excluded.overdue_over_stale_days).toBe(500)
    expect(f.assumptions.map((a) => a.en).join(" ")).toContain("45 days")
  })
  it("a recurring expense with a zero or negative interval cannot hang, and a weekly one counts every payment", () => {
    expect(() => forecast(base({ recurring: [{ key: "x", label: "x", next_expected: "2026-12-01", amount: 10, interval_days: 0 }] }))).not.toThrow()
    expect(forecast(base({ recurring: [{ key: "x", label: "x", next_expected: "2026-12-01", amount: 10, interval_days: -5 }] }))!.flows).toHaveLength(0)
    const weekly = forecast(base({ recurring: [{ key: "w", label: "w", next_expected: "2026-12-12", amount: 10, interval_days: 7 }] }))!
    expect(weekly.scenarios[0].horizons[2].outflow).toBe(130) // 13 weekly payments from Dec 12 to Mar 10
  })
  it("reports the lowest cash and the first day cash would go negative", () => {
    const f = forecast(base({ opening_cash: 100, payables: [{ invoice: "B1", supplier: "S", due_date: "2026-12-15", outstanding: 250 }] }))!
    expect(f.scenarios[0].first_negative_on).toBe("2026-12-15")
    expect(f.scenarios[0].lowest_cash).toBe(-150)
  })
})

describe("VAT return preview", () => {
  const vat = { total_output: 100, total_input: 40, net_payable: 60 }
  const mk = (o: any = {}) => buildVatPreview({ period_start: "2026-07-01", period_end: "2026-09-30", vat, currency: "BHD", vat_return: null, registered: true, vat_number: "200000000000003", sync: { pending: 0, dead_letter: 0 }, closed_period: null, ...o })
  it("is not available, never zero, when the ledger cannot give the VAT report", () => {
    const p = mk({ vat: null })
    expect(p.status).toBe("not_available")
    expect(p.totals).toBeNull()
  })
  it("never numbers the NBR boxes itself: without ERP's breakdown it says the lines are missing", () => {
    const p = mk()
    expect(p.lines).toBeNull()
    expect(p.missing.map((m) => m.code)).toContain("nbr_line_breakdown")
    expect(p.status).toBe("needs_attention")
    expect(p.totals).toMatchObject({ output_vat: 100, input_vat: 40, net_payable: 60, position: "payable" })
  })
  it("passes ERP's lines through untouched and is ready when nothing is missing or different", () => {
    const lines = [{ box: "x", base: 1, vat: 2 }]
    const p = mk({ vat_return: { lines, unclassified: [] } })
    expect(p.lines).toBe(lines)
    expect(p.status).toBe("ready")
  })
  it("finds discrepancies: unsynced documents, a mismatched net, VAT recorded while not registered, unclassified entries", () => {
    expect(mk({ vat_return: { lines: [] }, sync: { pending: 3, dead_letter: 1, held_closed_period: 2 } }).discrepancies.map((d) => d.code)).toEqual(expect.arrayContaining(["unsynced_pending", "unsynced_failed", "held_in_closed_period"]))
    expect(mk({ vat: { total_output: 100, total_input: 40, net_payable: 55 }, vat_return: { lines: [] } }).discrepancies.map((d) => d.code)).toContain("net_mismatch")
    expect(mk({ registered: false, vat_return: { lines: [] } }).discrepancies.map((d) => d.code)).toContain("not_registered_with_output_vat")
    expect(mk({ vat_return: { lines: [], unclassified: [{}] } }).discrepancies.map((d) => d.code)).toContain("unclassified_vat")
    expect(mk({ vat_number: null, vat_return: { lines: [] } }).missing.map((m) => m.code)).toContain("vat_number")
  })
  it("keeps preparing, filing and closing separate: never a filing, and closing needs a person after filing", () => {
    const p = mk({ vat_return: { lines: [] } })
    expect(p.not_a_filing).toBe(true)
    expect(p.filing_supported).toBe(false)
    expect(p.steps.map((s) => s.key)).toEqual(["prepare", "file", "close_period"])
    expect(p.steps[1].state).toBe("manual")
    expect(p.steps[2].state).toBe("blocked")
    expect(p.disclaimer.en).toMatch(/does not file the return/)
    const closed = mk({ closed_period: { period_start: "2026-07-01", period_end: "2026-09-30", return_reference: "R-1" } })
    expect(closed.status).toBe("already_closed")
    expect(closed.steps.find((x) => x.key === "file")!.note.en).not.toMatch(/filed/i)
    expect(closed.steps[2].state).toBe("closed")
  })
  it("finds the previous complete quarter", () => {
    expect(previousQuarter("2026-12-10")).toEqual({ start: "2026-07-01", end: "2026-09-30" })
    expect(previousQuarter("2027-01-05")).toEqual({ start: "2026-10-01", end: "2026-12-31" })
    expect(previousQuarter("2026-04-01")).toEqual({ start: "2026-01-01", end: "2026-03-31" })
  })
})

describe("financial ratios", () => {
  const inp = { days: 90, revenue: 1000, cost_of_sales: 600, operating_expenses: 200, net_income: 150, cash: 300, receivables: 200, inventory: 100, payables: 300, total_liabilities: 400, equity: 200 }
  it("computes each ratio from named components", () => {
    const r = Object.fromEntries(computeRatios(inp).map((x) => [x.key, x]))
    expect(r.gross_margin.value).toBe(40)
    expect(r.net_margin.value).toBe(15)
    expect(r.current_ratio.value).toBe(2)
    expect(r.quick_ratio.value).toBe(1.667)
    expect(r.dso.value).toBe(18)
    expect(r.dpo.value).toBe(45)
    expect(r.debt_to_equity.value).toBe(2)
    expect(r.cash_cover_days.value).toBe(33.75)
    expect(r.current_ratio.components).toEqual({ cash: 300, receivables: 200, inventory: 100, payables: 300 })
    expect(r.gross_margin.formula.en).toMatch(/cost of sales/)
  })
  it("is unknown, never zero, when a component is missing, and refuses divisions that make no sense", () => {
    const r = Object.fromEntries(computeRatios({ ...inp, inventory: null, equity: -50, revenue: 0, payables: 0 }).map((x) => [x.key, x]))
    expect(r.current_ratio.value).toBeNull()
    expect(r.current_ratio.status).toBe("unknown")
    expect(r.debt_to_equity.value).toBeNull()
    expect(r.gross_margin.value).toBeNull()
    expect(r.quick_ratio.value).toBeNull()
  })
  it("flags risk against disclosed thresholds", () => {
    const r = Object.fromEntries(computeRatios({ ...inp, cash: 10, net_income: -50 }).map((x) => [x.key, x]))
    expect(r.cash_cover_days.status).toBe("risk")
    expect(r.net_margin.status).toBe("risk")
    expect(r.net_margin.threshold.en).toMatch(/risk below 0/)
  })
})

describe("recurring expenses", () => {
  const rent = ["2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"].map((date) => ({ date, amount: 500, key: "rent", label: "Rent" }))
  it("detects a monthly expense seen at least three times and predicts the next one", () => {
    const r = detectRecurring(rent, "2026-11-15")
    expect(r).toHaveLength(1)
    expect(r[0]).toMatchObject({ cadence: "monthly", amount: 500, last_date: "2026-11-01", next_expected: "2026-12-01", missed: false, increased: false })
  })
  it("needs three occurrences and ignores irregular spending", () => {
    expect(detectRecurring(rent.slice(0, 2), "2026-11-15")).toHaveLength(0)
    const irregular = ["2026-07-03", "2026-07-20", "2026-09-30", "2026-10-02"].map((date, i) => ({ date, amount: 100 + i * 5, key: "misc", label: "Misc" }))
    expect(detectRecurring(irregular, "2026-11-15")).toHaveLength(0)
  })
  it("flags a missed payment and an increase", () => {
    expect(detectRecurring(rent, "2026-12-20")[0]).toMatchObject({ missed: true, days_overdue: 19 })
    const up = [...rent.slice(0, 4), { ...rent[4], amount: 600 }]
    expect(detectRecurring(up, "2026-11-15")[0]).toMatchObject({ increased: true, increase_pct: 20 })
  })
})

import "../capabilities"
import { getCapability } from "../registry"
import { REFERENCE, applyEdits, earliestStatementDate, editableOf, isPastOrToday } from "../workforce/actions"
describe("required edits", () => {
  const now = new Date("2026-12-10T10:00:00Z")
  it("a required field is exposed empty and refuses the run until the person fills it", () => {
    expect(editableOf("finance.vat.close_period", { return_reference: "" })[0]).toMatchObject({ field: "return_reference", required: true, empty: true })
    expect(() => applyEdits("finance.vat.close_period", { return_reference: "" }, undefined, now)).toThrow(/Fill in/)
    expect(applyEdits("finance.vat.close_period", { return_reference: "" }, { return_reference: " NBR-1/2026 " }, now).return_reference).toBe("NBR-1/2026")
    expect(() => applyEdits("finance.vat.close_period", { return_reference: "" }, { return_reference: "<x>" }, now)).toThrow(/letters, digits/)
  })
  it("dates must be real and not in the future (Bahrain time)", () => {
    expect(isPastOrToday("2026-12-10", now)).toBe(true)
    expect(isPastOrToday("2026-12-11", now)).toBe(false)
    expect(isPastOrToday("2026-12-11", new Date("2026-12-10T22:00:00Z"))).toBe(true) // already Dec 11 in Bahrain
    expect(isPastOrToday("2026-02-30", now)).toBe(false)
    expect(isPastOrToday("10/12/2026", now)).toBe(false)
    expect(() => applyEdits("finance.bank.clear", { date: "", items: [] }, { date: "2027-01-01" }, now)).toThrow(/not in the future/)
  })
  it("filing reference accepts exactly letters, digits, space and . _ / - (no colon), 3 to 64, starting with a letter or digit", () => {
    for (const ok of ["NBR-1/2026", "abc", "A1 b2", "R_1.2/3-4", "9".repeat(64)]) expect(REFERENCE.test(ok)).toBe(true)
    for (const bad of ["NBR:1", "ab", "-abc", " abc", "a".repeat(65), "R#1", "R\n1", "RÉF1", "a;b", "<x>", "a\\b"]) expect(REFERENCE.test(bad)).toBe(false)
    expect(() => applyEdits("finance.vat.close_period", { return_reference: "" }, { return_reference: "NBR:1" }, now)).toThrow(/letters, digits/)
  })
  it("a bank statement date older than 5 years is refused; the boundary day is accepted (Bahrain time)", () => {
    expect(earliestStatementDate(now)).toBe("2021-12-10")
    expect(applyEdits("finance.bank.clear", { date: "", items: [] }, { date: "2021-12-10" }, now).date).toBe("2021-12-10")
    expect(() => applyEdits("finance.bank.clear", { date: "", items: [] }, { date: "2021-12-09" }, now)).toThrow(/5 years/)
    expect(() => applyEdits("finance.bank.clear", { date: "", items: [] }, { date: "2016-12-10" }, now)).toThrow(/5 years/)
    expect(earliestStatementDate(new Date("2026-12-10T22:00:00Z"))).toBe("2021-12-11")
    expect(earliestStatementDate(new Date("2028-02-29T10:00:00Z"))).toBe("2023-03-01")
    expect(applyEdits("finance.bank.clear", { date: "", items: [] }, { date: "2026-12-10" }, now).date).toBe("2026-12-10")
  })
  it("a run with the required field absent fails with edit_required, and the capability schema refuses it too", () => {
    for (const [cap, field, input] of [["finance.vat.close_period", "return_reference", { period_start: "2026-07-01", period_end: "2026-09-30" }], ["finance.bank.clear", "date", { items: [] }]] as const) {
      let err: any
      try { applyEdits(cap, input, undefined, now) } catch (e) { err = e }
      expect(err?.code).toBe("invalid_input")
      expect(err?.details).toMatchObject({ reason: "edit_required", field })
      expect(getCapability(cap)!.input.safeParse(input).success).toBe(false)
    }
  })
  it("other capabilities are unaffected", () => {
    expect(applyEdits("memory.assignments.save", { title: "a" }, undefined, now)).toEqual({ title: "a" })
  })
})
