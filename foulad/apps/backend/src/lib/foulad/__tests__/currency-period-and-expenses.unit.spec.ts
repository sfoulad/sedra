jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { getSkill } from "../workforce"
import { resolveParams } from "../workforce/params"
import { loadExpenseRows, loadExpenseRowsDetailed, loadForecastInputs, splitExpensesByCurrency } from "../workforce/finance-loaders"
import { summariseSales } from "../currency-reports"

/** Period-over-period skills never compare two different single currencies; expenses in other currencies are reported, not dropped. */
const now = new Date("2026-12-10T10:00:00Z")
const tenant = (currency: string | undefined) => ({ id: "ten_1", name: "Shop", currency, timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" })

function fake(key: string, answers: Record<string, any>, o: { tenantCurrency?: string; at?: Date; params?: any } = {}) {
  const skill = getSkill(key)!
  const calls: any[] = [], notified: any[] = []
  const answer = (cap: string, input: any) => { const a = answers[cap]; return typeof a === "function" ? a(input) : a }
  const ctx: any = {
    now: o.at ?? now, tenant: tenant("tenantCurrency" in o ? o.tenantCurrency : "bhd"), tenantId: "ten_1", params: resolveParams(skill, o.params ?? {}), run: { id: "run_1", dry_run: false },
    container: { resolve: () => ({ raw: async () => ({ rows: [] }) }) },
    openedAt: async () => new Map(),
    call: async (cap: string, input: any) => { calls.push({ cap, input }); return answer(cap, input) },
    tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); return r === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: r } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
    ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { ctx, skill, calls, notified }
}

const FROM = new Date("2026-11-01T00:00:00Z"), TO = new Date("2026-12-01T00:00:00Z")
const orders = (code: string, total: string, n: number) => Array.from({ length: n }, () => ({ status: "pending", currency_code: code, total, created_at: "2026-11-05T10:00:00.000Z", items: [{ title: "Tea", quantity: 1, unit_price: total }], payment_collections: [] }))
const summary = (code: string, total: string, n: number) => summariseSales(orders(code, total, n), FROM, TO)

describe("sales.sales_trend: two periods in different single currencies are never compared", () => {
  const run = (cur: any, prev: any) => { const f = fake("sales.sales_trend", { "reports.sales_summary": (i: any) => (new Date(i.to).getTime() > now.getTime() - 1000 ? cur : prev) }); return f.skill.evaluate!(f.ctx) }
  it.each([
    ["BHD then USD", summary("bhd", "100.500", 10), summary("usd", "20000.00", 10)],
    ["USD then JPY", summary("usd", "99.99", 10), summary("jpy", "50000", 10)],
    ["JPY then BHD", summary("jpy", "100", 10), summary("bhd", "1000.000", 10)],
    ["BHD (upper case) then USD", summary("BHD", "100.500", 10), summary("usd", "20000.00", 10)],
  ])("%s: skipped with mixed_currency, no advisory", async (_n, cur, prev) => {
    const ev: any = await run(cur, prev)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toEqual({ judged: false, reason: "mixed_currency" })
  })
  it("the same currency in both periods is still judged (BHD 3 dp, down 50%)", async () => {
    const ev: any = await run(summary("bhd", "50.250", 10), summary("bhd", "100.500", 10))
    expect(ev.decision).toMatchObject({ judged: true, change_pct: -50, direction: "down" })
    expect(ev.breaches).toHaveLength(1)
  })
  it("the same currency with different letter case is the same currency", async () => {
    const a = summary("BHD", "50.250", 10), b = summary("bhd", "100.500", 10)
    expect(((await run(a, b)) as any).decision).toMatchObject({ judged: true, change_pct: -50 })
  })
  it("an earlier period with no orders has no currency and is reported as not enough history, not as a currency conflict", async () => {
    const ev: any = await run(summary("usd", "20.00", 10), summary("usd", "0", 0))
    expect(ev.decision).toMatchObject({ judged: false, reason: "not_enough_history" })
  })
})

describe("manager.strategic_insights: two months in different single currencies are never compared", () => {
  const at = new Date("2026-12-02T06:00:00Z")
  const go = async (m1: any, m0: any) => {
    const f = fake("manager.strategic_insights", { "reports.sales_summary": (i: any) => (i.from.startsWith("2026-11") ? m1 : m0), "memory.recommendations.propose": {} }, { at })
    return { out: await f.skill.run!(f.ctx), f }
  }
  it.each([
    ["BHD then USD", summary("bhd", "100.500", 12), summary("usd", "20000.00", 12)],
    ["JPY then USD", summary("jpy", "5000", 12), summary("usd", "10.00", 12)],
  ])("%s: skipped, nothing delivered", async (_n, m1, m0) => {
    const { out, f } = await go(m1, m0)
    expect(out.decision).toEqual({ skipped: "mixed_currency", month: "2026-11" })
    expect(f.notified).toEqual([])
  })
  it("the same currency is compared as before (JPY 0 dp, net sales down 50%)", async () => {
    const { out } = await go(summary("jpy", "5000", 12), summary("jpy", "10000", 12))
    expect(out.decision).toMatchObject({ month: "2026-11", change_percent: -50, delivered: true })
  })
})

describe("expenses in other currencies are reported, not dropped silently", () => {
  const e = (id: string, date: string, amount: string, currency_code: string | null, extra: any = {}) => ({ id, date, amount, currency_code, category: "utilities", category_label: "Utilities", source: "manual", supplier: "Landlord", ...extra })
  const rows = [e("a", "2026-12-03", "400.000", "BHD"), e("b", "2026-12-04", "50.00", "USD"), e("c", "2026-12-05", "60.00", "usd"), e("d", "2026-12-06", "9000", "JPY"), e("e", "2026-12-07", "5.500", null)]

  it("splitExpensesByCurrency keeps the business currency and uncoded rows, and counts the rest by sorted code", () => {
    const { kept, excluded_currencies } = splitExpensesByCurrency(rows, "bhd")
    expect(kept.map((x: any) => x.id)).toEqual(["a", "e"])
    expect(excluded_currencies).toEqual([{ currency_code: "jpy", count: 1 }, { currency_code: "usd", count: 2 }])
  })
  it("with no tenant currency on record nothing coded is guessed into the totals: only uncoded rows stay and every code is listed", () => {
    for (const empty of [undefined, null, "", "  "]) {
      const { kept, excluded_currencies } = splitExpensesByCurrency(rows, empty)
      expect(kept.map((x: any) => x.id)).toEqual(["e"])
      expect(excluded_currencies).toEqual([{ currency_code: "bhd", count: 1 }, { currency_code: "jpy", count: 1 }, { currency_code: "usd", count: 2 }])
    }
  })
  it("no other currency: empty marker", () => {
    expect(splitExpensesByCurrency([e("a", "2026-12-03", "1", "BHD")], "BHD").excluded_currencies).toEqual([])
  })

  it("loadExpenseRows keeps its array return; the detailed loader adds the marker across pages", async () => {
    const pages = [{ expenses: rows.slice(0, 3), next_cursor: "p2" }, { expenses: rows.slice(3), next_cursor: null }]
    let n = 0
    const f = fake("finance.recurring_expenses", { "finance.expenses.list": () => pages[n++] })
    const plain = await loadExpenseRows(f.ctx, 190)
    expect(Array.isArray(plain)).toBe(true)
    expect(plain!.map((r) => r.amount)).toEqual([400, 5.5])
    n = 0
    const detailed = await loadExpenseRowsDetailed(f.ctx, 190)
    expect(detailed!.rows).toEqual(plain)
    expect(detailed!.excluded_currencies).toEqual([{ currency_code: "jpy", count: 1 }, { currency_code: "usd", count: 2 }])
  })
  it("an unreadable first page is still null", async () => {
    const f = fake("finance.recurring_expenses", {})
    expect(await loadExpenseRows(f.ctx, 190)).toBeNull()
    expect(await loadExpenseRowsDetailed(f.ctx, 190)).toBeNull()
  })
  it("the forecast loader carries the marker", async () => {
    const f = fake("finance.cash_forecast", { "finance.expenses.list": { expenses: rows, next_cursor: null } })
    const loaded = await loadForecastInputs(f.ctx)
    expect(loaded.excluded_currencies).toEqual([{ currency_code: "jpy", count: 1 }, { currency_code: "usd", count: 2 }])
  })
  it("finance.expense_anomalies puts the marker in its decision and never labels money from an expense row", async () => {
    const f = fake("finance.expense_anomalies", { "finance.expenses.list": { expenses: rows } })
    const ev: any = await f.skill.evaluate!(f.ctx)
    expect(ev.decision).toEqual({ expenses_available: true, rows: 2, flagged: 0, excluded_currencies: [{ currency_code: "jpy", count: 1 }, { currency_code: "usd", count: 2 }] })
    const g = fake("finance.expense_anomalies", { "finance.expenses.list": { expenses: rows } }, { tenantCurrency: undefined })
    const evg: any = await g.skill.evaluate!(g.ctx)
    expect(evg.decision.rows).toBe(1)
    expect(evg.decision.excluded_currencies.map((x: any) => x.currency_code)).toEqual(["bhd", "jpy", "usd"])
  })
  it("no marker key when nothing was left out (decision shape unchanged)", async () => {
    const f = fake("finance.expense_anomalies", { "finance.expenses.list": { expenses: [e("a", "2026-12-03", "1.000", "BHD")] } })
    expect(((await f.skill.evaluate!(f.ctx)) as any).decision).toEqual({ expenses_available: true, rows: 1, flagged: 0 })
  })
  it("finance.recurring_expenses reports the marker too", async () => {
    const f = fake("finance.recurring_expenses", { "finance.expenses.list": { expenses: rows, next_cursor: null } })
    expect(((await f.skill.evaluate!(f.ctx)) as any).decision.excluded_currencies).toEqual([{ currency_code: "jpy", count: 1 }, { currency_code: "usd", count: 2 }])
  })
})
