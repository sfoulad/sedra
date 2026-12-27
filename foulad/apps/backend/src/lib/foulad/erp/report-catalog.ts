import { z } from "zod"

/**
 * The ERP extension reports Core exposes through finance.erp_report beside the original 22 (sfoulad/sedra-erp
 * endpoint/sedra_erp reports_*.py, setup_reports.py). One table drives everything per report, so there is a single
 * implementation of the shared report path: the typed filters (strict, the ERP rejects unknown keys with 422), the plan
 * gate, which numbers stay numbers, and the notes. The original 22 reports are NOT in this table and behave exactly as before.
 *
 * Deliberately NOT exposed (see docs/mcp-coverage.md and the PR): `readiness` (operator detail: schema, tables and indexes;
 * Core already folds it into accounting.setup_status as readiness.erp_migration) and `inventory_reconciliation` (ERP compares
 * quantities and movement event ids that Core must supply from its own stock; a caller must never assert those, and Core has no
 * shared lookup for them yet).
 *
 * Pure: no imports from the client, the capability or the outbox, so every layer can use it (and tests that mock them still work).
 */

export const ADDED_REPORTS = [
  "inventory_valuation", "monthly_expenses", "data_integrity", "purchase_orders", "item_supplier_prices", "suppliers", "chart_of_accounts", "expenses", "expense_duplicates",
  "warehouses", "customers", "tax_registrations", "supplier_advances", "purchase_returns", "ageing_by_terms", "setup_status", "opening_status", "bank_match_suggestions",
] as const
export type AddedReport = (typeof ADDED_REPORTS)[number]
export const isAddedReport = (r: string): r is AddedReport => (ADDED_REPORTS as readonly string[]).includes(r)

/** Every filter key any added report takes. The capability input and the route accept exactly these beside the original keys. */
export const REPORT_FILTER_KEYS = ["months", "draft_days", "status", "supplier_id", "po_id", "sku", "q", "limit", "expense_account", "paid_through", "category", "supplier_invoice_no", "amount", "window_days", "bank_account_code", "side", "start_date"] as const
export type ReportFilterKey = (typeof REPORT_FILTER_KEYS)[number]
/** Filters whose value is a whole number (a query string value is coerced to a number by the route). */
export const REPORT_INTEGER_FILTERS: ReadonlySet<string> = new Set(["months", "draft_days", "limit", "window_days"])

const noControl = (s: string) => ![...s].some((c) => c.charCodeAt(0) < 32)
const short = z.string().regex(/^[A-Za-z0-9_.:@-]{1,64}$/, "1 to 64 letters, digits or . _ : @ -")
const text = (max: number) => z.string().trim().min(1).max(max).refine(noControl, "no control characters")
const int = (lo: number, hi: number) => z.number().int().min(lo).max(hi)
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((s) => new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s, "Use a real date")
/** A positive amount with at most 3 decimals, as an exact decimal string. */
const amount = z.string().trim().regex(/^\d{1,9}(\.\d{1,3})?$/, "Use a decimal such as 125.500").refine((s) => Number(s) > 0, "Must be above zero")
export const EXPENSE_REPORT_CATEGORIES = ["rent", "utilities", "salaries", "marketing", "supplies", "bank_fees", "other"] as const
export const PURCHASE_ORDER_STATUSES = ["draft", "open", "partially_received", "received", "cancelled"] as const

const F = {
  months: int(1, 36), draft_days: int(1, 3650), status: z.enum(PURCHASE_ORDER_STATUSES), supplier_id: short, po_id: z.string().regex(/^[A-Za-z0-9_.:-]{8,96}$/, "8 to 96 letters, digits or . _ : -"),
  sku: short, q: text(64), limit: int(1, 500), expense_account: text(140), paid_through: text(140), category: z.enum(EXPENSE_REPORT_CATEGORIES), supplier_invoice_no: text(64), amount,
  window_days: int(0, 31), bank_account_code: short, side: z.enum(["receivables", "payables"]), start_date: isoDate,
} as const

