import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/bank-clearances { date, items: [event ids] } — marks recorded payments cleared by
 *      the bank on a date. Idempotency-Key required; 409 erp_not_active; 422 unknown_items or input ERP would refuse; AI proposes,
 *      a person approves. Over finance.bank.clear. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "bank-clear")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.bank.clear", input, { write: true, ...(key ? { key } : {}) })
})
