import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/purchases/advance-allocations { date, advance_event_id, purchase_event_id, amount } — applies a supplier advance to a bill of the same supplier.
 *      Idempotency-Key required; 409 erp_not_active; 422 for input ERP would refuse; AI proposes, a person approves. Over finance.purchases.advance_allocate. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-advance-allocation")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchases.advance_allocate", input, { write: true, ...(key ? { key } : {}) })
})
