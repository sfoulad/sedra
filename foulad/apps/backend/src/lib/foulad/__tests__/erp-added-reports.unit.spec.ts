const eligible = jest.fn()
const bizOf = jest.fn()
const ents = jest.fn()
jest.mock("../erp/period-blocked", () => ({ periodBlockedItems: async () => ({ items: [], count: 0, open_count: 0, has_more: false }) }))
jest.mock("../erp/outbox", () => ({ erpEligible: (...a: any[]) => eligible(...a), reconcilingItems: async () => ({ items: [], totals: [], count: 0, has_more: false }) }))
jest.mock("../erp/business", () => ({ erpBusinessOf: (...a: any[]) => bizOf(...a) }))
jest.mock("../business-modules", () => ({ entitlementsOf: (...a: any[]) => ents(...a) }))

import { ERP_REPORTS, ERP_REPORTS_NEEDING_FROM, erpReportBody } from "../erp/client"
import { FINANCE_REPORTS, runFinanceReport } from "../erp/finance-reports"
import { ADDED_REPORTS, REPORT_FILTER_KEYS, REPORT_SPECS, parseReportFilters } from "../erp/report-catalog"

const config = { url: "http://gw.test", keyId: "k", secret: "test-secret-not-real", timeoutMs: 1000 }
const NOW = new Date("2026-12-05T10:00:00Z")
const reply = (status: number, body: any, seen: any[] = []) => async (url: string, init: any) => { seen.push({ url, init }); return { status, text: async () => JSON.stringify(body) } }
const active = (features: Record<string, boolean> = { erp_accounting: true }) => {
  eligible.mockResolvedValue({ ok: true, tenant: { timezone: "Asia/Bahrain" } })
  bizOf.mockResolvedValue({ state: "ready", erp_business_id: "sb0123abcd" })
  ents.mockResolvedValue({ features })
}
const run = (input: any, send: any) => runFinanceReport({}, "tnt_1", input, { config, now: NOW, env: {}, send: { fetchImpl: send } })
const ok = (report: string, extra: any) => ({ message: { ok: true, report, company: "Acme Co", currency: "BHD", ...extra } })

beforeEach(() => { jest.resetAllMocks() })

describe("added ERP reports: the catalog and the shared path", () => {
  it("offers the 40 merchant reports: the original 22 plus 18 added; readiness and inventory_reconciliation stay internal", () => {
    expect(FINANCE_REPORTS).toHaveLength(40)
    expect(ADDED_REPORTS).toHaveLength(18)
    for (const r of ADDED_REPORTS) { expect(FINANCE_REPORTS).toContain(r); expect(ERP_REPORTS).toContain(r) }
    expect(FINANCE_REPORTS).not.toContain("readiness")
    expect(FINANCE_REPORTS).not.toContain("inventory_reconciliation")
    expect(Object.keys(REPORT_SPECS).sort()).toEqual([...ADDED_REPORTS].sort())
  })
  it("expenses needs from like the ERP; no other added report does", () => {
    expect(ERP_REPORTS_NEEDING_FROM).toContain("expenses")
    for (const r of ADDED_REPORTS) if (r !== "expenses") expect(ERP_REPORTS_NEEDING_FROM).not.toContain(r)
  })
  it("every filter key belongs to at least one report", () => {
    const used = new Set<string>()
    for (const r of ADDED_REPORTS) for (const k of Object.keys((REPORT_SPECS[r].filters as any).shape)) used.add(k)
    expect([...used].sort()).toEqual([...REPORT_FILTER_KEYS].sort())
  })
})

