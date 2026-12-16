import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/expenses/summary?period|from&to&interval&timezone&category — expenses per
 * currency, by category, by payment method and as a series (managers and owners). Over finance.expenses.summary.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.expenses.summary", { period: s(q.period), from: s(q.from), to: s(q.to), interval: s(q.interval), timezone: s(q.timezone), category: s(q.category) })
})
