jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { getSkill } from "../workforce"
import { resolveParams } from "../workforce/params"
import { legacyAppReport } from "../currency-reports"
import { reportIncomplete } from "../currency-totals"

/**
 * Every workforce skill that reads report totals must refuse (or label) an INCOMPLETE report: no breach, no advice, no
 * notification built from partial figures, and a null total is never read as 0. The old-client view never carries one either.
 */
const now = new Date("2026-12-10T10:00:00Z")
const monthStart = new Date("2026-12-02T10:00:00Z")
const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }

const incompleteSales = (over: any = {}) => ({
  completeness: "incomplete", completeness_reason: "order_totals_unavailable", truncated: true, mixed_currency: false, currency_code: "bhd",
  revenue: null, refunded: null, net_revenue: null, average_order_value: null, orders: 500, order_count: 500,
  by_day: [{ day: "2026-12-09", orders: 400, revenue: null }], top_products: [],
  currencies: [{ currency_code: "bhd", orders: 500, revenue: null, partial: true, partial_revenue: "123456.000" }], ...over,
})
const complete = () => ({ completeness: "complete", truncated: false, mixed_currency: false, currency_code: "bhd", revenue: 1000, refunded: 10, orders: 50, by_day: [], top_products: [] })

function fake(key: string, answers: Record<string, any>) {
  const skill = getSkill(key)!
  const notified: any[] = []
  const ctx: any = {
    now, tenant, tenantId: "ten_1", params: resolveParams(skill, {}), run: { id: "run_1", dry_run: false },
    container: { resolve: () => ({ raw: async () => ({ rows: [] }) }) },
    openedAt: async () => new Map(),
    call: async (cap: string) => { const a = answers[cap]; if (a === undefined) throw new Error(`unexpected call ${cap}`); return a },
    tryCall: async (cap: string) => { const a = answers[cap]; return a === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: a } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
    ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { ctx, skill, notified }
}

describe("workforce skills never turn an incomplete sales report into a judgement", () => {
  it("reportIncomplete recognises both markers", () => {
    expect(reportIncomplete({ completeness: "incomplete" })).toBe(true)
    expect(reportIncomplete({ truncated: true })).toBe(true)
    expect(reportIncomplete({ completeness: "complete", truncated: false })).toBe(false)
    expect(reportIncomplete(null)).toBe(false)
  })

  it("sales.sales_trend: either period incomplete -> not judged (incomplete_report), no breach", async () => {
    for (const answers of [{ "reports.sales_summary": incompleteSales() }]) {
      const { ctx, skill } = fake("sales.sales_trend", answers)
      const ev = await skill.evaluate!(ctx)
      expect(ev.breaches).toEqual([])
      expect(ev.decision).toMatchObject({ judged: false, reason: "incomplete_report" })
    }
    let n = 0
    const { ctx, skill } = fake("sales.sales_trend", {})
    ctx.call = async () => (n++ === 0 ? complete() : incompleteSales())
    expect((await skill.evaluate!(ctx)).decision).toMatchObject({ judged: false, reason: "incomplete_report" })
  })

  it("sales.daily_demand_outlook: not judged", async () => {
    const { ctx, skill } = fake("sales.daily_demand_outlook", { "reports.sales_summary": incompleteSales() })
    const r: any = await skill.run!(ctx)
    expect(r.decision).toMatchObject({ judged: false, reason: "incomplete_report" })
  })

  it("manager.sales_anomaly_watch: not judged, no breach (a null revenue day is not a drop to zero)", async () => {
    const { ctx, skill } = fake("manager.sales_anomaly_watch", { "reports.sales_summary": incompleteSales() })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ judged: false, reason: "incomplete_report" })
  })

  it("manager.strategic_insights: skipped, nothing delivered", async () => {
    const { ctx, skill, notified } = fake("manager.strategic_insights", { "reports.sales_summary": incompleteSales() })
    ctx.now = monthStart
    const r: any = await skill.run!(ctx)
    expect(r.decision).toMatchObject({ skipped: "incomplete_report" })
    expect(notified).toEqual([])
  })

  it("manager.financial_health_watch: the refund share is skipped, never computed from a null revenue", async () => {
    const { ctx, skill } = fake("manager.financial_health_watch", { "reports.sales_summary": incompleteSales() })
    const ev = await skill.evaluate!(ctx)
    expect(ev.decision).toMatchObject({ refund_share_skipped: "incomplete_report" })
    expect(ev.decision).not.toHaveProperty("refund_share")
  })

  it("sales.discount_impact: not judged", async () => {
    const { ctx, skill } = fake("sales.discount_impact", { "reports.sales_summary": incompleteSales(), "promotions.performance": { promotions: [{ code: "A", currency_code: "bhd", discount_total: "1.000" }] } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ judged: false, reason: "incomplete_report" })
  })

  it("manager.daily_briefing: an incomplete briefing says so, shows no revenue and no week comparison, no false anomaly", async () => {
    const block = (orders: number) => ({ orders, revenue: null, vs_last_week_pct: null, by_currency: [{ currency_code: "bhd", orders, revenue: null, partial_revenue: "99.000", vs_last_week_pct: null }] })
    const { ctx, skill, notified } = fake("manager.daily_briefing", {
      "reports.daily_briefing": { completeness: "incomplete", truncated: true, mixed_currency: false, currency_code: "bhd", today: block(5), yesterday: block(40), to_fulfill: { count: 0 }, low_stock: [], pending_approvals: 0 },
    })
    await skill.run!(ctx)
    const text = JSON.stringify(notified)
    expect(text).toMatch(/incomplete/i)
    expect(text).not.toMatch(/99\.000|0\.000|BHD 0|Sales dropped/)
  })
})

describe("an older client never receives an incomplete report as a total", () => {
  it("sales_summary and compare_businesses: refused; briefing: no money block", () => {
    expect(legacyAppReport("reports.sales_summary", incompleteSales(), "bhd")).toEqual({ updateRequired: true })
    expect(legacyAppReport("reports.compare_businesses", { businesses: [incompleteSales()] }, "bhd")).toEqual({ updateRequired: true })
    const r: any = legacyAppReport("reports.daily_briefing", { completeness: "incomplete", truncated: true, today: { orders: 3, revenue: null }, yesterday: { orders: 1, revenue: null } }, "bhd")
    expect(r.data).toMatchObject({ today: null, yesterday: null, completeness: "incomplete" })
  })
})
