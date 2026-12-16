import { appRoute } from "../../../../../_route"
import { runCap } from "../../../../../_cap"

/**
 * GET /sedra/app/businesses/{tenant}/finance/purchasing/suppliers?q&limit — this business's suppliers (supplier_id = the
 *     party_id of the supplier statement), from its recorded supplier bills. Over finance.purchases.suppliers. Beta.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const q = req.query as any
  return runCap(req, ctx, "finance.purchases.suppliers", {
    q: typeof q.q === "string" && q.q ? q.q : undefined,
    limit: q.limit !== undefined ? Number(q.limit) : undefined,
  })
})
