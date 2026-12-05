import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/**
 * POST …/finance/quotations/{id}/convert { order_id } — links a sent quotation to the order that fulfils it (create the order first).
 * ERP marks it converted; the order's own invoice stays the only invoice. Over finance.quotations.convert.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "quotation-convert")
  return runCap(req, ctx, "finance.quotations.convert", { id: req.params.id, order_id: input?.order_id }, { write: true, ...(key ? { key } : {}) })
})
