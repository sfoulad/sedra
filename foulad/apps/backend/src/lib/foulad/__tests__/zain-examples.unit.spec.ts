jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import * as fs from "fs"
import * as path from "path"
import "../capabilities"
import { getSkill } from "../workforce"
import { resolveParams } from "../workforce/params"
import { rebuildPrepared } from "../workforce/actions"
import { isKnownTarget } from "../workforce/targets"

/**
 * Published examples of Zain's (finance) notifications for the Apple integration: the real output of each skill's evaluate and
 * notice builders on synthetic ledger data, with placeholder action ids (wfact_example_N). Regenerate with WRITE_FIXTURES=1.
 */
const FIXTURE = path.resolve(__dirname, "../../../../../../docs/contracts/zain-notification-examples.json")
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_example", name: "Example Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
const AR = /[؀-ۿ]/
const reports = (m: Record<string, any>) => (i: any) => (m[i.report] === undefined ? { available: false } : { available: true, currency: "BHD", data: m[i.report] })

function ctxFor(key: string, answers: Record<string, any>, at = now, container?: any) {
  const skill = getSkill(key)!
  const sent: any[] = []
  const ans = (cap: string, i: any) => (typeof answers[cap] === "function" ? answers[cap](i) : answers[cap])
  const ctx: any = {
    now: at, tenant, tenantId: "ten_example", params: resolveParams(skill, {}), container, run: { id: "run_example", dry_run: false },
    openedAt: async () => new Map(), call: async (cap: string, i: any) => ans(cap, i),
    tryCall: async (cap: string, i: any) => { const d = ans(cap, i); return d === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: d } },
    notify: async (n: any) => { sent.push(n); return 1 }, ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { skill, ctx, sent }
}
const bind = async (n: any, at: Date) => { let seq = 0; return rebuildPrepared(n.data ?? {}, (_i: number, p: any) => ({ id: `wfact_example_${++seq}`, kind: String(p.id), status: "prepared", expires_at: new Date(at.getTime() + 7 * 864e5) })) }

async function example(key: string, answers: Record<string, any>, pick: string) {
  const { skill, ctx } = ctxFor(key, answers)
  const ev = await skill.evaluate!(ctx)
  const b = ev.breaches.find((x: any) => x.subject_key === pick)
  if (!b) throw new Error(`no breach ${pick} for ${key}: ${ev.breaches.map((x: any) => x.subject_key)}`)
  const n = skill.notice!(ctx, "opened", [{ data: b.data, subject_key: b.subject_key, severity: b.severity }])!
  const d: any = await bind(n, now)
  // The structured payloads the app renders beside the advice (VAT preview, forecast, checklist) travel with the episode data.
  const extra: any = {}
  for (const k of ["vat_return_preview", "forecast", "checklist", "ratios", "risk_tier", "reasons", "customer_kind", "missing"]) if ((b.data as any)[k] !== undefined) extra[k] = (b.data as any)[k]
  return { skill_key: key, subject: pick, severity: n.severity, title: n.title, body: n.body, episode_data: extra, data: { type: "workforce", specialist: skill.specialist, skill_key: key, route: "business.workforce.specialist", ...d } }
}

async function briefing() {
  const at = new Date("2026-12-03T06:00:00Z")
  const { skill, ctx, sent } = ctxFor("finance.monthly_briefing", {
    "finance.erp_report": reports({ profit_and_loss: { total_income: "5200.000", total_expenses: "3900.500", net_profit: "1299.500" }, cash_flow: { closing_cash: "2840.250" }, receivables_ageing: { customers: [{ total: "1200.000", not_due: "700.000" }] }, payables: { invoices: [{ outstanding: "640.000", due_date: "2026-12-01" }, { outstanding: "300.000", due_date: "2026-12-20" }] } }),
  }, at, { resolve: () => ({ raw: async () => ({ rows: [{ n: 4 }] }) }) })
  await skill.run!(ctx)
  const n = sent[0]
  return { skill_key: "finance.monthly_briefing", subject: "scheduled", severity: n.severity, title: n.title, body: n.body, data: { type: "workforce", specialist: "finance", skill_key: "finance.monthly_briefing", route: "business.workforce.specialist", ...(await bind(n, at)) } }
}

