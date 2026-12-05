import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/** POST …/finance/quotations/{id}/lost { reason? } — marks a sent quotation lost in ERP. Over finance.quotations.lost. */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "quotation-lost")
  return runCap(req, ctx, "finance.quotations.lost", { id: req.params.id, ...(typeof input?.reason === "string" && input.reason ? { reason: input.reason } : {}) }, { write: true, ...(key ? { key } : {}) })
})
