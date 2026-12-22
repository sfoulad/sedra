import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/vat/payments { date, direction: pay | refund, amount, period_start, period_end, return_reference, paid_from?, reference? }
 * records a payment of a filed VAT return to the tax authority (or a refund received from it). Idempotency-Key required; 409 erp_not_active; 422 vat_period_not_filed
 * unless the return was filed with finance.vat.close_period; accounting holds it while the VAT registration for the period is unknown. AI proposes, a person approves.
 * Over finance.vat.record_payment. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "vat-payment")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.vat.record_payment", input, { write: true, ...(key ? { key } : {}) })
})
