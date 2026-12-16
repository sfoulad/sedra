import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/purchases/payments { date, purchase_event_id, amount, paid_from? } — records a
 *      supplier payment against a bill's event id. Idempotency-Key required; 409 erp_not_active; 404 bill_not_found; 422 for
 *      input ERP would refuse; AI proposes, a person approves. Over finance.purchases.pay. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-pay")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchases.pay", input, { write: true, ...(key ? { key } : {}) })
})