/** The capability input shape for all filter keys (each optional; the report's own strict schema then decides which keys it takes and with which bounds). */
export const REPORT_FILTER_SHAPE = Object.fromEntries(REPORT_FILTER_KEYS.map((k) => [k, F[k].optional()])) as { [P in ReportFilterKey]: z.ZodOptional<(typeof F)[P]> }

/** Which plan features a report needs (in addition to a ready ledger). `vat` also needs features.erp_accounting like the VAT family. Unset means included, as for the original gates. */
export type ReportGate = { feature: "expenses" | "purchasing" | "banking" | "vat_reports" | null; vat?: boolean }

type Spec = {
  /** ERP requires from_date. */
  from?: boolean
  gate: ReportGate
  filters: z.ZodTypeAny
  /** Numeric values under these keys (at any depth) stay JSON numbers: counts, limits, quantities, rates, versions. Everything else numeric is money: an exact 3-decimal string. */
  plain: ReadonlySet<string>
  notes?: Record<string, unknown>
}
const strict = (...keys: ReportFilterKey[]) => z.object(Object.fromEntries(keys.map((k) => [k, F[k].optional()]))).strict()
/** suppliers and customers take limit up to 200 (ERP SUPPLIER_LIMIT), expenses up to 500. */
/** bank_match_suggestions takes window_days 0-30 (expense_duplicates 0-31). */
const strictWindow30 = (...keys: ReportFilterKey[]) => z.object({ ...Object.fromEntries(keys.map((k) => [k, F[k].optional()])), window_days: int(0, 30).optional() }).strict()
const strictLimit200 = (...keys: ReportFilterKey[]) => z.object({ ...Object.fromEntries(keys.map((k) => [k, F[k].optional()])), limit: int(1, 200).optional() }).strict()
const none = z.object({}).strict()
const set = (...k: string[]): ReadonlySet<string> => new Set(k)
const NO_GATE: ReportGate = { feature: null }

export const REPORT_SPECS: Record<AddedReport, Spec> = {
  inventory_valuation: { gate: NO_GATE, filters: none, plain: set("count", "quantity", "qty"), notes: { as_of: "current", point_in_time: false, source: "ledger_bin" } },
  monthly_expenses: { gate: { feature: "expenses" }, filters: strict("months"), plain: set("months", "count") },
  data_integrity: { gate: NO_GATE, filters: strict("draft_days"), plain: set("count", "draft_days", "days") },
  purchase_orders: { gate: { feature: "purchasing" }, filters: strict("status", "supplier_id", "po_id"), plain: set("count", "quantity", "ordered", "received", "billed", "outstanding", "to_bill", "per_received", "per_billed") },
  item_supplier_prices: { gate: { feature: "purchasing" }, filters: strict("sku", "supplier_id"), plain: set("count", "documents", "quantity") },
  suppliers: { gate: { feature: "purchasing" }, filters: strictLimit200("q", "limit"), plain: set("count", "version") },
  chart_of_accounts: { gate: NO_GATE, filters: none, plain: set("count") },
  expenses: { from: true, gate: { feature: "expenses" }, filters: strict("supplier_id", "expense_account", "paid_through", "category", "limit"), plain: set("count", "attachment_count", "posted_count", "reversed_count", "exchange_rate", "version") },
  expense_duplicates: { gate: { feature: "expenses" }, filters: strict("supplier_id", "supplier_invoice_no", "amount", "window_days"), plain: set("count") },
  warehouses: { gate: NO_GATE, filters: none, plain: set("items_in_stock", "count") },
  customers: { gate: NO_GATE, filters: strictLimit200("q", "limit"), plain: set("count", "version") },
  tax_registrations: { gate: { feature: "vat_reports", vat: true }, filters: none, plain: set("version", "count") },
  supplier_advances: { gate: { feature: "purchasing" }, filters: strict("supplier_id"), plain: set("count") },
  purchase_returns: { gate: { feature: "purchasing" }, filters: strict("supplier_id"), plain: set("count", "docstatus", "is_return") },
  ageing_by_terms: { gate: { feature: "purchasing" }, filters: strict("side"), plain: set("invoices", "idx", "days", "days_overdue", "count") },
  setup_status: { gate: NO_GATE, filters: strict("start_date"), plain: set("accounts", "count", "checks", "provisioned_by_code", "profit_and_loss_rows") },
  opening_status: { gate: NO_GATE, filters: none, plain: set("count", "profit_and_loss_rows") },
  bank_match_suggestions: { gate: { feature: "banking" }, filters: strictWindow30("window_days", "bank_account_code"), plain: set("window_days", "days_apart", "competing_transactions", "matched", "ambiguous", "unmatched", "count") },
}

