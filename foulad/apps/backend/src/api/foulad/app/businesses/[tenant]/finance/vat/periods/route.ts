import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/vat/periods { period_start, period_end, return_reference } closes a filed VAT period. Idempotency-Key required; 409 erp_not_active; 422 for input accounting would refuse;
 * AI proposes, a person approves. Over finance.vat.close_period. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "vat-close")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.vat.close_period", input, { write: true, ...(key ? { key } : {}) })
})
