import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/assets { date, name, category, cost, salvage_value?, useful_life_months, paid_from?, cost_center? } records a fixed asset. Idempotency-Key required; 409 erp_not_active; 422 for input accounting would refuse;
 * AI proposes, a person approves. Over finance.assets.acquire. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "assets")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.assets.acquire", input, { write: true, ...(key ? { key } : {}) })
})
