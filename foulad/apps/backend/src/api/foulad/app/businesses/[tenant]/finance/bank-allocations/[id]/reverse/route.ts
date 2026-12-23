import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"
import { FouladError } from "../../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/bank-allocations/{allocation_id}/reverse { reason, date?, version? } — undoes the allocation
 *      completely (history kept). Owner. Idempotency-Key required; 404 not_found; reversing twice is duplicate: true; AI proposes, a person
 *      approves. Over finance.bank.allocation.reverse. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "bank-allocation-reverse")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.bank.allocation.reverse", { ...input, allocation_id: req.params.id }, { write: true, key })
})
