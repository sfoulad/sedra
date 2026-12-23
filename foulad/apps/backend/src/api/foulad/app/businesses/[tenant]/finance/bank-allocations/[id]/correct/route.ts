import { appRoute } from "../../../../../../_route"
import { appWriteKey, runCap } from "../../../../../../_cap"
import { FouladError } from "../../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/bank-allocations/{allocation_id}/correct { items, reason, date?, note?, version? } — replaces the
 *      allocation in one step (a new version). Idempotency-Key required; 404 not_found; 422 allocation_not_latest, allocation_reversed and the
 *      allocation limits; AI proposes, a person approves. Over finance.bank.allocation.correct. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "bank-allocation-correct")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.bank.allocation.correct", { ...input, allocation_id: req.params.id }, { write: true, key })
})
