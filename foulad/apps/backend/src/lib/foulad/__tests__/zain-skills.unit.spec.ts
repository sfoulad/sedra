jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"
import { defaultFor } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-10T10:00:00Z")
const tenant = { id: "ten_1", name: "Shop", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
/** Capabilities a skill must never list: they exist only as prepared actions a person approves. */
const NEVER_DECLARED = ["finance.vat.close_period", "finance.purchases.pay", "finance.bank.clear", "accounting.retry_failed", "finance.expenses.delete", "finance.budgets.set", "finance.assets.acquire"]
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
    for (const k of ZAIN_BATCH1) {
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
    const b = ev.breaches[0]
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
    const b = (await skill.evaluate!(ctx)).breaches[0]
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