const ledger = {
  vat: { output: [], input: [], total_output: "1840.000", total_input: "620.500", net_payable: "1219.500" },
  payables: { invoices: [{ invoice: "PINV-0042", supplier: "Gulf Paper Co", due_date: "2026-12-04", outstanding: "250.000" }, { invoice: "PINV-0050", supplier: "Gulf Ink", due_date: "2026-12-12", outstanding: "80.500" }, { invoice: "PINV-0011", supplier: "Old Supplier", due_date: "2026-09-30", outstanding: "300.000" }] },
}

async function build() {
  const e = (id: string, date: string, amount: string, x: any = {}) => ({ id, date, amount, currency_code: "BHD", category: "utilities", category_label: "Utilities", source: "manual", ...x })
  return [
    await example("finance.vat_return_readiness", { "finance.erp_report": reports({ vat: ledger.vat }), "checkout.settings.get": { vat: { registered: true, number: "123456789012345" } }, "accounting.sync_status": { outbox: { pending: 2, dead_letter: 0 } } }, "finance.vat_return:2026-07-01:2026-09-30"),
    await example("finance.supplier_bills_due", { "finance.erp_report": reports({ payables: ledger.payables }), "finance.purchases.status": { events: [{ event_id: "evt_example_1", erp_document: "PINV-0042" }] } }, "finance.supplier_bill:PINV-0042:2026-12-04"),
    await example("finance.payables_ageing", { "finance.erp_report": reports({ payables: ledger.payables }) }, "finance.payables_ageing:2026-12"),
    await example("finance.bank_reconciliation_gap", { "finance.erp_report": reports({ bank_reconciliation: { book_balance: "2840.250", uncleared: [{ event_id: "evt_example_2", date: "2026-11-02", amount: "120.000" }, { event_id: "evt_example_3", date: "2026-11-05", amount: "-45.500" }] } }) }, "finance.bank_uncleared:2026-12"),
    await example("finance.expense_anomalies", { "finance.expenses.list": { expenses: [e("exp_example_1", "2026-12-03", "400"), e("exp_example_2", "2026-11-03", "100"), e("exp_example_3", "2026-10-03", "100"), e("exp_example_4", "2026-09-20", "100")] } }, "finance.expense_spike:utilities:2026-12"),
    await example("finance.cash_runway", { "finance.erp_report": reports({ cash_flow: { opening_cash: "1050.000", closing_cash: "450.000", net_change: "-600.000" } }) }, "finance.cash_runway:2026-12"),
    await example("finance.cost_centre_pl", { "finance.erp_report": reports({ cost_center_pl: { rows: [{ cost_center: "Branch B", income: "800.000", expenses: "1500.000", net: "-700.000" }, { cost_center: "Branch A", income: "3000.000", expenses: "1200.000", net: "1800.000" }] } }) }, "finance.cost_centre:Branch B:2026-12"),
    await example("finance.fixed_assets_watch", { "finance.erp_report": reports({ fixed_assets: { rows: [{ asset: "AST-0001", name: "Oven", cost: "1800.000", accumulated_depreciation: "0.000", book_value: "1800.000", purchase_date: "2026-08-01", status: "Submitted" }] } }) }, "finance.fixed_assets:2026-12"),
    await example("finance.quotation_to_invoice", { "finance.quotations.list": { available: true, items: [{ id: "quo_example_1", document: "SQTN-0007", status: "converted", order_id: "ord_example_1", invoice: null, date: "2026-12-01", grand_total: "420.000", currency: "BHD" }] } }, "finance.quotation_unbilled:quo_example_1"),
    await example("finance.month_end_close", { "finance.erp_report": reports({ balance_sheet: { balanced: true }, trial_balance: { total_debit: "9000.000", total_credit: "9000.000" }, bank_reconciliation: { uncleared: [{ event_id: "e1", date: "2026-11-20", amount: "20" }] } }), "accounting.sync_status": { outbox: { pending: 0, dead_letter: 0, reconciliation_required: 0, held_closed_period: 0 } } }, "finance.month_end:2026-11"),
    await example("finance.customer_credit_risk", {
      "finance.erp_report": reports({ receivables_ageing: { customers: [{ customer: "Acme Trading", customer_id: "cus_example_1", total: "900.000", not_due: "100.000", d90_plus: "300.000", ledger_balance: "900.000" }, { customer: "Small Co", customer_id: "cus_example_2", total: "100.000", not_due: "100.000", d90_plus: "0" }] }, customer_payment_behaviour: { customers: [{ customer_id: "cus_example_1", late_payments: 4, avg_days_late: 40 }] } }),
      "customers.search": { customers: [{ id: "cus_example_1", kind: "business", business: { payment_terms_days: 30 } }] },
    }, "finance.credit_risk:cus_example_1"),
    await example("finance.cash_forecast", { "finance.erp_report": reports({ cash_flow: { closing_cash: "100.000", net_change: "0" }, receivables: { rows: [{ invoice: "SINV-0100", customer: "Acme Trading", due_date: "2027-02-15", total: "500", outstanding: "500" }] }, payables: { invoices: [{ invoice: "PINV-0042", supplier: "Gulf Paper Co", due_date: "2026-12-20", outstanding: "400" }] }, payment_plans: { plans: [] }, commitments: { open_purchase_orders: [] }, receivables_ageing: { customers: [] }, customer_payment_behaviour: { customers: [] } }) }, "finance.cash_forecast:2026-12"),
    await example("finance.financial_ratios", { "finance.erp_report": reports({ profit_and_loss: { total_income: "1000", total_expenses: "1200", net_profit: "-200", expenses: [{ account: "Cost of Goods Sold - EX", amount: "700" }, { account: "Rent - EX", amount: "500" }] }, cash_flow: { closing_cash: "300" }, receivables: { total_outstanding: "400" }, payables: { invoices: [{ outstanding: "500" }] }, inventory_valuation: { total_value: "600" }, balance_sheet: { total_liabilities: "900", total_equity: "800" } }) }, "finance.ratios:2026-12"),
    await example("finance.recurring_expenses", { "finance.expenses.list": { expenses: ["2026-08-01", "2026-09-01", "2026-10-01"].map((d) => e(`exp_${d}`, d, "500", { category: "rent", category_label: "Rent", supplier: "Landlord" })), next_cursor: null } }, "finance.recurring:s:landlord:2026-10-01"),
    await example("finance.data_integrity", { "finance.erp_report": reports({ balance_sheet: { balanced: true }, trial_balance: { total_debit: "9000.000", total_credit: "9000.000" } }), "accounting.sync_status": { outbox: { held_closed_period: 2 }, reconcile: {} } }, "finance.integrity:held_closed_period"),
    await briefing(),
  ]
}

