import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"

/**
 * GET  /sedra/app/businesses/{tenant}/finance/expenses?from_date&to_date&category&payment_method&limit&cursor — expenses
 *      with totals per currency (managers and owners). Thin wrapper over finance.expenses.list.
 * POST /sedra/app/businesses/{tenant}/finance/expenses { date, amount, category, payment_method, supplier?, description?,
 *      currency_code?, attachment?: { data_base64, filename? } } — records an expense (permission expenses.record). Send an
 *      Idempotency-Key header (or body idempotency_key) and reuse it on retry. Over finance.expenses.create.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.expenses.list", {
    from_date: s(q.from_date), to_date: s(q.to_date), category: s(q.category), payment_method: s(q.payment_method),
    limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: s(q.cursor), erp_corrections_cursor: s(q.erp_corrections_cursor),
  })
})

export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "expense-create")
  return runCap(req, ctx, "finance.expenses.create", input, { write: true, ...(key ? { key } : {}) })
})
