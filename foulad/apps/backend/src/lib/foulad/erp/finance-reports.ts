import { MathBN } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { currencyDecimals } from "../money-precision"
import { erpBusinessOf } from "./business"
import { ERP_REPORTS_NEEDING_FROM, erpGatewayConfig, erpReport, type ErpGatewayConfig, type ErpReportName, type ErpReportRequest, type ErpSendOptions } from "./client"
import { erpEligible } from "./outbox"
import { ADDED_REPORTS, parseReportFilters, reportGate, reportNotes, reportPlainKeys, REPORT_FILTER_KEYS, type ReportFilterKey } from "./report-catalog"

/**
 * Read-only finance reports from the ERP ledger (ADR 0021, owner direction 2026-12-05: ERP is the accounting engine,
 * Core a thin layer). Core computes nothing here: it validates the request, checks that the business has an active ERP
 * binding, asks ERP (`erpReport`, signed, read only) and returns ERP's numbers as decimal strings with the currency.
 *
 * - A business without an active ERP binding gets an explicit empty state (`available: false, reason: "erp_not_active"`),
 *   never an error and never a made-up number.
 * - Nothing is cached or kept: every call reads ERP for exactly one business (its own ERP business id, bound into the
 *   signature), so there is nothing that could leak between businesses.
 * - The ERP company name and the raw ERP envelope are not passed through.
 */

/**
 * The reports offered: the original 22 plus ADDED_REPORTS (report-catalog.ts: filters, plan gate and number typing per report).
 * Not offered: `readiness` (operator detail, folded into accounting.setup_status) and `inventory_reconciliation` (Core would have to supply its own quantities and movement ids).
 */
/** Reports of the VAT family: they need the VAT plan features (erp_accounting here, vat_reports in the capability). closed_periods exposes the VAT filing calendar, so it is gated like the VAT reports. */
export const VAT_FAMILY: ReadonlySet<string> = new Set(["vat", "vat_return", "closed_periods"])
export const FINANCE_REPORTS = ["vat", "bank_reconciliation", "cash_flow", "supplier_statement", "customer_statement", "receivables", "trial_balance", "profit_and_loss", "balance_sheet", "general_ledger", "fixed_assets", "budget_vs_actual", "cost_center_pl", "payment_plans", "receivables_ageing", "payables", "commitments", "customer_payment_behaviour", "product_profitability", "customer_profitability", "vat_return", "closed_periods", ...ADDED_REPORTS] as const satisfies readonly ErpReportName[]
export type FinanceReport = (typeof FINANCE_REPORTS)[number]
export const FINANCE_REPORT_PERIODS = ["today", "this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year"] as const
export type FinanceReportPeriod = (typeof FINANCE_REPORT_PERIODS)[number]

export type FinanceReportInput = {
  report: FinanceReport
  period?: FinanceReportPeriod
  /** YYYY-MM-DD (inclusive). With `to`, replaces `period`. */
  from?: string
  to?: string
  /** general_ledger: the account name as it appears in trial_balance. */
  account?: string
  /** customer_statement / supplier_statement: Sedra's customer or supplier id. */
  party_id?: string
  /** bank_reconciliation: the balance on the bank statement, a decimal string. */
  statement_balance?: string
  /** Added reports only (report-catalog.ts, each report takes its own subset; any other key is refused): */
  months?: number; draft_days?: number; status?: string; supplier_id?: string; po_id?: string; sku?: string; q?: string; limit?: number; expense_account?: string; paid_through?: string
  category?: string; supplier_invoice_no?: string; amount?: string; window_days?: number; bank_account_code?: string; side?: string; start_date?: string
}

export const RETRY_AFTER_SECONDS = 30
const DAY = 864e5
const ISO = /^\d{4}-\d{2}-\d{2}$/
export const MAX_SPAN_DAYS = 400

const invalid = (message: string, field: string) => new FouladError("invalid_input", message, { reason: "erp_report_invalid", field })

function realDate(s: string, field: string): number {
  const t = ISO.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN
  if (isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) throw invalid(`${field}: use a real date as YYYY-MM-DD`, field)
  return t
}
const iso = (t: number) => new Date(t).toISOString().slice(0, 10)