describe("Zain notification examples", () => {
  it("every example is bilingual, links only known screens and prepares only tasks or approvals", async () => {
    for (const x of await build()) {
      expect(x.title.ar).toMatch(AR)
      expect(x.body.ar).toMatch(AR)
      const d: any = x.data
      const screens = new Set<string>()
      if (d.target) screens.add(d.target.screen)
      for (const a of d.advice ?? []) { if (a.target) screens.add(a.target.screen); for (const p of a.prepared ?? []) { if (p.target) screens.add(p.target.screen); expect(p.id).toMatch(/^wfact_example_/); expect(["memory.assignments.save", "finance.vat.close_period", "finance.purchases.pay", "finance.bank.clear", "finance.expenses.delete"]).toContain(p.capability); if (p.capability !== "memory.assignments.save") expect(p.requires_approval).toBe(true) } }
      for (const s of screens) expect(isKnownTarget(s)).toBe(true)
    }
  })
  it("matches the published examples file (regenerate with WRITE_FIXTURES=1)", async () => {
    const doc = { note: "Real output of Zain's skills with synthetic ledger data and placeholder action ids (wfact_example_N). Figures labelled accounting come from the ledger; projection is computed forward from stated assumptions. Production ids are wfact_<ulid>.", generated_for: "Apple integration of Zain (Finance Intelligence, Round 3)", examples: await build() }
    const text = JSON.stringify(doc, null, 2) + "\n"
    if (process.env.WRITE_FIXTURES === "1") { fs.mkdirSync(path.dirname(FIXTURE), { recursive: true }); fs.writeFileSync(FIXTURE, text) }
    expect(fs.readFileSync(FIXTURE, "utf8")).toBe(text)
  })
})
