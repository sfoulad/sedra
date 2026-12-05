import { appRoute } from "../../../../_route"
import { appWriteKey, runCap } from "../../../../_cap"
import { FouladError } from "../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/businesses/{tenant}/finance/purchases { date, supplier_id, supplier_name?, bill_no, vat?, lines: [{ sku, qty, price }] }
 *      — records a supplier bill in accounting (ERP) through the outbox. Needs an Idempotency-Key header (or body
 *      idempotency_key). 409 erp_not_active without an active ERP binding; 422 for input ERP would refuse; AI proposes, a person
 *      approves (202 pending_approval). Over finance.purchases.invoice. Beta.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-invoice")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchases.invoice", input, { write: true, ...(key ? { key } : {}) })
})
