import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/bank-clearances/clearable?cleared=true|false&from&to&limit&cursor — the business's bank items
 *     a statement can clear (payments, refunds, deposits, payouts, expenses, supplier payments), newest first, with cleared / clearable
 *     flags. 200 with { available: false, reason: "erp_not_active", items: [] } without an active ERP binding. Over finance.bank.clearable. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  const cleared = q.cleared === undefined ? undefined : q.cleared === "true" || q.cleared === "1" ? true : q.cleared === "false" || q.cleared === "0" ? false : (q.cleared as any)
  return runCap(req, ctx, "finance.bank.clearable", {
    cleared, from: s(q.from), to: s(q.to), limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: s(q.cursor),
  })
})
