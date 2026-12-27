import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"
import { REPORT_FILTER_KEYS, REPORT_INTEGER_FILTERS } from "../../../../../../../../lib/foulad/erp/report-catalog"

/**
 * GET /sedra/app/businesses/{tenant}/finance/reports/{report}?period|from&to&account&party_id&statement_balance — one
 * read-only accounting report from the business's ERP ledger (managers and owners). Report is one of vat,
 * bank_reconciliation, cash_flow, supplier_statement, customer_statement, receivables, trial_balance, profit_and_loss,
 * balance_sheet, general_ledger, the other original reports and the added ones (inventory_valuation, monthly_expenses, expenses, suppliers, ...: the
 * report enum of finance.erp_report governs; each added report takes its own filters, e.g. supplier_id, q, limit, status, months). Over finance.erp_report. Errors: 422 (reason erp_report_invalid), 404
 * (erp_report_not_found), 503 with Retry-After (erp_retryable). A business without an active ledger gets 200 with
 * available=false, reason erp_not_active.
 */
/** The added reports' filters from the query string. Whole-number filters arrive as digit strings and are sent as numbers (the ledger refuses a string); anything else non-numeric stays as sent and is refused by the strict schema. */
function filters(q: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of REPORT_FILTER_KEYS) {
    const v = q[k]
    if (typeof v !== "string" || !v) continue
    out[k] = REPORT_INTEGER_FILTERS.has(k) && /^\d{1,6}$/.test(v) ? Number(v) : v
  }
  return out
}

export const GET = appRoute({ limit: 30 }, async (req, _b, ctx, res) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  try {
    return await runCap(req, ctx, "finance.erp_report", {
      report: req.params.report, period: s(q.period), from: s(q.from), to: s(q.to), account: s(q.account), party_id: s(q.party_id), statement_balance: s(q.statement_balance),
      ...filters(q),
    })
  } catch (e) {
    if (e instanceof FouladError) {
      const d = e.details as any
      // A refused ledger request is 422 (the capability channel keeps invalid_input as 400); a busy ledger carries Retry-After.
      if (e.code === "invalid_input" && d?.reason === "erp_report_invalid") e.status = 422
      if (e.code === "unavailable" && d?.reason === "erp_retryable") res.setHeader("Retry-After", String(d.retry_after_seconds ?? 30))
    }
    throw e
  }
})