/** Today's date in the business timezone as YYYY-MM-DD. */
export function todayIn(tz: string, now: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

/** Resolves a preset (in the business timezone) or a custom from/to pair into inclusive ERP dates. Pure. */
export function resolveReportDates(input: Pick<FinanceReportInput, "period" | "from" | "to" | "report">, tz: string, now: Date = new Date()): { from: string | null; to: string; preset: FinanceReportPeriod | null } {
  const needsFrom = ERP_REPORTS_NEEDING_FROM.includes(input.report)
  if (input.from !== undefined || input.to !== undefined) {
    if (input.period !== undefined) throw invalid("Send either period or from and to, not both", "period")
    if (input.to === undefined) throw invalid("to: required with from", "to")
    const to = realDate(input.to, "to")
    if (input.from === undefined) {
      if (needsFrom) throw invalid("from: required for this report", "from")
      return { from: null, to: iso(to), preset: null }
    }
    const from = realDate(input.from, "from")
    if (from > to) throw invalid("from must not be after to", "from")
    if (needsFrom && (to - from) / DAY > MAX_SPAN_DAYS) throw new FouladError("invalid_input", `A period can be at most ${MAX_SPAN_DAYS} days`, { reason: "erp_report_invalid", field: "from" })
    return { from: iso(from), to: iso(to), preset: null }
  }
  const preset = input.period ?? "this_month"
  const today = todayIn(tz, now)
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)) - 1
  const qStart = Math.floor(m / 3) * 3
  const day = (yy: number, mm: number, dd: number) => iso(Date.UTC(yy, mm, dd))
  let from: string, to = today
  switch (preset) {
    case "today": from = today; break
    case "last_month": from = day(y, m - 1, 1); to = day(y, m, 0); break
    case "this_quarter": from = day(y, qStart, 1); break
    case "last_quarter": from = day(y, qStart - 3, 1); to = day(y, qStart, 0); break
    case "this_year": from = day(y, 0, 1); break
    case "last_year": from = day(y - 1, 0, 1); to = day(y - 1, 11, 31); break
    default: from = day(y, m, 1)
  }
  return { from: needsFrom ? from : null, to, preset }
}

/**
 * Decimals of the amounts of a report. The ERP contract (docs/contracts/erp-finance-reports.md) is "every amount is a decimal
 * string with 3 decimals" for a BHD ledger, and the ledger is BHD only today, so a BHD report (and a report that names no
 * currency) keeps exactly 3. Any other report currency uses its own minor units (USD 2, JPY 0, KWD 3), so a non-BHD ledger
 * is never shown with invented digits.
 */
export const reportDecimals = (currency: unknown): number =>
  typeof currency === "string" && currency.trim() !== "" && currency.trim().toLowerCase() !== "bhd" ? currencyDecimals(currency) : 3

/**
 * ERP returns amounts as JSON numbers; Core returns every one of them as a decimal string with the report currency's
 * decimals (`decimals`, default 3 = BHD). Rounded exactly (decimal, half away from zero), not through a binary float.
 */
export function decimalize(value: unknown, counts: ReadonlySet<string> = NO_COUNTS, decimals = 3): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? MathBN.convert(value).toFixed(decimals, 4) : null
  if (Array.isArray(value)) return value.map((v) => decimalize(v, counts, decimals))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, typeof v === "number" && counts.has(k) ? v : decimalize(v, counts, decimals)]))
  return value
}
const NO_COUNTS: ReadonlySet<string> = new Set()
/** Keys of the VAT return reports that are document counts, not money: they stay integers. */
const VAT_RETURN_COUNTS: ReadonlySet<string> = new Set(["documents"])

/** A supplier's contact details are masked like a customer's (the first letter and domain of an e-mail, the last three digits of a phone); the ledger's full values never leave Core through this report. */
function maskSupplierContacts(data: Record<string, unknown>): void {
  // The same masks as customers.ts (maskEmail, maskPhone); not imported from there because that module pulls in the Medusa link layer.
  const maskEmail = (e?: string | null) => (e ? e.replace(/^(.)[^@]*(@.*)$/, "$1***$2") : null)
  const maskPhone = (p?: string | null) => (p ? p.replace(/.(?=.{3})/g, "*") : null)
  for (const row of Array.isArray(data.suppliers) ? (data.suppliers as Record<string, any>[]) : []) {
    if (row && typeof row === "object") {
      if ("email" in row) row.email = maskEmail(row.email)
      if ("phone" in row) row.phone = maskPhone(row.phone)
    }
  }
}

