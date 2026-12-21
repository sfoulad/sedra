import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * GET /sedra/app/businesses/{tenant}/finance/bank-allocations?line_id&state=active|reversed|all&limit&cursor — allocations with their
 *     version history. Over finance.bank.allocations. Beta.
 * POST /sedra/app/businesses/{tenant}/finance/bank-allocations { line_id, items: [{ event_id, amount }], date?, note? } — allocates a statement
 *      line. Idempotency-Key required; 409 erp_not_active; 422 details.reason unknown_line, unknown_item, line_over_allocated,
 *      item_over_allocated, direction_mismatch, duplicate_allocation; AI proposes, a person approves. Over finance.bank.allocate. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "finance.bank.allocations", { line_id: s(q.line_id), state: s(q.state), limit: q.limit !== undefined ? Number(q.limit) : undefined, cursor: s(q.cursor) })
})

export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "bank-allocate")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.bank.allocate", input, { write: true, key })
})