export const reportNeedsFrom = (r: string): boolean => isAddedReport(r) && REPORT_SPECS[r].from === true
export const reportGate = (r: string): ReportGate | null => (isAddedReport(r) ? REPORT_SPECS[r].gate : null)
export const reportPlainKeys = (r: string): ReadonlySet<string> => (isAddedReport(r) ? REPORT_SPECS[r].plain : new Set())
export const reportNotes = (r: string): Record<string, unknown> | null => (isAddedReport(r) ? REPORT_SPECS[r].notes ?? null : null)

/**
 * Validates the filters for one report against its strict schema. A key the report does not take (or an unknown key) is refused
 * with the key as the field. Original reports take none of these keys.
 */
export function parseReportFilters(report: string, given: Record<string, unknown>): { ok: true; value: Record<string, string | number> } | { ok: false; field: string } {
  const keys = Object.keys(given).filter((k) => given[k] !== undefined)
  if (!isAddedReport(report)) return keys.length ? { ok: false, field: keys[0] } : { ok: true, value: {} }
  const clean = Object.fromEntries(keys.map((k) => [k, given[k]]))
  const r = REPORT_SPECS[report].filters.safeParse(clean)
  if (!r.success) {
    const issue = r.error.issues[0]
    const field = issue?.code === "unrecognized_keys" ? String((issue as any).keys?.[0] ?? keys[0]) : String(issue?.path?.[0] ?? keys[0] ?? "filters")
    return { ok: false, field }
  }
  const value = r.data as Record<string, string | number>
  // expense_duplicates (ERP rule): a draft needs supplier_id with supplier_invoice_no, or amount.
  if (report === "expense_duplicates") {
    if (value.supplier_invoice_no !== undefined && value.supplier_id === undefined) return { ok: false, field: "supplier_invoice_no" }
    if (!(value.supplier_id !== undefined && value.supplier_invoice_no !== undefined) && value.amount === undefined) return { ok: false, field: "amount" }
  }
  return { ok: true, value }
}

/** The `report` input's own description for assistants and the app: every report and its filters (kept out of the tool description, which has a length budget). */
export const REPORT_CATALOGUE =
  "Report id. Ledger reports: trial_balance, profit_and_loss, balance_sheet, receivables, receivables_ageing, payables, commitments, cash_flow, general_ledger (account), customer_statement and supplier_statement (party_id), fixed_assets, payment_plans, budget_vs_actual, cost_center_pl, customer_payment_behaviour, product_profitability, customer_profitability, bank_reconciliation (statement_balance), vat, vat_return, closed_periods. " +
  "Also: inventory_valuation (current stock value), chart_of_accounts, warehouses, data_integrity (draft_days 1-3650), opening_status, setup_status (start_date), tax_registrations (as of the end date), " +
  "monthly_expenses (months 1-36), expenses (needs from and to; supplier_id, expense_account, paid_through, category rent|utilities|salaries|marketing|supplies|bank_fees|other, limit up to 500), expense_duplicates (supplier_id with supplier_invoice_no, or amount; window_days 0-31 around the draft date given as to), " +
  "suppliers and customers (q, limit up to 200), purchase_orders (status draft|open|partially_received|received|cancelled, supplier_id, po_id), item_supplier_prices (sku, supplier_id), supplier_advances and purchase_returns (supplier_id), ageing_by_terms (side receivables|payables), bank_match_suggestions (window_days 0-30, bank_account_code). " +
  "Not offered: readiness, inventory_reconciliation."
