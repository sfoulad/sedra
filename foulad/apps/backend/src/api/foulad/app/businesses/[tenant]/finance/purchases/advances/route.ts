import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/purchases/advances { date, supplier_id, supplier_name?, amount, paid_from?, reference? } — records money paid to a supplier on account (an unapplied supplier advance).
 *      Idempotency-Key required; 409 erp_not_active; 422 for input ERP would refuse; AI proposes, a person approves. Over finance.purchases.advance. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-advance")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchases.advance", input, { write: true, ...(key ? { key } : {}) })
})
