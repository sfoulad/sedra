import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/purchases/returns { date, purchase_event_id, lines: [{ sku, qty }], reason? } — records goods returned to a supplier against a bill (a supplier credit note).
 *      Idempotency-Key required; 409 erp_not_active; 422 for input ERP would refuse; AI proposes, a person approves. Over finance.purchases.return. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-return")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchases.return", input, { write: true, ...(key ? { key } : {}) })
})