describe("strict per-report filters", () => {
  it("accepts each report's own filters and sends them at the top level, as the ERP reads them", async () => {
    active()
    const cases: Array<[any, any]> = [
      [{ report: "expenses", from: "2026-11-01", to: "2026-11-30", supplier_id: "sup_1", category: "rent", limit: 500, expense_account: "Rent - A", paid_through: "Bank - A" }, { supplier_id: "sup_1", category: "rent", limit: 500, expense_account: "Rent - A", paid_through: "Bank - A", from_date: "2026-11-01" }],
      [{ report: "monthly_expenses", months: 36 }, { months: 36 }],
      [{ report: "data_integrity", draft_days: 3650 }, { draft_days: 3650 }],
      [{ report: "purchase_orders", status: "partially_received", supplier_id: "sup_1", po_id: "po_12345678" }, { status: "partially_received", supplier_id: "sup_1", po_id: "po_12345678" }],
      [{ report: "item_supplier_prices", sku: "SKU-1", supplier_id: "sup_1" }, { sku: "SKU-1", supplier_id: "sup_1" }],
      [{ report: "suppliers", q: "gulf", limit: 200 }, { q: "gulf", limit: 200 }],
      [{ report: "customers", q: "ali", limit: 1 }, { q: "ali", limit: 1 }],
      [{ report: "expense_duplicates", supplier_id: "sup_1", supplier_invoice_no: "INV-9", amount: "125.500", window_days: 0, to: "2026-12-01" }, { supplier_id: "sup_1", supplier_invoice_no: "INV-9", amount: "125.500", window_days: 0 }],
      [{ report: "supplier_advances", supplier_id: "sup_1" }, { supplier_id: "sup_1" }],
      [{ report: "purchase_returns", supplier_id: "sup_1" }, { supplier_id: "sup_1" }],
      [{ report: "ageing_by_terms", side: "payables" }, { side: "payables" }],
      [{ report: "setup_status", start_date: "2026-01-01" }, { start_date: "2026-01-01" }],
      [{ report: "bank_match_suggestions", window_days: 30, bank_account_code: "bank_main" }, { window_days: 30, bank_account_code: "bank_main" }],
    ]
    for (const [input, expectedBody] of cases) {
      const seen: any[] = []
      const out: any = await run(input, reply(200, ok(input.report, {}), seen))
      expect(out).toMatchObject({ available: true, report: input.report })
      expect(JSON.parse(seen[0].init.body)).toMatchObject({ report: input.report, ...expectedBody })
    }
  })
  it("sends no filter keys for a report without filters and refuses any for it", async () => {
    active()
    const seen: any[] = []
    await run({ report: "chart_of_accounts" }, reply(200, ok("chart_of_accounts", { expense_accounts: [], funding_accounts: [] }), seen))
    expect(Object.keys(JSON.parse(seen[0].init.body)).sort()).toEqual(["report", "to_date"])
    await expect(run({ report: "chart_of_accounts", q: "x" }, reply(200, {}))).rejects.toMatchObject({ code: "invalid_input", details: { reason: "erp_report_invalid", field: "q" } })
  })
  it("refuses a filter the report does not take, including on the original reports", async () => {
    active()
    await expect(run({ report: "trial_balance", limit: 5 }, reply(200, {}))).rejects.toMatchObject({ details: { reason: "erp_report_invalid", field: "limit" } })
    await expect(run({ report: "expenses", from: "2026-11-01", to: "2026-11-30", months: 3 }, reply(200, {}))).rejects.toMatchObject({ details: { field: "months" } })
    await expect(run({ report: "suppliers", category: "rent" }, reply(200, {}))).rejects.toMatchObject({ details: { field: "category" } })
  })
  it("refuses out-of-range and mistyped values with the field", async () => {
    active()
    const bad: Array<[any, string]> = [
      [{ report: "suppliers", limit: 201 }, "limit"], [{ report: "customers", limit: 0 }, "limit"], [{ report: "expenses", from: "2026-11-01", to: "2026-11-30", limit: 501 }, "limit"],
      [{ report: "monthly_expenses", months: 37 }, "months"], [{ report: "monthly_expenses", months: 0 }, "months"], [{ report: "monthly_expenses", months: 1.5 }, "months"],
      [{ report: "data_integrity", draft_days: 3651 }, "draft_days"], [{ report: "bank_match_suggestions", window_days: 31 }, "window_days"],
      [{ report: "expense_duplicates", amount: "1.2345" }, "amount"], [{ report: "expense_duplicates", amount: "0" }, "amount"], [{ report: "expense_duplicates", amount: "5", window_days: 32 }, "window_days"],
      [{ report: "purchase_orders", status: "weird" }, "status"], [{ report: "ageing_by_terms", side: "both" }, "side"], [{ report: "setup_status", start_date: "2026-02-30" }, "start_date"],
      [{ report: "expenses", from: "2026-11-01", to: "2026-11-30", category: "travel" }, "category"], [{ report: "item_supplier_prices", sku: "bad sku" }, "sku"],
    ]
    for (const [input, field] of bad) await expect(run(input, reply(200, {}))).rejects.toMatchObject({ code: "invalid_input", details: { reason: "erp_report_invalid", field } })
  })
  it("expense_duplicates needs a supplier invoice pair or an amount, as the ERP does", () => {
    expect(parseReportFilters("expense_duplicates", {})).toEqual({ ok: false, field: "amount" })
    expect(parseReportFilters("expense_duplicates", { supplier_invoice_no: "I-1" })).toEqual({ ok: false, field: "supplier_invoice_no" })
    expect(parseReportFilters("expense_duplicates", { supplier_id: "s1", supplier_invoice_no: "I-1" })).toMatchObject({ ok: true })
    expect(parseReportFilters("expense_duplicates", { amount: "10" })).toMatchObject({ ok: true })
  })
  it("expenses requires from; the client refuses a missing from or a foreign filter before anything is sent", () => {
    expect(erpReportBody({ report: "expenses", to_date: "2026-11-30" })).toEqual({ invalid: "from_date" })
    expect(erpReportBody({ report: "warehouses", to_date: "2026-11-30", filters: { limit: 5 } })).toEqual({ invalid: "limit" })
    expect(erpReportBody({ report: "trial_balance", to_date: "2026-11-30", filters: { q: "x" } })).toEqual({ invalid: "q" })
    expect(Buffer.isBuffer(erpReportBody({ report: "warehouses", to_date: "2026-11-30" }))).toBe(true)
  })
  it("expenses over a span above 400 days is refused like the other from-required reports", async () => {
    active()
    await expect(run({ report: "expenses", from: "2025-01-01", to: "2026-11-30" }, reply(200, {}))).rejects.toMatchObject({ details: { reason: "erp_report_invalid", field: "from" } })
  })
})

