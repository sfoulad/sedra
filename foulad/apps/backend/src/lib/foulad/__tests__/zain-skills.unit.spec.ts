jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, specialistActor } from "../workforce"
import { mergeBehaviour, mergeParties } from "../workforce/skills/finance-customer-credit-risk"
import { resolveParams } from "../workforce/params"
import { defaultFor } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
/** Capabilities a skill must never list: they exist only as prepared actions a person approves. */
const NEVER_DECLARED = ["finance.vat.close_period", "finance.purchases.pay", "finance.bank.clear", "accounting.retry_failed", "finance.expenses.delete", "finance.budgets.set", "finance.assets.acquire"]
export const ZAIN_BATCH3 = ["finance.customer_credit_risk", "finance.cash_forecast", "finance.financial_ratios", "finance.recurring_expenses", "finance.data_integrity", "finance.monthly_briefing"]
export const ZAIN_BATCH2 = ["finance.cash_runway", "finance.cost_centre_pl", "finance.fixed_assets_watch", "finance.quotation_to_invoice", "finance.month_end_close"]
export const ZAIN_BATCH1 = ["finance.vat_return_readiness", "finance.supplier_bills_due", "finance.payables_ageing", "finance.bank_reconciliation_gap", "finance.expense_anomalies"]

/** reports: map of report name to its data; a missing report answers like a ledger that cannot give it. */
function fake(key: string, o: { reports?: Record<string, any>; caps?: Record<string, any>; params?: Record<string, any> } = {}) {
  const skill = getSkill(key)!
  const calls: any[] = [], notified: any[] = []
  const answer = (cap: string, input: any) => {
    if (cap === "finance.erp_report") { const d = o.reports?.[input.report]; return d === undefined ? { available: false } : { available: true, currency: "BHD", data: d } }
    const a = o.caps?.[cap]
    return typeof a === "function" ? a(input) : a
  }
  const ctx: any = {
    now, tenant, tenantId: "ten_1", params: resolveParams(skill, o.params ?? {}), run: { id: "run_1", dry_run: false },
    openedAt: async () => new Map(),
    call: async (cap: string, input: any) => { calls.push({ cap, input }); return answer(cap, input) },
    tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); return r === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: r } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
    ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { ctx, skill, calls, notified }
}
const adviceOf = (b: any) => b.data.advice
const caps = (b: any) => adviceOf(b).prepared.map((p: any) => p.capability)

describe("Zain: registration and least privilege", () => {
  it("every registered Zain skill is safe, default-on, bilingual, finance, with known targets and no sensitive capability declared", () => {
    for (const k of [...ZAIN_BATCH1, ...ZAIN_BATCH2, ...ZAIN_BATCH3]) {
      const s = getSkill(k)!
      expect(s).toBeDefined()
      expect(s.specialist).toBe("finance")
      expect(() => assertLeastPrivilege(s)).not.toThrow()
      expect(defaultFor(k)).toMatchObject({ classification: "safe", default: "on" })
      expect(s.title.ar).toMatch(AR)
      expect(s.description.ar).toMatch(AR)
      expect(specialistActor("ten_1", s).platformAdmin).toBe(false)
      for (const c of s.capabilities) expect(NEVER_DECLARED).not.toContain(c)
    }
  })
})