const OMIT = new Set(["report", "company", "currency", "from_date", "to_date", "ok"])

/** `not_test_business` is retired (kept in the type for old clients); `not_bahrain`, `auto_provision_disabled` and `not_live_business` are new (additive). */
export type EmptyReason = "disabled" | "unknown_tenant" | "not_test_business" | "not_in_plan" | "not_bahrain" | "auto_provision_disabled" | "not_live_business" | "gateway_not_configured" | "ledger_not_ready" | "ledger_none"

export type FinanceReportResult =
  /** An added report this ERP deployment does not have yet (or whose migration is not ready): a clear, retry-free "not available yet", never an error. */
  | { available: false; status: "beta"; reason: "report_not_available_yet"; detail: "report_unknown" | "migration_not_ready"; report: FinanceReport; period: { preset: FinanceReportPeriod | null; from_date: string | null; to_date: string }; data: null }
  | { available: true; status: "beta"; source: "erp"; report: FinanceReport; currency: string | null; period: { preset: FinanceReportPeriod | null; from_date: string | null; to_date: string }; data: Record<string, unknown>; notes?: Record<string, unknown>; /** bank_reconciliation only (additive). */ unposted_reconciling_items?: { items: unknown[]; totals: unknown[]; count: number; has_more: boolean } }
  | { available: false; status: "beta"; reason: "erp_not_active"; detail: EmptyReason; report: FinanceReport; period: { preset: FinanceReportPeriod | null; from_date: string | null; to_date: string }; data: null; setup?: unknown }

export type RunOptions = { env?: NodeJS.ProcessEnv; config?: ErpGatewayConfig | null; now?: Date; send?: ErpSendOptions }

/**
 * An empty state is never a dead end: it carries the merchant's accounting setup status (accounting.setup_status: state, what is
 * missing and where to fix it). Additive; omitted if the status cannot be read (the empty state itself never fails because of it).
 */
async function setupOf(c: any, tenantId: string, env: NodeJS.ProcessEnv): Promise<{ setup?: unknown }> {
  try {
    return { setup: await require("./setup").erpSetupStatus(c, tenantId, env) }
  } catch {
    return {}
  }
}

/** Why a business has no active ERP binding, or the binding itself. Reads only. */
async function binding(c: any, tenantId: string, env: NodeJS.ProcessEnv, config: ErpGatewayConfig | null | undefined) {
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { ok: false as const, detail: gate.reason }
  const row = await erpBusinessOf(c, tenantId)
  if (!row) return { ok: false as const, detail: "ledger_none" as const }
  if (row.state !== "ready") return { ok: false as const, detail: "ledger_not_ready" as const }
  const cfg = config === undefined ? erpGatewayConfig(env) : config
  if (!cfg) return { ok: false as const, detail: "gateway_not_configured" as const }
  return { ok: true as const, cfg, erpBusinessId: String(row.erp_business_id), timezone: (gate.tenant?.timezone as string | undefined) ?? "Asia/Bahrain" }
}

/**
 * Runs one report for one business. Throws FouladError: invalid_input (reason erp_report_invalid), not_found (reason
 * erp_report_not_found), unavailable (reason erp_retryable with retry_after_seconds, or erp_report_failed).
 */
