import { appRoute } from "../../../../../_route"
import { appWriteKey, runCap } from "../../../../../_cap"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST|PATCH /sedra/app/businesses/{tenant}/finance/purchase-orders/{po_id} { date?, required_by?, supplier_id?, supplier_name?, lines? } — changes a draft order.
 *      Idempotency-Key required; 409 erp_not_active; 422 for input ERP would refuse; AI proposes, a person approves. Over finance.purchase_orders.update. Beta, held until ERP confirms procurement.
 */
export const POST = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-order-update")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchase_orders.update", { ...input, po_id: req.params.id }, { write: true, ...(key ? { key } : {}) })
})

export const PATCH = appRoute({ limit: 30 }, async (req, b: any, ctx) => {
  const { key, input } = appWriteKey(req, b, "purchase-order-update")
  if (!key) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (or idempotency_key) and reuse it when retrying")
  return runCap(req, ctx, "finance.purchase_orders.update", { ...input, po_id: req.params.id }, { write: true, ...(key ? { key } : {}) })
})
