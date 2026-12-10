jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"
import { defaultFor } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
const SARA = ["sales.new_order_check", "sales.delivery_confirmation", "sales.order_exception_watch", "sales.cancellation_request", "sales.pickup_ready", "sales.booking_no_show", "sales.booking_reminders", "sales.vendor_fulfilment_sla", "sales.daily_demand_outlook", "sales.quotation_followup", "sales.sales_trend", "sales.customer_opportunities", "sales.receivables_followup", "sales.discount_impact"]

function fake(key: string, answers: Record<string, any>, params: Record<string, any> = {}) {
  const skill = getSkill(key)!
  const calls: any[] = [], notified: any[] = []
  const answer = (cap: string, input: any) => { const a = answers[cap]; return typeof a === "function" ? a(input) : a }
  const ctx: any = {
    now, tenant, tenantId: "ten_1", params: resolveParams(skill, params), run: { id: "run_1", dry_run: false },
    openedAt: async () => new Map(),
    call: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); if (r instanceof Error) throw r; return r },
    tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); return r === undefined || r instanceof Error ? { ok: false, error: { code: "refused" } } : { ok: true, data: r } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
    ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { ctx, skill, calls, notified }
}
const keys = (ev: any) => ev.breaches.map((b: any) => b.subject_key)
const adviceOf = (b: any) => b.data.advice

describe("Sara: registration and least privilege", () => {
  it("registers every Sara skill as safe and default-on, without sensitive capabilities, with bilingual text", () => {
    for (const k of SARA) {
      const s = getSkill(k)!
      expect(s).toBeDefined()
      expect(s.specialist).toBe("sales")
      expect(() => assertLeastPrivilege(s)).not.toThrow()
      expect(defaultFor(k)).toMatchObject({ classification: "safe", default: "on" })
      expect(s.params.ai_assist?.default ?? false).toBe(false)
      expect(s.title.ar).toMatch(AR)
      expect(s.description.ar).toMatch(AR)
      expect(specialistActor("ten_1", s).platformAdmin).toBe(false)
    }
  })
  it("no skill declares a decision or delivery write: those only run as the person", () => {
    for (const k of SARA) for (const c of getSkill(k)!.capabilities) expect(["orders.delivery.mark_delivered", "orders.customer_requests.decide", "orders.ready", "customers.notes.update"]).not.toContain(c)
  })
})

