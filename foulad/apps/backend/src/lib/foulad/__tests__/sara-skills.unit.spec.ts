jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { applyEdits, editableOf } from "../workforce/actions"
import "../capabilities"
import { assertLeastPrivilege, getSkill, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"
import { defaultFor } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
const SARA_KEYS_UNUSED = 0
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
  it("receivables follow-up: an instalment names its own currency", async () => {
    const { ctx, skill } = fake("sales.receivables_followup", { "finance.installments.outstanding": { instalments: [{ invoice: "SINV-2", currency: "USD", due_date: "2026-12-11", remaining: "25.00" }] }, "finance.erp_report": { available: false } })
    const ev = await skill.evaluate!(ctx)
    expect(adviceOf(ev.breaches[0]).what.en).toContain("25.00 USD")
  })
  it("receivables follow-up: an instalment due soon and a large overdue balance are flagged from ERP rows", async () => {
    const { ctx, skill } = fake("sales.receivables_followup", {
      "finance.installments.outstanding": { instalments: [{ invoice: "SINV-1", due_date: "2026-12-11", remaining: "25.000" }] },
      "finance.erp_report": (i: any) => (i.report === "receivables_ageing" ? { available: true, data: { customers: [{ customer: "Acme", customer_id: "cus_1", not_due: "0.000", d90_plus: "900.000", total: "900.000", ledger_balance: "900.000", oldest_due_date: "2026-08-01" }] } } : { available: true, data: { customers: [{ customer_id: "cus_1", avg_days_to_pay: 40, late_payments: 2, avg_days_late: 15 }] } }),
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev).sort()).toEqual(["credit_exposure:cus_1", "instalment_due:SINV-1:2026-12-11"])
    const a = adviceOf(ev.breaches.find((b: any) => b.subject_key === "credit_exposure:cus_1"))
    expect(a.why.en).toMatch(/15 days late/)
    expect(a.supporting.every((f: any) => f.source === "accounting")).toBe(true)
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

describe("manager.ledger_financial_insights", () => {
  const answers = (over: Record<string, any> = {}) => ({
    "finance.erp_report": (i: any) => { const d = ({
      profit_and_loss: { total_income: "1200.000", total_expenses: "1500.000", net_profit: "-300.000" },
      cash_flow: { closing_cash: "600.000" },
      commitments: { total_commitments: "1200.000", payables_outstanding: "800.000", open_purchase_orders_total: "400.000" },
      receivables_ageing: { totals: { d61_90: "300.000", d90_plus: "200.000", total: "600.000" } },
      budget_vs_actual: { rows: [{ budget: "Marketing", budget_annual: "2000.000", actual: "1900.000", remaining: "100.000", used_percent: 95 }] },
      ...over,
    } as any)[i.report]; return d === null ? { available: false, reason: "erp_not_active" } : { available: true, currency: "BHD", data: d } },
  })
  it("reports a loss, commitments above cash, old balances and a nearly used budget, each labelled accounting with a task", async () => {
    const { ctx, skill } = fake("manager.ledger_financial_insights", answers())
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev).sort()).toEqual(["ledger:budget:Marketing:2026", "ledger:commitments_exceed_cash:2026-12", "ledger:loss:2026-12", "ledger:overdue_receivables:2026-12"])
    for (const b of ev.breaches) {
      const a = adviceOf(b)
      expect(a.supporting.length).toBeGreaterThan(0)
      expect(a.supporting.every((f: any) => f.source === "accounting")).toBe(true)
      expect(a.prepared.some((p: any) => p.capability === "memory.assignments.save")).toBe(true)
      expect(a.what.ar).toMatch(AR)
    }
  })
  it("is silent without a ledger, never reading unavailable as zero", async () => {
    const none = { profit_and_loss: null, cash_flow: null, commitments: null, receivables_ageing: null, budget_vs_actual: null }
    const { ctx, skill } = fake("manager.ledger_financial_insights", answers(none))
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect((ev.decision as any).available).toEqual({ profit_and_loss: false, cash_flow: false, commitments: false, receivables_ageing: false, budget_vs_actual: false })
  })
  it("does not judge a loss early in the month or on little income", async () => {
    const { ctx, skill } = fake("manager.ledger_financial_insights", answers({ profit_and_loss: { total_income: "20.000", total_expenses: "90.000", net_profit: "-70.000" }, commitments: null, receivables_ageing: null, budget_vs_actual: null }))
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("sales.discount_impact (accounting view)", () => {
  it("flags low-margin products from the books and shows an unrecorded discount as not recorded, never zero", async () => {
    const { ctx, skill } = fake("sales.discount_impact", {
      "promotions.performance": { promotions: [{ code: "SAVE20", discount_total: "300" }] },
      "reports.sales_summary": { revenue: 1000, currency_code: "bhd" },
      "finance.erp_report": { available: true, data: { rows: [{ sku: "OUD-1", revenue: "200.000", margin_percent: 8, discount_given: "0.000" }], total_discount_given: "0.000", total_gross_profit: "90.000" } },
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev).sort()).toEqual(["discount_impact:2026-12", "low_margin:2026-12"])
    const d = adviceOf(ev.breaches.find((b: any) => b.subject_key === "discount_impact:2026-12"))
    expect(d.supporting.find((f: any) => f.source === "accounting").value).toBe("Not recorded")
  })
})

describe("richer prepared actions (financial intelligence)", () => {
  const erp = (rep: Record<string, any>) => (i: any) => (rep[i.report] ? { available: true, currency: "BHD", data: rep[i.report] } : { available: false, reason: "erp_not_active" })

  it("overdue receivables: an editable payment reminder through the helpdesk, attached to the oldest overdue invoice, plus a task", async () => {
    const { ctx, skill } = fake("sales.receivables_followup", {
      "finance.installments.outstanding": { instalments: [] },
      "finance.erp_report": erp({
        receivables_ageing: { customers: [{ customer: "Acme", customer_id: "cus_1", not_due: "0.000", total: "900.000", ledger_balance: "900.000", oldest_due_date: "2026-08-01" }] },
        receivables: { rows: [{ invoice: "SINV-9", customer: "Acme", due_date: "2026-09-01", outstanding: "300.000", order_id: "order_new" }, { invoice: "SINV-2", customer: "Acme", due_date: "2026-08-01", outstanding: "600.000", order_id: "order_old" }] },
      }),
    })
    const ev = await skill.evaluate!(ctx)
    const [msg, task] = adviceOf(ev.breaches[0]).prepared
    expect(msg).toMatchObject({ capability: "support.conversations.create", requires_approval: false })
    expect(msg.input).toMatchObject({ kind: "customer_business", order_id: "order_old", category: "payment" })
    expect(msg.input.text).toMatch(/SINV-2/)
    expect(msg.input.text).toMatch(AR)
    expect(msg.preview.en).toMatch(/edit/)
    expect(task.capability).toBe("memory.assignments.save")
    expect(editableOf(msg.capability, msg.input).map((e: any) => e.field)).toEqual(["subject", "text"])
  })
  it("overdue receivables: without an order to attach to, only the task is prepared", async () => {
    const { ctx, skill } = fake("sales.receivables_followup", {
      "finance.installments.outstanding": { instalments: [] },
      "finance.erp_report": erp({ receivables_ageing: { customers: [{ customer: "Acme", customer_id: "cus_1", not_due: "0.000", total: "900.000", ledger_balance: "900.000" }] }, receivables: { rows: [{ invoice: "SINV-2", customer: "Acme", due_date: "2026-08-01", outstanding: "600.000" }] } }),
    })
    const ev = await skill.evaluate!(ctx)
    expect(adviceOf(ev.breaches[0]).prepared.map((p: any) => p.capability)).toEqual(["memory.assignments.save"])
  })
  it("inactive profitable customer: a follow-up message on their last order with products they have not bought", async () => {
    const mk = (id: string, cust: string, days: number, titles: string[]) => ({ id, customer_id: cust, status: "completed", created_at: new Date(now.getTime() - days * 864e5).toISOString(), items: titles.map((title) => ({ title })) })
    const orders = [mk("order_a", "cus_1", 120, ["Oud"]), mk("order_b", "cus_2", 10, ["Oud", "Musk"]), mk("order_c", "cus_3", 5, ["Oud", "Musk"]), mk("order_d", "cus_4", 3, ["Oud", "Amber"])]
    const { ctx, skill } = fake("sales.customer_opportunities", {
      "customers.search": { customers: [{ id: "cus_1", orders_count: 3, last_activity_at: "2026-08-01T00:00:00Z", total_spent: [{ amount: 90 }] }] },
      "orders.list": (i: any) => (i.offset ? { orders: [] } : { orders }),
      "finance.erp_report": erp({ customer_profitability: { rows: [{ customer: "Ali", customer_id: "cus_1", gross_profit: "55.000" }] } }),
    })
    const ev = await skill.evaluate!(ctx)
    const a = adviceOf(ev.breaches.find((b: any) => b.subject_key.startsWith("win_back")))
    const msg = a.prepared[0]
    expect(msg).toMatchObject({ capability: "support.conversations.create" })
    expect(msg.input).toMatchObject({ kind: "customer_business", order_id: "order_a" })
    expect(msg.input.text).toMatch(/Musk/)
    expect(msg.input.text).not.toMatch(/: Oud/)
    expect(a.supporting.some((f: any) => f.source === "accounting")).toBe(true)
  })
  it("low-margin product: a pricing correction for approval, from real unit cost and the catalog price", async () => {
    const { ctx, skill } = fake("sales.discount_impact", {
      "promotions.performance": { promotions: [] },
      "reports.sales_summary": { revenue: 1000, currency_code: "bhd" },
      "finance.erp_report": { available: true, data: { rows: [{ sku: "OUD-1", qty: "10", revenue: "100.000", cogs: "92.000", margin_percent: 8, discount_given: "0.000" }], total_discount_given: "0.000", total_gross_profit: "8.000" } },
      "catalog.products.search": { products: [{ variants: [{ id: "variant_1", sku: "OUD-1", prices: [{ amount: 10, currency_code: "bhd" }] }] }] },
    })
    const ev = await skill.evaluate!(ctx)
    const a = adviceOf(ev.breaches.find((b: any) => b.subject_key.startsWith("low_margin")))
    const fix = a.prepared[0]
    expect(fix).toMatchObject({ capability: "catalog.prices.bulk_update", requires_approval: true })
    expect(fix.input.changes).toEqual([{ variant_id: "variant_1", amount: "11.500" }])
    expect(fix.preview.en).toMatch(/approve/)
    expect(fix.preview.en).toMatch(/OUD-1/)
    expect(a.prepared[1].capability).toBe("memory.assignments.save")
  })
  it.each([
    ["bhd", 10.001, "11.502", "10.001"],
    ["usd", 10.01, "11.52", "10.01"],
    ["sar", 10, "11.50", "10.00"],
    ["jpy", 1003, "1154", "1003"],
  ])("low-margin product (F9): the proposed price is rounded up in %s's own minor units", async (cur, current, expected, shown) => {
    const { ctx, skill } = fake("sales.discount_impact", {
      "promotions.performance": { promotions: [] }, "reports.sales_summary": { revenue: 1000, currency_code: cur },
      "finance.erp_report": { available: true, data: { rows: [{ sku: "OUD-1", qty: "10", revenue: "100.000", cogs: "92.000", margin_percent: 8, discount_given: "0.000" }], total_discount_given: "0.000", total_gross_profit: "8.000" } },
      "catalog.products.search": { products: [{ variants: [{ id: "variant_1", sku: "OUD-1", prices: [{ amount: current, currency_code: cur.toUpperCase() }] }] }] },
    })
    ctx.tenant = { ...ctx.tenant, currency: cur }
    const ev = await skill.evaluate!(ctx)
    const fix = adviceOf(ev.breaches.find((b: any) => b.subject_key.startsWith("low_margin"))).prepared[0]
    expect(fix.input.changes).toEqual([{ variant_id: "variant_1", amount: expected }])
    expect(fix.preview.en).toContain(`${shown} to ${expected}`)
  })
  it("low-margin product: the matched catalog price with a non-numeric amount is skipped, never turned into a price", async () => {
    const { ctx, skill } = fake("sales.discount_impact", {
      "promotions.performance": { promotions: [] }, "reports.sales_summary": { revenue: 1000, currency_code: "bhd" },
      "finance.erp_report": { available: true, data: { rows: [{ sku: "OUD-1", qty: "10", revenue: "100.000", cogs: "92.000", margin_percent: 8 }], total_discount_given: "0.000" } },
      "catalog.products.search": { products: [{ variants: [{ id: "variant_1", sku: "OUD-1", prices: [{ amount: "n/a", currency_code: "bhd" }] }] }] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(adviceOf(ev.breaches[0]).prepared.map((p: any) => p.capability)).toEqual(["memory.assignments.save"])
  })
  it("low-margin product: no catalog match means a task only, never a guessed price", async () => {
    const { ctx, skill } = fake("sales.discount_impact", {
      "promotions.performance": { promotions: [] }, "reports.sales_summary": { revenue: 1000, currency_code: "bhd" },
      "finance.erp_report": { available: true, data: { rows: [{ sku: "OUD-1", qty: "10", revenue: "100.000", cogs: "92.000", margin_percent: 8 }], total_discount_given: "0.000" } },
    })
    const ev = await skill.evaluate!(ctx)
    expect(adviceOf(ev.breaches[0]).prepared.map((p: any) => p.capability)).toEqual(["memory.assignments.save"])
  })
  it("discounts in several currencies are never added: no judgement", async () => {
    const { ctx, skill } = fake("sales.discount_impact", {
      "promotions.performance": { promotions: [{ code: "A", currency_code: "bhd", discount_total: "1.000" }, { code: "A", currency_code: "usd", discount_total: "2.00" }] },
      "reports.sales_summary": { revenue: 1000, currency_code: "bhd" },
    })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ judged: false, reason: "mixed_currency" })
  })
  it("budget nearly used: the variance, the pace and a higher budget for approval", async () => {
    const { ctx, skill } = fake("manager.ledger_financial_insights", {
      "finance.erp_report": erp({ budget_vs_actual: { rows: [{ budget: "Marketing", budget_annual: "2000.000", actual: "1900.000", remaining: "100.000", used_percent: 95 }] } }),
    })
    const ev = await skill.evaluate!(ctx)
    const a = adviceOf(ev.breaches[0])
    const labels = a.supporting.map((f: any) => f.label.en)
    expect(labels).toEqual(expect.arrayContaining(["Yearly budget", "Spent so far", "Remaining", "Expected by year end at this pace", "Expected overspend"]))
    expect(a.recommend.en).toMatch(/a month/)
    expect(a.prepared[0]).toMatchObject({ capability: "finance.budgets.set", requires_approval: true })
    expect(a.prepared[0].input).toMatchObject({ category: "marketing", year: 2026 })
    expect(a.prepared[0].input.amount).toBeGreaterThan(2000)
    expect(a.prepared[1].capability).toBe("memory.assignments.save")
  })
  it("budget nearly used: a name that is no known expense category gets no budget change", async () => {
    const { ctx, skill } = fake("manager.ledger_financial_insights", {
      "finance.erp_report": erp({ budget_vs_actual: { rows: [{ budget: "Project Falcon", budget_annual: "2000.000", actual: "1900.000", remaining: "100.000", used_percent: 95 }] } }),
    })
    const ev = await skill.evaluate!(ctx)
    expect(adviceOf(ev.breaches[0]).prepared.map((p: any) => p.capability)).toEqual(["memory.assignments.save"])
  })
})

describe("prepared action edits", () => {
  const input = { kind: "customer_business", order_id: "order_1", subject: "Payment reminder", category: "payment", text: "Hello" }
  it("applies edits to declared text fields only and keeps everything else", () => {
    const out = applyEdits("support.conversations.create", input, { text: "  Hello Ali  " })
    expect(out).toEqual({ ...input, text: "Hello Ali" })
  })
  it("refuses fields that are not editable, wrong types, empty and too long text", () => {
    const reason = (e: any) => { try { applyEdits("support.conversations.create", input, e); return null } catch (x: any) { return x.details?.reason } }
    expect(reason({ order_id: "order_2" })).toBe("edit_not_allowed")
    expect(reason({ category: "other" })).toBe("edit_not_allowed")
    expect(reason({ text: 5 })).toBe("edit_invalid")
    expect(reason({ text: "   " })).toBe("edit_too_short")
    expect(reason({ text: "x".repeat(4001) })).toBe("edit_too_long")
  })
  it("never lets a price or budget action be edited", () => {
    expect(() => applyEdits("catalog.prices.bulk_update", { changes: [] }, { changes: "x" })).toThrow()
    expect(editableOf("finance.budgets.set", { amount: 5 })).toEqual([])
  })
})
