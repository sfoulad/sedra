import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"

/**
 * POST …/finance/quotations/{id}/send — sends the latest version: ERP submits it (number and totals final, no more edits) and its
 * PDF becomes available. A release to a customer, so an AI assistant only creates an approval request (status pending_approval);
 * a person decides it in the Sedra app. Over finance.quotations.send.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key } = appWriteKey(req, b, "quotation-send")
  return runCap(req, ctx, "finance.quotations.send", { id: req.params.id }, { write: true, ...(key ? { key } : {}) })
})
