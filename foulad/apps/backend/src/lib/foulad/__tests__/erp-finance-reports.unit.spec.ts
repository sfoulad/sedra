const eligible = jest.fn()
const bizOf = jest.fn()
const ents = jest.fn()
jest.mock("../erp/period-blocked", () => ({ periodBlockedItems: async () => ({ items: [], count: 0, open_count: 0, has_more: false }) }))
jest.mock("../erp/outbox", () => ({ erpEligible: (...a: any[]) => eligible(...a), reconcilingItems: async () => ({ items: [], totals: [], count: 0, has_more: false }) }))
jest.mock("../erp/business", () => ({ erpBusinessOf: (...a: any[]) => bizOf(...a) }))
jest.mock("../business-modules", () => ({ entitlementsOf: (...a: any[]) => ents(...a) }))

import { FouladError } from "../errors"
import { decimalize, reportDecimals, resolveReportDates, runFinanceReport } from "../erp/finance-reports"

const config = { url: "http://gw.test", keyId: "k", secret: "test-secret-not-real", timeoutMs: 1000 }
const NOW = new Date("2026-12-05T10:00:00Z")
const reply = (status: number, body: any, seen: any[] = []) => async (url: string, init: any) => { seen.push({ url, init }); return { status, text: async () => JSON.stringify(body) } }
const active = () => {
  eligible.mockResolvedValue({ ok: true, tenant: { timezone: "Asia/Bahrain" } })
  bizOf.mockResolvedValue({ state: "ready", erp_business_id: "sb0123abcd" })
  ents.mockResolvedValue({ features: { erp_accounting: true } })
}
const run = (input: any, send: any, extra: any = {}) => runFinanceReport({}, "tnt_1", input, { config, now: NOW, env: {}, send: { fetchImpl: send }, ...extra })

beforeEach(() => { jest.resetAllMocks() })

describe("finance report dates", () => {
  it("resolves presets in the business timezone", () => {
    const d = (period: any, report: any = "vat") => resolveReportDates({ period, report }, "Asia/Bahrain", NOW)
    expect(d(undefined)).toEqual({ from: "2026-12-01", to: "2026-12-05", preset: "this_month" })
    expect(d("last_month")).toEqual({ from: "2026-11-01", to: "2026-11-30", preset: "last_month" })
    expect(d("this_quarter")).toMatchObject({ from: "2026-10-01", to: "2026-12-05" })
    expect(d("last_quarter")).toMatchObject({ from: "2026-07-01", to: "2026-09-30" })
    expect(d("last_year")).toMatchObject({ from: "2025-01-01", to: "2025-12-31" })
    expect(d("this_year", "balance_sheet")).toMatchObject({ from: null, to: "2026-12-05" })
    expect(resolveReportDates({ period: "today", report: "vat" }, "Asia/Bahrain", new Date("2026-12-05T22:00:00Z")).to).toBe("2026-12-06")
  })
  it("validates custom ranges", () => {
    const bad = (i: any) => { try { resolveReportDates(i, "Asia/Bahrain", NOW) } catch (e: any) { return e.details.reason } }
    expect(bad({ report: "vat", from: "2026-02-31", to: "2026-03-01" })).toBe("erp_report_invalid")
    expect(bad({ report: "vat", from: "2026-03-02", to: "2026-03-01" })).toBe("erp_report_invalid")
    expect(bad({ report: "vat", to: "2026-03-01" })).toBe("erp_report_invalid")
    expect(bad({ report: "vat", period: "today", from: "2026-03-01", to: "2026-03-02" })).toBe("erp_report_invalid")
    expect(bad({ report: "vat", from: "2024-01-01", to: "2026-03-02" })).toBe("erp_report_invalid")
    expect(resolveReportDates({ report: "receivables", to: "2026-03-02" }, "Asia/Bahrain")).toEqual({ from: null, to: "2026-03-02", preset: null })
  })
})

describe("decimalize", () => {
  it("turns numbers into 3-decimal strings and keeps the rest", () => {
    expect(decimalize({ a: 1.5, b: [{ c: 0 }], d: true, e: "x", f: null })).toEqual({ a: "1.500", b: [{ c: "0.000" }], d: true, e: "x", f: null })
  })
})

