import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"

/** GET …/finance/quotations/{id} — one quotation with ERP's current state and totals (managers and owners). Over finance.quotations.get. */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => runCap(req, ctx, "finance.quotations.get", { id: req.params.id }))

/**
 * PATCH …/finance/quotations/{id} { customer_id | customer_name, valid_until, date?, notes?, lines } — updates a DRAFT as its next
 * version (the whole quotation is sent, not a patch). 409 quotation_not_editable once sent. POST is accepted as an alias.
 * Over finance.quotations.save.
 */
export const PATCH = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "quotation-save")
  return runCap(req, ctx, "finance.quotations.save", { ...input, id: req.params.id }, { write: true, ...(key ? { key } : {}) })
})
export const POST = PATCH
