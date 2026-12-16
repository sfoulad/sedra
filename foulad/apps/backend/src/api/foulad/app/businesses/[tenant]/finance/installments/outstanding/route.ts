import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/installments/outstanding?to=YYYY-MM-DD&status=overdue|upcoming|partial — the
 * instalments still owed, from the ledger's instalment schedules (managers and owners). Over finance.installments.outstanding.
 */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.installments.outstanding", { to: s(q.to), status: s(q.status) })
})