describe("number typing for the added reports", () => {
  it("keeps counts, limits, quantities, flags and truncation as they are; money is an exact 3-decimal string", async () => {
    active()
    const out: any = await run({ report: "expenses", from: "2026-11-01", to: "2026-11-30" }, reply(200, ok("expenses", {
      expenses: [{ event_id: "e1", status: "posted", attachment_count: 2, exchange_rate: 0.376, net: 100, tax: 10, gross: 110, base_gross: 110, supplier: { id: "s1", name: "S" }, reference: { supplier_invoice_no: "A" } }],
      count: 1, truncated: true, totals: { posted_count: 1, posted_base_gross: 110, reversed_count: 0 },
    })))
    expect(out.data).toEqual({
      expenses: [{ event_id: "e1", status: "posted", attachment_count: 2, exchange_rate: 0.376, net: "100.000", tax: "10.000", gross: "110.000", base_gross: "110.000", supplier: { id: "s1", name: "S" }, reference: { supplier_invoice_no: "A" } }],
      count: 1, truncated: true, totals: { posted_count: 1, posted_base_gross: "110.000", reversed_count: 0 },
    })
    expect(out.currency).toBe("BHD")
    expect(JSON.stringify(out)).not.toContain("Acme")
  })
  it("purchase_orders: quantities and percentages stay numbers, rate and amounts are money", async () => {
    active()
    const out: any = await run({ report: "purchase_orders" }, reply(200, ok("purchase_orders", { purchase_orders: [{ po_id: "po_1", total: 50, per_received: 40, per_billed: 0, lines: [{ sku: "A", ordered: 10, received: 4, billed: 0, outstanding: 6, to_bill: 10, rate: 5, amount: 50 }] }], count: 1, truncated: false })))
    expect(out.data.purchase_orders[0]).toMatchObject({ total: "50.000", per_received: 40, per_billed: 0 })
    expect(out.data.purchase_orders[0].lines[0]).toEqual({ sku: "A", ordered: 10, received: 4, billed: 0, outstanding: 6, to_bill: 10, rate: "5.000", amount: "50.000" })
    expect(out.data).toMatchObject({ count: 1, truncated: false })
  })
  it("monthly_expenses, bank_match_suggestions and warehouses", async () => {
    active()
    const m: any = await run({ report: "monthly_expenses", months: 2 }, reply(200, ok("monthly_expenses", { months: 2, rows: [{ month: "2026-11", account: "Rent", amount: 300, count: 3 }], basis: "text" })))
    expect(m.data).toMatchObject({ months: 2, rows: [{ amount: "300.000", count: 3 }] })
    const b: any = await run({ report: "bank_match_suggestions", window_days: 3 }, reply(200, ok("bank_match_suggestions", { suggestions: [{ transaction: "t1", best: { amount: 12.5, days_apart: 2, competing_transactions: 0 } }], truncated: false, window_days: 3, writes_nothing: true, matched: 1, ambiguous: 0, unmatched: 0 })))
    expect(b.data).toMatchObject({ window_days: 3, writes_nothing: true, matched: 1, truncated: false, suggestions: [{ best: { amount: "12.500", days_apart: 2, competing_transactions: 0 } }] })
    expect(b.notes).toMatchObject({ clears_nothing: true })
    const w: any = await run({ report: "warehouses" }, reply(200, ok("warehouses", { warehouses: [{ name: "Stores", is_group: false, disabled: false, is_default: true, valuation: 7, items_in_stock: 4 }] })))
    expect(w.data.warehouses[0]).toEqual({ name: "Stores", is_group: false, disabled: false, is_default: true, valuation: "7.000", items_in_stock: 4 })
  })
  it("the ERP's 'not captured' text stays text, never 0", async () => {
    active()
    const out: any = await run({ report: "data_integrity" }, reply(200, ok("data_integrity", { all_clear: false, drafts: { count: 2, sample: ["x"] }, total: "not captured" })))
    expect(out.data).toEqual({ all_clear: false, drafts: { count: 2, sample: ["x"] }, total: "not captured" })
  })
  it("inventory_valuation is marked as current figures, not point in time", async () => {
    active()
    const out: any = await run({ report: "inventory_valuation", period: "today" }, reply(200, ok("inventory_valuation", { total_value: 12, items: [{ sku: "A", quantity: 3, value: 12 }] })))
    expect(out.data).toEqual({ total_value: "12.000", items: [{ sku: "A", quantity: 3, value: "12.000" }] })
    expect(out.notes).toMatchObject({ point_in_time: false })
  })
  it("masks supplier contact details", async () => {
    active()
    const out: any = await run({ report: "suppliers" }, reply(200, ok("suppliers", { suppliers: [{ supplier_id: "s1", name: "Gulf Co", email: "owner@gulf.example", phone: "+97333123456", version: 3 }], count: 1, truncated: false })))
    const s = out.data.suppliers[0]
    expect(s.email).not.toContain("owner")
    expect(s.phone).toMatch(/\*+456$/)
    expect(s).toMatchObject({ name: "Gulf Co", version: 3 })
  })
})