describe("decimalize by report currency (F10)", () => {
  it("BHD and a report that names no currency keep exactly 3 decimals, as the ERP contract says", () => {
    expect(reportDecimals("BHD")).toBe(3)
    expect(reportDecimals("bhd")).toBe(3)
    expect(reportDecimals(null)).toBe(3)
    expect(reportDecimals("")).toBe(3)
    expect(decimalize({ a: 12.5 }, undefined, reportDecimals("BHD"))).toEqual({ a: "12.500" })
  })
  it("another currency uses its own minor units: USD and SAR 2, JPY 0, KWD 3", () => {
    expect(reportDecimals("USD")).toBe(2)
    expect(reportDecimals("sar")).toBe(2)
    expect(reportDecimals("JPY")).toBe(0)
    expect(reportDecimals("KWD")).toBe(3)
    expect(decimalize({ a: 12.5, b: [{ c: 0 }] }, undefined, reportDecimals("USD"))).toEqual({ a: "12.50", b: [{ c: "0.00" }] })
    expect(decimalize({ a: 1001, b: 0 }, undefined, reportDecimals("JPY"))).toEqual({ a: "1001", b: "0" })
  })
  it("rounds exactly, half away from zero, not through a binary float", () => {
    expect(decimalize(1.0005)).toBe("1.001")
    expect(1.0005.toFixed(3)).toBe("1.000")
    expect(decimalize(-1.0005)).toBe("-1.001")
    expect(decimalize(1.005, undefined, 2)).toBe("1.01")
    expect(decimalize(Infinity)).toBeNull()
  })
  it("counts stay numbers wherever the currency's decimals are", () => {
    expect(decimalize({ documents: 4, total: 1.5 }, new Set(["documents"]), 2)).toEqual({ documents: 4, total: "1.50" })
  })
})

describe("runFinanceReport", () => {
  it("formats a non-BHD report with its own decimals and a BHD report with 3", async () => {
    active()
    const usd: any = await run({ report: "vat", period: "last_month" }, reply(200, { message: { ok: true, report: "vat", currency: "USD", from_date: "2026-11-01", to_date: "2026-11-30", output: [], input: [], total_output: 10.005, total_input: 2.5, net_payable: 7.5 } }))
    expect(usd.currency).toBe("USD")
    expect(usd.data).toMatchObject({ total_output: "10.01", total_input: "2.50", net_payable: "7.50" })
    const bhd: any = await run({ report: "vat", period: "last_month" }, reply(200, { message: { ok: true, report: "vat", currency: "BHD", from_date: "2026-11-01", to_date: "2026-11-30", output: [], input: [], total_output: 10.005, total_input: 2.5, net_payable: 7.5 } }))
    expect(bhd.data).toMatchObject({ total_output: "10.005", total_input: "2.500" })
  })
  it("returns ERP's VAT numbers as decimal strings with the currency and sends a signed read to the business's own id", async () => {
    active()
    const seen: any[] = []
    const out: any = await run({ report: "vat", period: "last_month" }, reply(200, { message: { ok: true, report: "vat", company: "Acme Co", currency: "BHD", from_date: "2026-11-01", to_date: "2026-11-30", output: [{ account: "VAT Output", amount: 10 }], input: [], total_output: 10, total_input: 2.5, net_payable: 7.5 } }, seen))
    expect(out).toMatchObject({ available: true, status: "beta", report: "vat", currency: "BHD", period: { from_date: "2026-11-01", to_date: "2026-11-30" }, notes: { filing_supported: false } })
    expect(out.data).toEqual({ output: [{ account: "VAT Output", amount: "10.000" }], input: [], total_output: "10.000", total_input: "2.500", net_payable: "7.500" })
    expect(JSON.stringify(out)).not.toContain("Acme")
    expect(seen).toHaveLength(1)
    expect(seen[0].init.headers["X-Sedra-Business"]).toBe("sb0123abcd")
    expect(JSON.parse(seen[0].init.body.toString())).toEqual({ report: "vat", from_date: "2026-11-01", to_date: "2026-11-30" })
  })
  it("passes statement_balance, party_id and account through for the right reports", async () => {
    active()
    const seen: any[] = []
    const ok = (r: string, extra: any = {}) => reply(200, { message: { ok: true, report: r, currency: "BHD", ...extra } }, seen)
    await run({ report: "bank_reconciliation", to: "2026-11-30", statement_balance: "100.500" }, ok("bank_reconciliation", { difference: -1 }))
    await run({ report: "customer_statement", period: "last_month", party_id: "cus_1" }, ok("customer_statement"))
    expect(JSON.parse(seen[0].init.body.toString())).toEqual({ report: "bank_reconciliation", to_date: "2026-11-30", statement_balance: "100.500" })
    expect(JSON.parse(seen[1].init.body.toString())).toMatchObject({ party_id: "cus_1" })
  })
  it("gives an empty state, with no ERP call, for a business without an active binding", async () => {
    const send = jest.fn()
    eligible.mockResolvedValue({ ok: false, reason: "not_test_business" })
    expect(await run({ report: "cash_flow", period: "today" }, send)).toMatchObject({ available: false, reason: "erp_not_active", detail: "not_test_business", data: null, status: "beta" })
    active(); bizOf.mockResolvedValue({ state: "provisioning", erp_business_id: "sb0123abcd" })
    expect(await run({ report: "cash_flow", period: "today" }, send)).toMatchObject({ available: false, detail: "ledger_not_ready" })
    bizOf.mockResolvedValue(null)
    expect(await run({ report: "cash_flow", period: "today" }, send)).toMatchObject({ detail: "ledger_none" })
    active()
    expect(await run({ report: "cash_flow", period: "today" }, send, { config: null })).toMatchObject({ detail: "gateway_not_configured" })
    expect(send).not.toHaveBeenCalled()
  })
  it("still rejects a bad request for a business without ERP", async () => {
    eligible.mockResolvedValue({ ok: false, reason: "disabled" })
    await expect(run({ report: "vat", from: "x", to: "y" }, jest.fn())).rejects.toBeInstanceOf(FouladError)
  })
  it("gates the VAT report on features.erp_accounting but not other reports", async () => {
    active(); ents.mockResolvedValue({ features: { erp_accounting: false } })
    const send = reply(200, { message: { ok: true, report: "cash_flow", currency: "BHD" } })
    expect(await run({ report: "vat", period: "today" }, jest.fn())).toMatchObject({ available: false, detail: "not_in_plan" })
    expect(await run({ report: "cash_flow", period: "today" }, send)).toMatchObject({ available: true })
  })
  it("maps ERP outcomes to errors", async () => {
    active()
    const err = async (status: number, body: any = {}) => run({ report: "customer_statement", period: "today", party_id: "p" }, reply(status, body)).catch((e) => e)
    expect((await err(422, { message: { detail: "party_id: x" } })).details).toMatchObject({ reason: "erp_report_invalid" })
    expect((await err(404)).code).toBe("not_found")
    const r = await err(503)
    expect(r.status).toBe(503)
    expect(r.details).toMatchObject({ reason: "erp_retryable", retry_after_seconds: 30 })
    expect((await err(403)).details).toMatchObject({ reason: "erp_report_failed" })
  })
  it("keeps nothing between calls (two businesses, two ids)", async () => {
    active()
    const seen: any[] = []
    const f = reply(200, { message: { ok: true, report: "receivables", currency: "BHD", rows: [], total_outstanding: 0 } }, seen)
    await run({ report: "receivables", to: "2026-11-30" }, f)
    bizOf.mockResolvedValue({ state: "ready", erp_business_id: "sb9999zzzz" })
    await run({ report: "receivables", to: "2026-11-30" }, f)
    expect(seen.map((s) => s.init.headers["X-Sedra-Business"])).toEqual(["sb0123abcd", "sb9999zzzz"])
  })
})

