import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/bank-reconciliation/movements?limit&before — each money movement kept for bank
 *     reconciliation (reconciliation_required), newest first, with exact decimal amounts, direction, source id, status (en/ar)
 *     and totals per currency. Core's own records: no ledger call. Over finance.bank.reconciliation_movements. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.bank.reconciliation_movements", { limit: q.limit !== undefined ? Number(q.limit) : undefined, before: s(q.before) })
})