export async function runFinanceReport(c: any, tenantId: string, input: FinanceReportInput, opts: RunOptions = {}): Promise<FinanceReportResult> {
  const env = opts.env ?? process.env
  if (!(FINANCE_REPORTS as readonly string[]).includes(input.report)) throw invalid("report: unknown report", "report")
  const b = await binding(c, tenantId, env, opts.config)
  // Dates are validated before the empty state too, so a bad request is a bad request for every business.
  const pickedFilters = Object.fromEntries(REPORT_FILTER_KEYS.filter((k) => input[k as ReportFilterKey] !== undefined).map((k) => [k, input[k as ReportFilterKey]]))
  const filters = parseReportFilters(input.report, pickedFilters)
  if (!filters.ok) throw invalid(`${filters.field}: not valid for this report`, filters.field)
  const tz = b.ok ? b.timezone : "Asia/Bahrain"
  const dates = resolveReportDates(input, tz, opts.now)
  const period = { preset: dates.preset, from_date: dates.from, to_date: dates.to }
  // The VAT report needs the plan feature features.erp_accounting. PR256: also vat_reports (planned, depends on erp_accounting).
  // A fresh entitlement read, not the "ledger exists" shortcut: an existing ledger keeps receiving records, but VAT is a plan feature.
  if (b.ok && (VAT_FAMILY.has(input.report) || reportGate(input.report)?.vat === true) && (await require("../business-modules").entitlementsOf(c, tenantId)).features.erp_accounting !== true) {
    return { available: false, status: "beta", reason: "erp_not_active", detail: "not_in_plan", report: input.report, period, data: null, ...(await setupOf(c, tenantId, env)) }
  }
  if (!b.ok) return { available: false, status: "beta", reason: "erp_not_active", detail: b.detail, report: input.report, period, data: null, ...(await setupOf(c, tenantId, env)) }

  const req: ErpReportRequest = { report: input.report, to_date: dates.to }
  if (dates.from) req.from_date = dates.from
  if (input.account !== undefined) req.account = input.account
  if (input.party_id !== undefined) req.party_id = input.party_id
  if (input.statement_balance !== undefined) req.statement_balance = input.statement_balance
  if (Object.keys(filters.value).length) req.filters = filters.value
  const r = await erpReport(b.cfg, b.erpBusinessId, req, opts.send)
  switch (r.kind) {
    case "ok": {
      const currency = typeof r.report.currency === "string" ? r.report.currency : null
      const data = decimalize(Object.fromEntries(Object.entries(r.report).filter(([k]) => !OMIT.has(k))), input.report === "vat_return" ? VAT_RETURN_COUNTS : reportPlainKeys(input.report), reportDecimals(currency)) as Record<string, unknown>
      if (input.report === "suppliers") maskSupplierContacts(data)
      return {
        available: true, status: "beta", source: "erp", report: input.report, currency, period, data,
        ...(reportNotes(input.report) ? { notes: reportNotes(input.report)! } : {}),
        ...(input.report === "bank_match_suggestions" ? { notes: { clears_nothing: true, clear_with: "finance.bank.clear" } } : {}),
        ...(input.report === "vat" ? { notes: { computed_from: "ledger", filing_supported: false } } : {}),
        // The return is shaped from the ledger by tax class; Sedra does not submit it. Record the filing with finance.vat.close_period.
        ...(input.report === "vat_return" ? { notes: { computed_from: "ledger", submission_to_authority: false, record_filing_with: "finance.vat.close_period" } } : {}),
        // R1: money Core kept as reconciliation_required is listed beside the ledger's figures, never hidden.
        ...(input.report === "bank_reconciliation" ? { unposted_reconciling_items: await require("./outbox").reconcilingItems(c, tenantId, dates.to), period_blocked_items: await require("./period-blocked").periodBlockedItems(c, tenantId, dates.to) } : {}),
      }
    }
    case "not_available":
      return { available: false, status: "beta", reason: "report_not_available_yet", detail: r.reason, report: input.report, period, data: null }
    case "invalid":
      throw new FouladError("invalid_input", "The ledger refused this report request", { reason: "erp_report_invalid", ...(/^[A-Za-z0-9_.]{1,80}$/.test(String(r.detail ?? "")) ? { field: String(r.detail) } : {}) })
    case "not_found":
      throw new FouladError("not_found", "The ledger has no such account or party", { reason: "erp_report_not_found" })
    case "retryable":
      throw new FouladError("unavailable", "The ledger is busy. Try again shortly", { reason: "erp_retryable", retry_after_seconds: RETRY_AFTER_SECONDS })
    default:
      throw new FouladError("unavailable", "The ledger could not produce this report", { reason: "erp_report_failed" })
  }
}
