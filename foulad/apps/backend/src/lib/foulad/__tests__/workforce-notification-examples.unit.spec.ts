jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import * as fs from "fs"
import * as path from "path"
import "../capabilities"
import { getSkill, listSkills } from "../workforce"
import { resolveParams } from "../workforce/params"
import { rebuildPrepared } from "../workforce/actions"
import { TARGET_SCREENS, isKnownTarget } from "../workforce/targets"

/**
 * Published, redacted example payloads for the Apple integration.
 * They are the real output of the skills' notice builders, with synthetic business inputs and
 * placeholder action ids (wfact_example_*). Regenerate with WRITE_FIXTURES=1.
 */
const FIXTURE = path.resolve(__dirname, "../../../../../../docs/contracts/workforce-notification-examples.json")
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_example", name: "Example Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
const AR = /[؀-ۿ]/

function fake(key: string, answers: Record<string, any>, o: { container?: any } = {}) {
  const skill = getSkill(key)!
  const ctx: any = {
    now, tenant, tenantId: "ten_example", params: resolveParams(skill, {}), container: o.container, run: { id: "run_example", dry_run: false },
    openedAt: async () => new Map(),
    call: async (cap: string, i: any) => (typeof answers[cap] === "function" ? answers[cap](i) : answers[cap]),
    tryCall: async (cap: string, i: any) => ({ ok: true, data: typeof answers[cap] === "function" ? answers[cap](i) : answers[cap] }),
    notify: async () => 1,
    ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  return { ctx, skill }
}

async function example(key: string, answers: Record<string, any>, pick: string, container?: any) {
  const { ctx, skill } = fake(key, answers, { container })
  const ev = await skill.evaluate!(ctx)
  const b = ev.breaches.find((x: any) => x.subject_key === pick)
  if (!b) throw new Error(`no breach ${pick} for ${key}: ${ev.breaches.map((x: any) => x.subject_key)}`)
  const n = skill.notice!(ctx, "opened", [{ data: b.data, subject_key: b.subject_key, severity: b.severity }])!
  let seq = 0
  const bound = await rebuildPrepared(n.data ?? {}, (_i: number, p: any) => ({
    id: `wfact_example_${++seq}`, kind: String(p.id), status: "prepared", expires_at: new Date(now.getTime() + 7 * 864e5),
  }))
  return {
    skill_key: key, subject: pick, severity: n.severity, title: n.title, body: n.body,
    data: { type: "workforce", specialist: skill.specialist, skill_key: key, route: "business.workforce.specialist", ...bound },
  }
}

async function runExample(key: string, answers: Record<string, any>, container: any, at: Date) {
  const skill = getSkill(key)!
  const sent: any[] = []
  const ctx: any = {
    now: at, tenant, tenantId: "ten_example", params: resolveParams(skill, {}), container, run: { id: "run_example", dry_run: false },
    openedAt: async () => new Map(), call: async (cap: string, i: any) => (typeof answers[cap] === "function" ? answers[cap](i) : answers[cap]), tryCall: async (cap: string, i: any) => ({ ok: true, data: typeof answers[cap] === "function" ? answers[cap](i) : answers[cap] }),
    notify: async (n: any) => { sent.push(n); return 1 }, ai: async (_o: any, fb: any) => ({ text: fb, ai: false }),
  }
  await skill.run!(ctx)
  const n = sent[0]
  let seq = 0
  const bound = await rebuildPrepared(n.data ?? {}, (_i: number, p: any) => ({ id: `wfact_example_${++seq}`, kind: String(p.id), status: "prepared", expires_at: new Date(at.getTime() + 7 * 864e5) }))
  return { skill_key: key, subject: "scheduled", severity: n.severity, title: n.title, body: n.body, data: { type: "workforce", specialist: skill.specialist, skill_key: key, route: "business.workforce.specialist", ...bound } }
}

describe("workforce notification examples and navigation vocabulary", () => {
  const week = (rev: number) => ["2026-12-02", "2026-11-25", "2026-11-18", "2026-11-11"].map((day) => ({ day, orders: 8, revenue: rev }))
  const sub = (o: any) => ({ status: "active", plan: { code: "growth" }, auto_renews: true, cancel_at_period_end: false, trial: { ends_at: null }, current_period_end: "2027-01-10T00:00:00Z", ...o })
  const ver = (o: any = {}) => ({ status: "verified", licence_expires_at: "2027-12-01T00:00:00Z", ...o })
  const ready = { provisioning: { state: "ready" }, outbox: { dead_letter: 2, reconciliation_required: 1 }, reconcile: { mismatch: 0 } }
  const spec = { key: "inventory", current: { runs: { total: 8, failed: 0, success_rate: 1 }, alerts: { raised: 0, resolution_rate: null } }, vs_target: {} }

  async function build() {
    return [
      await example("manager.team_watch", {
        "workforce.performance.get": { specialists: [spec] },
        "memory.assignments.list": { count: 2, assignments: [
          { id: "as_blocked", version: 1, title: "Restock oud", status: "blocked", blocker: "Supplier closed", specialist: "inventory" },
          { id: "as_overdue", version: 3, title: "Call customer", status: "todo", due_at: "2026-12-05T00:00:00Z", specialist: null },
        ] },
      }, "team_overdue:as_overdue"),
      await example("manager.team_watch", {
        "workforce.performance.get": { specialists: [spec] },
        "memory.assignments.list": { count: 1, assignments: [{ id: "as_blocked", version: 1, title: "Restock oud", status: "blocked", blocker: "Supplier closed", specialist: "inventory" }] },
      }, "team_blocked:as_blocked"),
      await example("manager.sales_anomaly_watch", {
        "reports.sales_summary": { currency_code: "BHD", orders: 40, by_day: [...week(100), { day: "2026-12-09", orders: 1, revenue: 20 }] },
      }, "sales_anomaly:drop"),
      await example("manager.financial_health_watch", {
        "finance.installments.outstanding": { available: true, counts: { overdue: 3 }, overdue_total_bhd: "150.000" },
        "accounting.sync_status": ready,
        "reports.sales_summary": { orders: 30, revenue: 1000, refunded: 200, currency_code: "BHD" },
      }, "fin:books_out_of_sync"),
      await example("manager.continuity_watch", {
        "subscription.get": sub({ status: "past_due", grace_ends_at: "2026-12-14T00:00:00Z" }), "business.verification.status": ver(),
      }, "continuity:past_due"),
      await example("manager.setup_readiness", {
        "business.setup.status": { items: [{ key: "payment_methods", state: "todo", required: true, title: { en: "Choose how customers pay", ar: "اختر طرق الدفع" }, target: { screen: "payments.settings" } }] },
        "accounting.setup_status": { eligible: false, state: "not_eligible" },
      }, "setup:payment_methods"),
      await example("manager.objective_pace_watch", {
        "memory.objectives.list": { count: 1, objectives: [{ id: "obj_1", title: "December sales", kpi: "net_sales", target_value: 1000, period_start: "2026-12-01T00:00:00Z", period_end: "2026-12-31T00:00:00Z" }] },
        "memory.objectives.progress": { progress: { current: 100, target: 1000, status: "behind", period_elapsed_percent: 30 } },
      }, "objective_behind:obj_1"),
      await example("manager.policy_guard", {
        "memory.policies.check": { checked: true, violations: [{ policy_id: "pol_1", title: "Max discount 20%", enforcement: "block", message: "Discount 40% is above the limit of 20%" }] },
      }, "policy:ap_1", { resolve: () => ({ listApprovalRequests: async () => [{ id: "ap_1", capability: "promotions.create", input: { n: 1 }, expires_at: "2026-12-11T00:00:00Z" }] }) }),
      await runExample("manager.strategic_insights", {
        "reports.sales_summary": (i: any) => { const m = (o: any) => ({ currency_code: "BHD", orders: 30, revenue: 1000, refunded: 0, net_revenue: 1000, top_products: [{ title: "Oud", revenue: 300 }], ...o }); return i.from.startsWith("2026-11") ? m({ net_revenue: 700, revenue: 900, refunded: 200, top_products: [{ title: "Oud", revenue: 600 }] }) : m({}) }, "memory.recommendations.propose": {},
      }, { resolve: () => ({ raw: async () => ({ rows: [] }) }) }, new Date("2026-12-02T06:00:00Z")),
      await example("sales.new_order_check", {
        "orders.list": { orders: [{ id: "ord_1", display_id: 1042, status: "pending", items: [] }], count: 1 },
        "orders.get": { shipping_methods: [{ name: "Delivery" }], ship_to: { city: null, has_phone: false } }, "inventory.levels.list": [],
      }, "order_check:ord_1"),
      await example("sales.delivery_confirmation", {
        "orders.list": { orders: [{ id: "ord_2", display_id: 1038, status: "pending", fulfillment_status: "shipped" }], count: 1 },
        "orders.get": { id: "ord_2", fulfillments: [{ id: "ful_1", shipped_at: "2026-12-01T10:00:00Z", delivered_at: null }] },
      }, "delivery_unconfirmed:ful_1"),
      await example("sales.cancellation_request", {
        "orders.customer_requests.list": { requests: [{ id: "req_1", order_id: "ord_3", order_display_id: 1040, kind: "cancel", status: "open", requested_at: "2026-12-09T08:00:00Z" }], count: 1, open_count: 1 },
        "orders.list": { orders: [{ id: "ord_3", display_id: 1040, payment_summary: { paid: 25, refunded: 0, outstanding: 0, payment_state: "paid" }, preparation_status: "new" }] },
      }, "cancel_request:req_1"),
      await example("sales.quotation_followup", {
        "finance.quotations.list": { available: true, items: [{ id: "quo_1", document: "SQTN-0007", status: "sent", valid_until: "2026-12-12", date: "2026-12-08", grand_total: "120.000", currency: "BHD" }] },
      }, "quotation:quo_1"),
      await example("sales.receivables_followup", {
        "finance.installments.outstanding": { instalments: [{ invoice: "SINV-0031", due_date: "2026-12-11", remaining: "25.000" }] },
        "finance.erp_report": { available: false },
      }, "instalment_due:SINV-0031:2026-12-11"),
      await example("sales.receivables_followup", {
        "finance.installments.outstanding": { instalments: [] },
        "finance.erp_report": (i: any) => (i.report === "receivables_ageing"
          ? { available: true, currency: "BHD", data: { customers: [{ customer: "Customer cus_example_1", customer_id: "cus_example_1", not_due: "0.000", d1_30: "0.000", d31_60: "0.000", d61_90: "420.000", d90_plus: "180.000", total: "600.000", documents: 3, oldest_due_date: "2026-08-21", ledger_balance: "600.000", unapplied_credit: "0.000" }], totals: {} } }
          : { available: true, currency: "BHD", data: { customers: [{ customer: "Customer cus_example_1", customer_id: "cus_example_1", payments: 4, paid: "900.000", avg_days_to_pay: 41, late_payments: 3, late_amount: "700.000", avg_days_late: 12, overdue_invoices: 3, overdue_outstanding: "600.000" }] } }),
      }, "credit_exposure:cus_example_1"),
      await example("manager.ledger_financial_insights", {
        "finance.erp_report": (i: any) => ({ available: true, currency: "BHD", data: ({
          profit_and_loss: { total_income: "1200.000", total_expenses: "1500.000", net_profit: "-300.000" },
          cash_flow: { opening_cash: "900.000", net_change: "-300.000", closing_cash: "600.000" },
          commitments: { payables_outstanding: "800.000", open_purchase_orders_total: "400.000", total_commitments: "1200.000" },
          receivables_ageing: { totals: { not_due: "100.000", d1_30: "0.000", d31_60: "0.000", d61_90: "300.000", d90_plus: "200.000", total: "600.000" } },
          budget_vs_actual: { rows: [{ budget: "Marketing", cost_center: "Marketing", account: "Marketing Expenses", budget_annual: "2000.000", actual: "1900.000", remaining: "100.000", used_percent: 95 }] },
        } as any)[i.report] }),
      }, "ledger:commitments_exceed_cash:2026-12"),
    ]
  }

  it("every target.screen emitted by an example, an advice entry or a prepared action is in the authoritative vocabulary", async () => {
    const screens = new Set<string>()
    for (const e of await build()) {
      const d: any = e.data
      for (const a of d.advice ?? []) { if (a.target) screens.add(a.target.screen); for (const p of a.prepared ?? []) if (p.target) screens.add(p.target.screen) }
      if (d.target) screens.add(d.target.screen)
    }
    expect(screens.size).toBeGreaterThan(0)
    for (const s of screens) expect(isKnownTarget(s)).toBe(true)
    // The source of truth is also checked against the skill sources, so a new screen string cannot slip in.
    const dir = path.resolve(__dirname, "../workforce")
    const used = new Set<string>()
    const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.ts$/.test(f.name)) for (const m of fs.readFileSync(p, "utf8").matchAll(/screen: "([a-z_.]+)"/g)) used.add(m[1]) } }
    walk(dir)
    used.delete("")
    for (const s of used) expect(Object.keys(TARGET_SCREENS)).toContain(s)
    expect(listSkills().length).toBe(54)
  })

  it("examples carry complete bilingual text, array-shaped prepared actions with server ids and states", async () => {
    for (const e of await build()) {
      expect(e.title.ar).toMatch(AR)
      expect(e.body.ar).toMatch(AR)
      const d: any = e.data
      expect(Array.isArray(d.advice)).toBe(true)
      for (const [i, a] of d.advice.entries()) {
        expect(Array.isArray(a.prepared ?? [])).toBe(true)
        for (const p of a.prepared ?? []) { expect(p.id).toMatch(/^wfact_example_/); expect(p.state).toBe("prepared"); expect(p.label.ar).toMatch(AR) }
        void i
      }
      for (const p of d.prepared_actions ?? []) { expect(typeof d.advice[p.advice_index]).toBe("object"); expect(p.id).toMatch(/^wfact_example_/) }
    }
  })

  it("matches the published examples file (regenerate with WRITE_FIXTURES=1)", async () => {
    const doc = {
      note: "Real output of the Khalid notice builders with synthetic business inputs and placeholder action ids (wfact_example_N). Production ids are wfact_<ulid>. Text is Core-rendered English and Arabic. Amounts are decimal strings.",
      generated_for: "Apple integration of the shared prepared-action lifecycle",
      examples: await build(),
    }
    const text = JSON.stringify(doc, null, 2) + "\n"
    if (process.env.WRITE_FIXTURES === "1") { fs.mkdirSync(path.dirname(FIXTURE), { recursive: true }); fs.writeFileSync(FIXTURE, text) }
    expect(fs.readFileSync(FIXTURE, "utf8")).toBe(text)
  })
})