describe("errors and not-yet-available reports", () => {
  const added = "warehouses"
  it("an ERP that has no such report (404, an older 422 report:, 422 unexpected shape) is 'not available yet', not an error", async () => {
    active()
    for (const [status, body] of [[404, { message: { ok: false, error: "not found" } }], [422, { message: { ok: false, error: "invalid", detail: "report: trial_balance, vat" } }], [422, { message: { ok: false, error: "invalid", detail: "body: unexpected shape" } }]] as const) {
      const out: any = await run({ report: added }, reply(status, body))
      expect(out).toMatchObject({ available: false, reason: "report_not_available_yet", detail: "report_unknown", report: added, data: null })
    }
  })
  it("503 migration_not_ready is 'not available yet' with no retry; another 503 stays retryable", async () => {
    active()
    const out: any = await run({ report: "purchase_orders" }, reply(503, { ok: false, error: "migration_not_ready", code: "migration_not_ready", capability: "procurement", missing: ["x"] }))
    expect(out).toMatchObject({ available: false, reason: "report_not_available_yet", detail: "migration_not_ready" })
    await expect(run({ report: "purchase_orders" }, reply(503, { ok: false, error: "busy, retry" }))).rejects.toMatchObject({ code: "unavailable", details: { reason: "erp_retryable" } })
  })
  it("keeps the original meanings for the original reports (404 is no such account or party, an unknown-report 422 is refused)", async () => {
    active()
    await expect(run({ report: "general_ledger", account: "Nope" }, reply(404, { ok: false, error: "not found" }))).rejects.toMatchObject({ code: "not_found", details: { reason: "erp_report_not_found" } })
    await expect(run({ report: "trial_balance" }, reply(422, { ok: false, error: "invalid", detail: "report: x" }))).rejects.toMatchObject({ details: { reason: "erp_report_invalid" } })
  })
  it("a refused ledger request and a permanent failure are mapped as for the other reports", async () => {
    active()
    await expect(run({ report: "suppliers" }, reply(422, { ok: false, error: "invalid", detail: "limit: 1 to 200" }))).rejects.toMatchObject({ details: { reason: "erp_report_invalid" } })
    await expect(run({ report: "suppliers" }, reply(400, {}))).rejects.toMatchObject({ code: "unavailable", details: { reason: "erp_report_failed" } })
  })
  it("a business without a ledger gets the empty state with no ERP call", async () => {
    eligible.mockResolvedValue({ ok: false, reason: "disabled" })
    const seen: any[] = []
    const out: any = await run({ report: "expenses", from: "2026-11-01", to: "2026-11-30" }, reply(200, {}, seen))
    expect(out).toMatchObject({ available: false, reason: "erp_not_active", detail: "disabled" })
    expect(seen).toHaveLength(0)
  })
  it("tax_registrations needs the erp_accounting plan feature like the VAT family", async () => {
    active({ erp_accounting: false })
    const seen: any[] = []
    const out: any = await run({ report: "tax_registrations" }, reply(200, ok("tax_registrations", { registrations: [] }), seen))
    expect(out).toMatchObject({ available: false, reason: "erp_not_active", detail: "not_in_plan" })
    expect(seen).toHaveLength(0)
  })
})