describe("sales.delivery_confirmation", () => {
  const shipped = (delivered: boolean) => ({ rows: [{ id: "ord_1", display_id: 7, status: "pending", fulfillment_status: "shipped" }] , fulfillments: [{ id: "ful_1", shipped_at: "2026-12-01T10:00:00Z", delivered_at: delivered ? "2026-12-03T10:00:00Z" : null }] })
  const answers = (d: ReturnType<typeof shipped>) => ({ "orders.list": { orders: d.rows, count: 1 }, "orders.get": { id: "ord_1", fulfillments: d.fulfillments } })
  it("asks the merchant to confirm; marking delivered is prepared, never done, and the preview says the merchant must know", async () => {
    const { ctx, skill, calls } = fake("sales.delivery_confirmation", answers(shipped(false)))
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["delivery_unconfirmed:ful_1"])
    const prepared = adviceOf(ev.breaches[0]).prepared
    const mark = prepared.find((p: any) => p.capability === "orders.delivery.mark_delivered")
    expect(mark.input).toEqual({ order_id: "ord_1", fulfillment_id: "ful_1" })
    expect(mark.preview.en).toMatch(/only if you know/i)
    expect(calls.some((c) => c.cap === "orders.delivery.mark_delivered")).toBe(false)
    expect(ev.breaches[0].severity).toBe("info")
  })
  it("says nothing for a fulfillment already delivered", async () => {
    const { ctx, skill } = fake("sales.delivery_confirmation", answers(shipped(true)))
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("sales.cancellation_request", () => {
  it("prepares accept and decline for the manager; it decides nothing", async () => {
    const { ctx, skill, calls } = fake("sales.cancellation_request", {
      "orders.customer_requests.list": { requests: [{ id: "req_1", order_id: "ord_1", order_display_id: 7, kind: "cancel", status: "open", requested_at: "2026-12-09T08:00:00Z" }], count: 1, open_count: 1 },
      "orders.list": { orders: [{ id: "ord_1", display_id: 7, payment_summary: { paid: 10, refunded: 0, outstanding: 0, payment_state: "paid" }, preparation_status: "new" }] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["cancel_request:req_1"])
    const caps = adviceOf(ev.breaches[0]).prepared.map((p: any) => p.capability)
    expect(caps).toEqual(["orders.customer_requests.decide", "orders.customer_requests.decide"])
    const decisions = adviceOf(ev.breaches[0]).prepared.map((p: any) => p.input.decision).sort()
    expect(decisions).toEqual(["accept", "decline"])
    expect(calls.some((c) => c.cap === "orders.customer_requests.decide")).toBe(false)
  })
})

describe("sales.new_order_check", () => {
  it("flags a delivery order without a city or phone, and is silent for a good order", async () => {
    const mk = (get: any) => fake("sales.new_order_check", { "orders.list": { orders: [{ id: "ord_1", display_id: 3, status: "pending", items: [] }], count: 1 }, "orders.get": get, "inventory.levels.list": [] })
    const bad = mk({ shipping_methods: [{ name: "Delivery" }], ship_to: { city: null, has_phone: false } })
    const ev = await bad.skill.evaluate!(bad.ctx)
    expect(keys(ev)).toEqual(["order_check:ord_1"])
    expect(adviceOf(ev.breaches[0]).prepared[0].capability).toBe("memory.assignments.save")
    const ok = mk({ shipping_methods: [{ name: "Delivery" }], ship_to: { city: "Manama", has_phone: true } })
    expect((await ok.skill.evaluate!(ok.ctx)).breaches).toEqual([])
  })
})

describe("ERP-backed skills stay silent without a ledger and never invent figures", () => {
  it("quotation follow-up: available false means no breach", async () => {
    const { ctx, skill } = fake("sales.quotation_followup", { "finance.quotations.list": { available: false, reason: "erp_not_active", items: [] } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ available: false })
  })
  it("quotation follow-up: flags a quotation about to expire, labelled accounting, with a draft", async () => {
    const { ctx, skill } = fake("sales.quotation_followup", { "finance.quotations.list": { available: true, items: [{ id: "quo_1", document: "SQTN-1", status: "sent", valid_until: "2026-12-12", date: "2026-12-08", grand_total: "120.000", currency: "BHD" }] } })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["quotation:quo_1"])
    const a = adviceOf(ev.breaches[0])
    expect(a.supporting.some((f: any) => f.source === "accounting")).toBe(true)
    expect(a.prepared[0].input.detail ?? JSON.stringify(a.prepared[0].input)).toMatch(/Draft message/)
  })
  it("receivables follow-up: no ledger and no instalments gives no breach and no zero", async () => {
    const { ctx, skill } = fake("sales.receivables_followup", { "finance.installments.outstanding": { instalments: [] }, "finance.erp_report": { available: false } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ ledger_available: false })
  })
  it("receivables follow-up: an instalment due soon and a large overdue balance are flagged from ERP rows", async () => {
    const { ctx, skill } = fake("sales.receivables_followup", {
      "finance.installments.outstanding": { instalments: [{ invoice: "SINV-1", due_date: "2026-12-11", remaining: "25.000" }] },
      "finance.erp_report": { available: true, rows: [{ customer: "Acme", outstanding: "900.000", due_date: "2026-11-01" }] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev).sort()).toEqual(["credit_exposure:Acme", "instalment_due:SINV-1:2026-12-11"])
  })
})

describe("sales.daily_demand_outlook", () => {
  it("does not judge without enough same-weekday history", async () => {
    const { ctx, skill, notified } = fake("sales.daily_demand_outlook", { "reports.sales_summary": { by_day: [{ day: "2026-12-03", orders: 4, revenue: 100 }] }, "bookings.calendar": { bookings: [] } })
    const r = await skill.run!(ctx)
    expect(r.decision).toMatchObject({ judged: false, reason: "not_enough_history" })
    expect(notified).toHaveLength(0)
  })
  it("sends an outlook with enough history, and asks for action only when tomorrow is busy", async () => {
    const days = ["2026-12-04", "2026-11-27", "2026-11-20", "2026-11-13"].map((d) => ({ day: d, orders: 30, revenue: 900 }))
    const quiet = [...Array(20)].map((_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, orders: 5, revenue: 100 }))
    const { ctx, skill, notified } = fake("sales.daily_demand_outlook", { "reports.sales_summary": { by_day: [...quiet.filter((d) => new Date(`${d.day}T00:00:00Z`).getUTCDay() !== 5), ...days] }, "bookings.calendar": { bookings: [{ status: "confirmed" }] } })
    const r = await skill.run!(ctx)
    expect(r.decision).toMatchObject({ judged: true })
    expect(notified).toHaveLength(1)
    expect(notified[0].n.body.ar).toMatch(AR)
  })
})

describe("sales.sales_trend", () => {
  it("reports a sustained fall and stays silent on small changes", async () => {
    const mk = (cur: number, prev: number) => fake("sales.sales_trend", { "reports.sales_summary": (i: any) => (new Date(i.to).getTime() > now.getTime() - 1000 ? { revenue: cur, orders: 20, currency_code: "bhd", top_products: [] } : { revenue: prev, orders: 20, currency_code: "bhd" }) })
    const down = mk(500, 1000)
    const ev = await down.skill.evaluate!(down.ctx)
    expect(ev.breaches).toHaveLength(1)
    expect((ev.breaches[0].data as any).direction).toBe("down")
    const flat = mk(1050, 1000)
    expect((await flat.skill.evaluate!(flat.ctx)).breaches).toEqual([])
  })
})

describe("Sara navigation targets", () => {
  it("every target a Sara skill uses is in the vocabulary", () => {
    for (const s of ["orders.detail", "bookings.detail", "customers.list", "customers.detail", "quotations.detail", "finance.invoices", "marketplace.vendor_orders", "products.list", "promotions.list"]) expect(isKnownTarget(s)).toBe(true)
  })
})