describe("finance intelligence reports (sedra-erp#58)", () => {
  const { ERP_REPORTS, ERP_REPORTS_NEEDING_FROM, erpReportBody } = require("../erp/client")
  const { FINANCE_REPORTS } = require("../erp/finance-reports")
  const NEW = ["receivables_ageing", "payables", "commitments", "customer_payment_behaviour", "product_profitability", "customer_profitability"]
  it("offers the six new reports; the three profitability and behaviour reports need from_date", () => {
    for (const r of NEW) { expect(ERP_REPORTS).toContain(r); expect(FINANCE_REPORTS).toContain(r) }
    for (const r of ["customer_payment_behaviour", "product_profitability", "customer_profitability"]) {
      expect(ERP_REPORTS_NEEDING_FROM).toContain(r)
      expect(erpReportBody({ report: r, to_date: "2026-12-10" })).toEqual({ invalid: "from_date" })
      expect(Buffer.isBuffer(erpReportBody({ report: r, from_date: "2026-01-01", to_date: "2026-12-10" }))).toBe(true)
    }
    for (const r of ["receivables_ageing", "payables", "commitments"]) expect(Buffer.isBuffer(erpReportBody({ report: r, to_date: "2026-12-10" }))).toBe(true)
  })
})

describe("VAT return and closed periods (ERP stand-in, sedra-erp docs/core-contracts erp-reports-finance-extensions.md and erp-tax-registration.md)", () => {
  const { ERP_REPORTS, ERP_REPORTS_NEEDING_FROM, erpReportBody } = require("../erp/client")
  const { FINANCE_REPORTS } = require("../erp/finance-reports")
  const vatReturn = {
    ok: true, report: "vat_return", company: "Acme Co", currency: "BHD", from_date: "2026-10-01", to_date: "2026-12-31",
    nbr_mapping: { status: "not mapped" },
    sales: { standard_rated: { net: 100, tax: 10, documents: 4 }, zero_rated: { net: 5, tax: 0, documents: 1 } },
    reconciliation: { reconciled: true, difference: { net_payable: 0 } },
    lifecycle: { filing: { status: "filed", period: { from: "2026-10-01", to: "2026-12-31" }, reference: "VAT-Q4" }, status: "partially_paid", net_payable: 7.5, paid: 3, refunded: 0, settled: 3, outstanding: 4.5, payments: [{ date: "2027-01-10", direction: "pay", amount: 3, event_id: "vatp_1", journal: "ACC-JV-1" }] },
  }
  it("offers vat_return (needs from_date) and closed_periods (to only)", () => {
    for (const r of ["vat_return", "closed_periods"]) { expect(ERP_REPORTS).toContain(r); expect(FINANCE_REPORTS).toContain(r) }
    expect(ERP_REPORTS_NEEDING_FROM).toContain("vat_return")
    expect(ERP_REPORTS_NEEDING_FROM).not.toContain("closed_periods")
    expect(erpReportBody({ report: "vat_return", to_date: "2026-12-31" })).toEqual({ invalid: "from_date" })
    expect(Buffer.isBuffer(erpReportBody({ report: "closed_periods", to_date: "2026-12-31" }))).toBe(true)
  })
  it("returns the return with money as decimal strings, document counts as integers and the lifecycle", async () => {
    active()
    const seen: any[] = []
    const out: any = await run({ report: "vat_return", from: "2026-10-01", to: "2026-12-31" }, reply(200, { message: vatReturn }, seen))
    expect(out).toMatchObject({ available: true, report: "vat_return", currency: "BHD", notes: { submission_to_authority: false, record_filing_with: "finance.vat.close_period" } })
    expect(out.data.sales.standard_rated).toEqual({ net: "100.000", tax: "10.000", documents: 4 })
    expect(out.data.lifecycle).toMatchObject({ status: "partially_paid", net_payable: "7.500", outstanding: "4.500", filing: { status: "filed", reference: "VAT-Q4" } })
    expect(out.data.lifecycle.payments[0].amount).toBe("3.000")
    expect(JSON.parse(seen[0].init.body)).toMatchObject({ report: "vat_return", from_date: "2026-10-01", to_date: "2026-12-31" })
    expect(JSON.stringify(out)).not.toContain("Acme")
  })
  it("reads closed periods without from_date", async () => {
    active()
    const out: any = await run({ report: "closed_periods", to: "2026-12-31" }, reply(200, { message: { ok: true, report: "closed_periods", currency: "BHD", to_date: "2026-12-31", periods: [{ from: "2026-10-01", to: "2026-12-31", closed_at: "2027-01-05 10:00:00", reference: "VAT-Q4", period: "VAT" }], latest_closed_date: "2026-12-31" } }))
    expect(out.data.periods[0]).toMatchObject({ reference: "VAT-Q4", to: "2026-12-31" })
    expect(out.data.latest_closed_date).toBe("2026-12-31")
  })
  it("gates vat_return on the accounting plan feature like vat", async () => {
    active()
    ents.mockResolvedValue({ features: { erp_accounting: false } })
    const out: any = await run({ report: "vat_return", from: "2026-10-01", to: "2026-12-31" }, reply(200, { message: vatReturn }))
    expect(out).toMatchObject({ available: false, reason: "erp_not_active", detail: "not_in_plan" })
  })
  it("gates closed_periods on the accounting plan feature like vat", async () => {
    active()
    ents.mockResolvedValue({ features: { erp_accounting: false } })
    const out: any = await run({ report: "closed_periods", to: "2026-12-31" }, reply(200, { message: { ok: true, report: "closed_periods", currency: "BHD", to_date: "2026-12-31", periods: [] } }))
    expect(out).toMatchObject({ available: false, reason: "erp_not_active", detail: "not_in_plan", data: null })
  })
  it("a period that straddles the VAT registration date is sent unchanged and answered as ERP computed it (Core clamps and recomputes nothing)", async () => {
    active()
    const seen: any[] = []
    const erpAnswer = { ...vatReturn, from_date: "2026-09-01", to_date: "2026-12-31", sales: { standard_rated: { net: 40, tax: 4, documents: 2 } }, lifecycle: undefined }
    const out: any = await run({ report: "vat_return", from: "2026-09-01", to: "2026-12-31" }, reply(200, { message: erpAnswer }, seen))
    expect(JSON.parse(seen[0].init.body)).toMatchObject({ report: "vat_return", from_date: "2026-09-01", to_date: "2026-12-31" })
    expect(out.period).toMatchObject({ from_date: "2026-09-01", to_date: "2026-12-31" })
    expect(out.data.sales.standard_rated).toEqual({ net: "40.000", tax: "4.000", documents: 2 })
  })
  it("surfaces an ERP that does not know the report yet as a refused request, not a crash", async () => {
    active()
    await expect(run({ report: "vat_return", from: "2026-10-01", to: "2026-12-31" }, reply(422, { message: { ok: false, error: "invalid", detail: "unknown report" } }))).rejects.toMatchObject({ details: { reason: "erp_report_invalid" } })
  })
})
