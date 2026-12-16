import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"

/** GET …/finance/expenses/{id} — the expense with its history (managers and owners). Over finance.expenses.get. */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "finance.expenses.get", { id: req.params.id }))

/**
 * PATCH …/finance/expenses/{id} { if_revision?, date?, amount?, category?, payment_method?, supplier?, description?,
 * attachment?, reason? } — corrects an expense; the change is kept in its history. 409 revision_conflict when
 * if_revision is stale. POST is accepted as an alias. Over finance.expenses.update.
 */
export const PATCH = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "expense-update")
  return runCap(req, ctx, "finance.expenses.update", { ...input, id: req.params.id }, { write: true, ...(key ? { key } : {}) })
})
export const POST = PATCH

/** DELETE …/finance/expenses/{id}?reason= — soft delete (kept with its history). Over finance.expenses.delete. */
export const DELETE = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const q = req.query as any
  const { key } = appWriteKey(req, b, "expense-delete")
  const reason = typeof b?.reason === "string" ? b.reason : typeof q.reason === "string" ? q.reason : undefined
  return runCap(req, ctx, "finance.expenses.delete", { id: req.params.id, ...(reason ? { reason } : {}) }, { write: true, ...(key ? { key } : {}) })
})
