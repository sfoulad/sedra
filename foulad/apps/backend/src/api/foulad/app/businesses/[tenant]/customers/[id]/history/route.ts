import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/customers/{id}/history?limit&before — what this business's team changed on the customer's
 * record (notes, consent withdrawals, blocks, classification, contact corrections), newest first, with the current block and
 * consent state. Managers and owners (capability customers.history). Field names and reason codes only, never note text.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  const s = (v: any) => (typeof v === "string" && v ? v : undefined)
  return runCap(req, ctx, "customers.history", { customer_id: String(req.params.id), limit: q.limit !== undefined ? Number(q.limit) : undefined, before: s(q.before) })
})
