import { rankProducts } from "../currency-reports"
import { feedAmountsDiffer } from "../erp/feed"
import { transactionOrder } from "../reporting"
import { loadForecastInputs } from "../workforce/finance-loaders"

const p = (title: string, currency_code: string, units: number, revenue: number) => ({ title, currency_code, units, revenue })
const t = (id: string, currency_code: string, total: string) => ({ id, currency_code, total, created_at: new Date("2026-12-01") })

describe("best sellers", () => {
  const rows = [p("yen", "jpy", 1, 5000), p("tea", "bhd", 9, 100.125), p("cup", "bhd", 2, 100.126), p("pen", "usd", 5, 7)]
  it("ranks revenue within each currency, never across, and never exceeds the limit", () => {
    expect(rankProducts(rows, "revenue", 3).map((r) => r.title)).toEqual(["cup", "yen", "pen"])
    expect(rankProducts(rows, "revenue", 10).map((r) => r.title)).toEqual(["cup", "tea", "yen", "pen"])
    expect(rankProducts(rows, "revenue", 2).map((r) => r.title)).toEqual(["cup", "yen"])
  })
  it("keeps one plain ranking for a single currency and for units", () => {
    expect(rankProducts(rows.filter((r) => r.currency_code === "bhd"), "revenue", 5).map((r) => r.title)).toEqual(["cup", "tea"])
    expect(rankProducts(rows, "units", 2).map((r) => r.title)).toEqual(["tea", "pen"])
  })
})

describe("transactions sorted by total", () => {
  const rows = [t("yen", "jpy", "5000"), t("a", "bhd", "100.125"), t("b", "bhd", "100.126")]
  it("orders within each currency in both directions", () => {
    expect([...rows].sort(transactionOrder("total", -1)).map((r) => r.id)).toEqual(["b", "a", "yen"])
    expect([...rows].sort(transactionOrder("total", 1)).map((r) => r.id)).toEqual(["a", "b", "yen"])
  })
})

describe("ERP feed totals", () => {
  const bhd = [{ currency: "BHD", amount: "0.100" }, { currency: "BHD", amount: "0.200" }]
  const mixed = [...bhd, { currency: "USD", amount: "5.00" }]
  it("compares one currency exactly", () => {
    expect(feedAmountsDiffer(bhd, 0.3)).toBe(false)
    expect(feedAmountsDiffer(bhd, 0.301)).toBe(true)
    expect(feedAmountsDiffer([], 0)).toBe(false)
  })
  it("compares per currency when the ERP reports it, so amounts swapped between currencies disagree", () => {
    expect(feedAmountsDiffer(mixed, 5.3, { BHD: 0.3, USD: 5 })).toBe(false)
    expect(feedAmountsDiffer(mixed, 5.3, { BHD: 5, USD: 0.3 })).toBe(true)
    expect(feedAmountsDiffer(bhd, 0.3, { USD: 0.3 })).toBe(true)
  })
  it("does not compare a mixed sum with a single figure", () => {
    expect(feedAmountsDiffer(mixed, 999)).toBe(false)
  })
})

describe("cash forecast inputs", () => {
  const plan = (invoice: string, currency: string, amount: string) => ({ invoice, currency, customer: "c", instalments: [{ due_date: "2026-12-20", amount, paid: "0.000", status: "upcoming" }] })
  const load = (plans: any[]) => loadForecastInputs({
    now: new Date("2026-12-10T00:00:00Z"), tenant: { currency: "bhd" }, params: {},
    tryCall: async (cap: string, input: any) => {
      if (cap !== "finance.erp_report") return { ok: true, data: { expenses: [] } }
      const data: any = { cash_flow: { closing_cash: "100.000" }, payment_plans: { plans }, receivables: { rows: plans.map((p) => ({ invoice: p.invoice, customer: "c", due_date: "2026-12-20", outstanding: "3.760" })) } }
      return { ok: true, data: { available: true, currency: "BHD", data: data[input.report] ?? {} } }
    },
  })
  it("keeps ledger-currency instalments", async () => {
    expect((await load([plan("A", "BHD", "3.760")])).input!.instalments.map((i) => i.remaining)).toEqual([3.76])
  })
  it("leaves a foreign plan's amounts out, so its ledger-currency open balance is used instead", async () => {
    const r = await load([plan("A", "BHD", "3.760"), plan("B", "USD", "10.00")])
    expect(r.input!.instalments.map((i) => i.invoice)).toEqual(["A"])
    expect(r.input!.receivables.map((i) => [i.invoice, i.outstanding])).toContainEqual(["B", 3.76])
  })
})
