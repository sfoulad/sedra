import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * GET /sedra/app/businesses/{tenant}/finance/reports/{report}?period|from&to&account&party_id&statement_balance — one
 * read-only accounting report from the business's ERP ledger (managers and owners). Report is one of vat,
 * bank_reconciliation, cash_flow, supplier_statement, customer_statement, receivables, trial_balance, profit_and_loss,
 * balance_sheet, general_ledger. Over finance.erp_report. Errors: 422 (reason erp_report_invalid), 404
 * (erp_report_not_found), 503 with Retry-After (erp_retryable). A business without an active ledger gets 200 with
 * available=false, reason erp_not_active.
 */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx, res) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  try {
    return await runCap(req, ctx, "finance.erp_report", {
      report: req.params.report, period: s(q.period), from: s(q.from), to: s(q.to), account: s(q.account), party_id: s(q.party_id), statement_balance: s(q.statement_balance),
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