describe("finance.vat_return_readiness", () => {
  const vat = { output: [], input: [], total_output: "100.000", total_input: "40.000", net_payable: "60.000" }
  const base = { reports: { vat }, caps: { "checkout.settings.get": { vat: { registered: true, number: "123456789012345" } }, "accounting.sync_status": { outbox: { pending: 0, dead_letter: 0, held_closed_period: 0, reconciliation_required: 0 } } } }
  it("is silent without a ledger", async () => {
    const { ctx, skill } = fake("finance.vat_return_readiness", { caps: base.caps })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
  it("prepares the last quarter, keeps filing and closing as separate steps, and never pre-fills the filing reference", async () => {
    const { ctx, skill, calls } = fake("finance.vat_return_readiness", base)
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toHaveLength(1)
    const b: any = ev.breaches[0]
    expect(b.subject_key).toBe("finance.vat_return:2026-07-01:2026-09-30")
    expect(b.data.vat_return_preview.not_a_filing).toBe(true)
    expect(b.data.vat_return_preview.steps.map((s: any) => s.key)).toEqual(["prepare", "file", "close_period"])
    const close = adviceOf(b).prepared.find((p: any) => p.capability === "finance.vat.close_period")
    expect(close.input.return_reference).toBe("")
    expect(close.requires_approval).toBe(true)
    expect(close.preview.en).toMatch(/does not file/i)
    expect(calls.some((c) => c.cap === "finance.vat.close_period")).toBe(false)
    expect(adviceOf(b).supporting.every((f: any) => f.source !== "projection")).toBe(true)
  })
  it("flags what is missing or unsynced instead of calling the return ready", async () => {
    const { ctx, skill } = fake("finance.vat_return_readiness", { ...base, caps: { ...base.caps, "accounting.sync_status": { outbox: { pending: 3 } } } })
    const b: any = (await skill.evaluate!(ctx)).breaches[0]
    expect(b.severity).toBe("warning")
    expect(b.data.vat_return_preview.status).toBe("needs_attention")
    expect(b.data.vat_return_preview.discrepancies.map((d: any) => d.code)).toContain("unsynced_pending")
  })
  it("says nothing for a business that is not registered and has no VAT", async () => {
    const { ctx, skill } = fake("finance.vat_return_readiness", { reports: { vat: { total_output: "0", total_input: "0", net_payable: "0" } }, caps: { "checkout.settings.get": { vat: { registered: false, number: null } } } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("finance.supplier_bills_due", () => {
  const payables = { invoices: [{ invoice: "PINV-1", supplier: "Gulf Paper", due_date: "2026-12-01", outstanding: "250.000" }, { invoice: "PINV-2", supplier: "Gulf Ink", due_date: "2026-12-12", outstanding: "80.500" }, { invoice: "PINV-3", supplier: "Late", due_date: "2027-02-01", outstanding: "10" }] }
  it("prepares an approval for a bill Sedra recorded, a task otherwise, and ignores bills not due soon", async () => {
    const { ctx, skill, calls } = fake("finance.supplier_bills_due", { reports: { payables }, caps: { "finance.purchases.status": { events: [{ event_id: "evt_1", erp_document: "PINV-1" }] } } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["finance.supplier_bill:PINV-1:2026-12-01", "finance.supplier_bill:PINV-2:2026-12-12"])
    const pay = adviceOf(ev.breaches[0]).prepared[0]
    expect(pay).toMatchObject({ capability: "finance.purchases.pay", requires_approval: true, input: { date: "2026-12-10", purchase_event_id: "evt_1", amount: "250.000", paid_from: "bank" } })
    expect(caps(ev.breaches[1])).toEqual(["memory.assignments.save"])
    expect(ev.breaches[0].severity).toBe("warning")
    expect(calls.some((c) => c.cap === "finance.purchases.pay")).toBe(false)
  })
  it("is silent without a ledger", async () => {
    const { ctx, skill } = fake("finance.supplier_bills_due", {})
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("finance.payables_ageing", () => {
  it("flags a large overdue share once per month, with the ledger's figures", async () => {
    const { ctx, skill } = fake("finance.payables_ageing", { reports: { payables: { invoices: [{ invoice: "A", due_date: "2026-10-01", outstanding: "300" }, { invoice: "B", due_date: "2027-01-01", outstanding: "100" }] } } })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["finance.payables_ageing:2026-12"])
    expect(adviceOf(ev.breaches[0]).supporting.every((f: any) => f.source === "accounting")).toBe(true)
  })
  it("says nothing when little is overdue", async () => {
    const { ctx, skill } = fake("finance.payables_ageing", { reports: { payables: { invoices: [{ invoice: "A", due_date: "2026-12-05", outstanding: "10" }, { invoice: "B", due_date: "2027-01-01", outstanding: "100" }] } } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("finance.bank_reconciliation_gap", () => {
  const rep = { book_balance: "900.000", uncleared: [{ event_id: "e1", date: "2026-11-01", amount: "50.000" }, { event_id: "e2", date: "2026-12-08", amount: "20.000" }] }
  it("prepares a clearing with an empty statement date for the stale items only", async () => {
    const { ctx, skill } = fake("finance.bank_reconciliation_gap", { reports: { bank_reconciliation: rep } })
    const b = (await skill.evaluate!(ctx)).breaches[0]
    const clear = adviceOf(b).prepared.find((p: any) => p.capability === "finance.bank.clear")
    expect(clear.input).toEqual({ date: "", items: ["e1"] })
    expect(clear.requires_approval).toBe(true)
  })
  it("is silent when nothing is old", async () => {
    const { ctx, skill } = fake("finance.bank_reconciliation_gap", { reports: { bank_reconciliation: { uncleared: [rep.uncleared[1]] } } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("finance.expense_anomalies", () => {
  const e = (id: string, date: string, amount: string, extra: any = {}) => ({ id, date, amount, currency_code: "BHD", category: "utilities", category_label: "Utilities", source: "manual", ...extra })
  it("flags a spike against the three-month average and a duplicate (delete only as an approval)", async () => {
    const expenses = [e("x1", "2026-12-03", "400"), e("y1", "2026-11-03", "100"), e("y2", "2026-10-03", "100"), e("y3", "2026-09-20", "100"), e("d1", "2026-11-20", "30", { document_number: "R-9", category: "fees" }), e("d2", "2026-11-20", "30", { document_number: "R-9", category: "fees" })]
    const { ctx, skill } = fake("finance.expense_anomalies", { caps: { "finance.expenses.list": { expenses } } })
    const ev = await skill.evaluate!(ctx)
    const keys = ev.breaches.map((b: any) => b.subject_key)
    expect(keys).toContain("finance.expense_spike:utilities:2026-12")
    expect(keys).toContain("finance.expense_duplicate:d2")
    const dup = ev.breaches.find((b: any) => b.subject_key === "finance.expense_duplicate:d2")
    expect(adviceOf(dup).prepared[0]).toMatchObject({ capability: "finance.expenses.delete", requires_approval: true, input: { id: "d2" } })
  })
  it("never prepares a delete for an expense that did not come from a person", async () => {
    const expenses = [e("a", "2026-11-20", "30", { document_number: "R-1", source: "import" }), e("b", "2026-11-20", "30", { document_number: "R-1", source: "import" })]
    const { ctx, skill } = fake("finance.expense_anomalies", { caps: { "finance.expenses.list": { expenses } } })
    const b = (await skill.evaluate!(ctx)).breaches[0]
    expect(caps(b)).toEqual(["memory.assignments.save"])
  })
})

describe("finance.cash_runway", () => {
  const cf = (closing: string, change: string) => ({ reports: { cash_flow: { opening_cash: "0", closing_cash: closing, net_change: change } } })
  it("labels cash as accounting and the runway as a projection with its assumption", async () => {
    const { ctx, skill } = fake("finance.cash_runway", cf("300.000", "-400.000"))
    const b = (await skill.evaluate!(ctx)).breaches[0]
    const sup = adviceOf(b).supporting
    expect(sup.find((f: any) => f.label.en.startsWith("Cash and bank")).source).toBe("accounting")
    expect(sup.find((f: any) => f.label.en.startsWith("Runway")).source).toBe("projection")
    expect(sup.some((f: any) => f.label.en === "Assumption")).toBe(true)
    expect(b.severity).toBe("warning")
  })
  it("is silent while cash grows, and without a ledger", async () => {
    expect((await fake("finance.cash_runway", cf("900", "100")).skill.evaluate!(fake("finance.cash_runway", cf("900", "100")).ctx)).breaches).toEqual([])
    const f = fake("finance.cash_runway", {})
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("finance.cost_centre_pl", () => {
  it("flags a losing cost centre and heavy unassigned spending, silent when no cost centres are used", async () => {
    const f = fake("finance.cost_centre_pl", { reports: { cost_center_pl: { rows: [{ cost_center: "Branch B", income: "100", expenses: "400", net: "-300" }, { cost_center: "(none)", income: "0", expenses: "500", net: "-500" }] } } })
    const keys = (await f.skill.evaluate!(f.ctx)).breaches.map((b: any) => b.subject_key)
    expect(keys).toEqual(["finance.cost_centre:Branch B:2026-12", "finance.cost_centre_unassigned:2026-12"])
    const g = fake("finance.cost_centre_pl", { reports: { cost_center_pl: { rows: [{ cost_center: "(none)", income: "10", expenses: "50", net: "-40" }] } } })
    expect((await g.skill.evaluate!(g.ctx)).breaches).toEqual([])
  })
})

describe("finance.fixed_assets_watch", () => {
  it("asks about depreciation as a question with a task, and prepares nothing that posts", async () => {
    const f = fake("finance.fixed_assets_watch", { reports: { fixed_assets: { rows: [{ asset: "A1", cost: "1000", accumulated_depreciation: "0", book_value: "1000", purchase_date: "2026-08-01", status: "Submitted" }, { asset: "A2", cost: "500", accumulated_depreciation: "0", purchase_date: "2026-12-01", status: "Submitted" }] } } })
    const b = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(caps(b)).toEqual(["memory.assignments.save"])
    expect(adviceOf(b).supporting[0].value).toBe("1")
  })
})

describe("finance.quotation_to_invoice", () => {
  it("flags only converted quotations with an order and no invoice after the grace days", async () => {
    const items = [{ id: "q1", document: "QTN-1", status: "converted", order_id: "ord_1", invoice: null, date: "2026-12-01", grand_total: "200.000", currency: "BHD" }, { id: "q2", status: "converted", order_id: "ord_2", invoice: "SINV-1", date: "2026-12-01" }, { id: "q3", status: "converted", order_id: "ord_3", invoice: null, date: "2026-12-09" }]
    const f = fake("finance.quotation_to_invoice", { caps: { "finance.quotations.list": { available: true, items } } })
    expect((await f.skill.evaluate!(f.ctx)).breaches.map((b: any) => b.subject_key)).toEqual(["finance.quotation_unbilled:q1"])
  })
})

describe("finance.month_end_close", () => {
  const reports = { balance_sheet: { balanced: true }, trial_balance: { total_debit: "10", total_credit: "10" }, bank_reconciliation: { uncleared: [{ event_id: "e", date: "2026-11-20", amount: "5" }] } }
  it("builds a checklist for last month, separates closing from filing, and prepares no ledger change", async () => {
    const f = fake("finance.month_end_close", { reports, caps: { "accounting.sync_status": { outbox: { pending: 0, dead_letter: 0, reconciliation_required: 0, held_closed_period: 0 } } } })
    ;(f.ctx as any).now = new Date("2026-12-03T10:00:00Z")
    const b: any = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(b.subject_key).toBe("finance.month_end:2026-11")
    expect(b.data.checklist.map((i: any) => i.state)).toEqual(["ok", "ok", "ok", "attention"])
    expect(adviceOf(b).recommend.en).toMatch(/separate step after you have filed/i)
    expect(caps(b)).toEqual(["memory.assignments.save"])
  })
  it("marks what it cannot see as not available and stays quiet outside the first days of the month", async () => {
    const f = fake("finance.month_end_close", { reports: { balance_sheet: {} } })
    ;(f.ctx as any).now = new Date("2026-12-03T10:00:00Z")
    expect(((await f.skill.evaluate!(f.ctx)).breaches[0] as any).data.checklist.map((i: any) => i.state)).toEqual(["unknown", "unknown", "unknown", "unknown"])
    const g = fake("finance.month_end_close", { reports })
    ;(g.ctx as any).now = new Date("2026-12-15T10:00:00Z")
    expect((await g.skill.evaluate!(g.ctx)).breaches).toEqual([])
  })
})

describe("finance.customer_credit_risk", () => {
  const ageing = { customers: [
    { customer: "Acme Trading", customer_id: "cus_a", total: "800", not_due: "100", d90_plus: "300", ledger_balance: "800" },
    { customer: "Small Co", customer_id: "cus_b", total: "300", not_due: "300", d90_plus: "0" },
  ] }
  const behaviour = { customers: [{ customer_id: "cus_a", late_payments: 4, avg_days_late: 40 }] }
  it("rates a high-risk customer with stated reasons, prepares only a task, and reads the Business classification", async () => {
    const f = fake("finance.customer_credit_risk", { reports: { receivables_ageing: ageing, customer_payment_behaviour: behaviour }, caps: { "customers.search": { customers: [{ id: "cus_a", kind: "business", business: { payment_terms_days: 30 } }] } } })
    const ev = await f.skill.evaluate!(f.ctx)
    const b: any = ev.breaches.find((x: any) => x.subject_key === "finance.credit_risk:cus_a")
    expect(b.data.risk_tier).toBe("high")
    expect(b.data.customer_kind).toBe("business")
    expect(adviceOf(b).supporting.some((x: any) => x.label.en === "Agreed terms (days)" && x.value === "30")).toBe(true)
    expect(caps(b)).toEqual(["memory.assignments.save"])
    expect(ev.breaches.some((x: any) => x.subject_key.startsWith("finance.credit_concentration"))).toBe(true)
  })
  it("never invents a classification when it cannot be read, and uses keys that cannot collide with Sara", async () => {
    const f = fake("finance.customer_credit_risk", { reports: { receivables_ageing: ageing, customer_payment_behaviour: behaviour } })
    const ev = await f.skill.evaluate!(f.ctx)
    const b: any = ev.breaches[0]
    expect(b.data.customer_kind).toBeNull()
    expect(ev.breaches.every((x: any) => !x.subject_key.startsWith("credit_exposure") && x.subject_key.startsWith("finance."))).toBe(true)
  })
  it("is the same whichever order the ledger returns the personal and company (:biz) party, and one customer is one breach", async () => {
    const rows = [
      { customer: "Acme Trading", customer_id: "cus_a", total: "500", not_due: "100", d90_plus: "0" },
      { customer: "Acme Trading WLL", customer_id: "cus_a:biz", total: "700", not_due: "0", d90_plus: "300" },
      { customer: "Small Co", customer_id: "cus_b", total: "300", not_due: "300", d90_plus: "0" },
    ]
    const beh = [{ customer_id: "cus_a", late_payments: 3, avg_days_late: 10 }, { customer_id: "cus_a:biz", late_payments: 4, avg_days_late: 40 }]
    const run = async (r: any[], b: any[]) => {
      const f = fake("finance.customer_credit_risk", { reports: { receivables_ageing: { customers: r }, customer_payment_behaviour: { customers: b } }, caps: { "customers.search": { customers: [{ id: "cus_a", kind: "both" }] } } })
      return (await f.skill.evaluate!(f.ctx)).breaches
    }
    const one = await run(rows, beh), two = await run([...rows].reverse(), [...beh].reverse())
    expect(JSON.stringify(one)).toBe(JSON.stringify(two))
    const risky = one.filter((x: any) => x.subject_key === "finance.credit_risk:cus_a")
    expect(risky).toHaveLength(1)
    expect((risky[0] as any).data).toMatchObject({ risk_tier: "high", customer_kind: "both" })
    expect(JSON.stringify(adviceOf(risky[0]))).toContain("1200.000 BHD")
    expect(mergeParties(rows)[0]).toMatchObject({ customer_id: "cus_a", total: 1200, d90_plus: 300, customer: "Acme Trading WLL", party_ids: ["cus_a", "cus_a:biz"] })
    expect(mergeBehaviour(beh).get("cus_a")).toMatchObject({ avg_days_late: 40 })
  })
  it("is silent without a ledger", async () => {
    const f = fake("finance.customer_credit_risk", {})
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("finance.cash_forecast", () => {
  const reports = {
    cash_flow: { closing_cash: "100.000", net_change: "0" },
    receivables: { rows: [{ invoice: "S1", customer: "Acme", due_date: "2027-02-15", total: "500", outstanding: "500" }] },
    payables: { invoices: [{ invoice: "P1", supplier: "Gulf Paper", due_date: "2026-12-20", outstanding: "400" }] },
    payment_plans: { plans: [] }, commitments: { open_purchase_orders: [] }, receivables_ageing: { customers: [] }, customer_payment_behaviour: { customers: [] },
  }
  it("says projected figures are projections, keeps the actual balance apart, ships assumptions, and warns on the first negative date", async () => {
    const f = fake("finance.cash_forecast", { reports })
    const b: any = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(b.data.forecast.kind).toBe("projection")
    expect(b.data.forecast.assumptions.length).toBeGreaterThan(3)
    const sup = adviceOf(b).supporting
    expect(sup.find((x: any) => x.label.en === "Cash and bank today").source).toBe("accounting")
    expect(sup.filter((x: any) => x.label.en.startsWith("Cash in")).every((x: any) => x.source === "projection")).toBe(true)
    expect(adviceOf(b).what.en).toMatch(/^Projected: your cash goes below zero on 2026-12-20/)
    expect(b.data.missing).toContain("expenses")
  })
  it("is silent when cash stays positive, and when the cash balance cannot be read", async () => {
    const f = fake("finance.cash_forecast", { reports: { ...reports, payables: { invoices: [] } } })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
    const g = fake("finance.cash_forecast", { reports: { payables: reports.payables } })
    expect((await g.skill.evaluate!(g.ctx)).breaches).toEqual([])
  })
})

describe("finance.financial_ratios", () => {
  it("flags a risk with its figures as accounting, and reports unavailable components as such", async () => {
    const f = fake("finance.financial_ratios", { reports: { profit_and_loss: { total_income: "1000", total_expenses: "1200", net_profit: "-200", expenses: [{ account: "Rent", amount: "1200" }] } } })
    const b: any = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(b.subject_key).toBe("finance.ratios:2026-12")
    const gm = b.data.ratios.find((r: any) => r.key === "gross_margin")
    expect(gm.value).toBeNull()
    expect(adviceOf(b).supporting.every((x: any) => x.source === "accounting")).toBe(true)
  })
  it("is silent when nothing is at risk", async () => {
    const f = fake("finance.financial_ratios", { reports: { profit_and_loss: { total_income: "1000", total_expenses: "500", net_profit: "500", expenses: [] } } })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("finance.recurring_expenses", () => {
  const rent = (d: string, a = "500") => ({ id: `r${d}`, date: d, amount: a, category: "rent", category_label: "Rent", supplier: "Landlord" })
  it("flags a regular monthly expense that is missing", async () => {
    const f = fake("finance.recurring_expenses", { caps: { "finance.expenses.list": { expenses: [rent("2026-08-01"), rent("2026-09-01"), rent("2026-10-01")], next_cursor: null } } })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches).toHaveLength(1)
    expect(adviceOf(ev.breaches[0]).what.en).toMatch(/was expected on .* and has not been recorded/)
  })
  it("is quiet when the expense arrived", async () => {
    const f = fake("finance.recurring_expenses", { caps: { "finance.expenses.list": { expenses: [rent("2026-09-01"), rent("2026-10-01"), rent("2026-11-01"), rent("2026-12-01")], next_cursor: null } } })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("finance.data_integrity", () => {
  it("reports an unbalanced book and held entries, repeats nothing Khalid owns, and changes nothing", async () => {
    const f = fake("finance.data_integrity", { reports: { balance_sheet: { balanced: false, total_assets: "10", total_liabilities: "4", total_equity: "5" }, trial_balance: { total_debit: "10", total_credit: "10" } }, caps: { "accounting.sync_status": { outbox: { dead_letter: 4, held_closed_period: 2 }, reconcile: {} } } })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches.map((b: any) => b.subject_key)).toEqual(["finance.integrity:balance_sheet", "finance.integrity:held_closed_period"])
    expect(ev.breaches.every((b: any) => caps(b).join() === "memory.assignments.save")).toBe(true)
  })
  it("is silent when everything balances", async () => {
    const f = fake("finance.data_integrity", { reports: { balance_sheet: { balanced: true }, trial_balance: { total_debit: "10", total_credit: "10" } }, caps: { "accounting.sync_status": { outbox: {}, reconcile: {} } } })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("finance.monthly_briefing", () => {
  const reports = { profit_and_loss: { total_income: "5000", total_expenses: "3000", net_profit: "2000" }, cash_flow: { closing_cash: "1500" }, receivables_ageing: { customers: [{ total: "400", not_due: "100" }] }, payables: { invoices: [{ outstanding: "250", due_date: "2026-12-01" }] } }
  const withDb = (f: any, day: string) => {
    f.ctx.now = new Date(`${day}T10:00:00Z`)
    f.ctx.container = { resolve: () => ({ raw: async () => ({ rows: [{ n: 3 }] }) }) }
    f.ctx.tenant = { ...tenant }
    return f
  }
  it("delivers once on the chosen day with accounting figures only, and is skipped on other days", async () => {
    const f = withDb(fake("finance.monthly_briefing", { reports }), "2026-12-03")
    const out: any = await f.skill.run!(f.ctx)
    expect(out.decision.month).toBe("2026-11")
    expect(f.notified).toHaveLength(1)
    expect(f.notified[0].n.body.en).toMatch(/profit 2000\.000 BHD/)
    expect(f.notified[0].to).toBe("managers_and_owners")
    const g = withDb(fake("finance.monthly_briefing", { reports }), "2026-12-04")
    expect((await g.skill.run!(g.ctx) as any).decision.skipped).toBe("not_the_day")
    expect(g.notified).toHaveLength(0)
  })
  it("sends nothing without a ledger", async () => {
    const f = withDb(fake("finance.monthly_briefing", {}), "2026-12-03")
    expect((await f.skill.run!(f.ctx) as any).decision.skipped).toBe("ledger_unavailable")
    expect(f.notified).toHaveLength(0)
  })
})
