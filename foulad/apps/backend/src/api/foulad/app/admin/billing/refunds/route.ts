import { appRoute } from "../../../_route"
import { limitOf } from "../../../../../../lib/foulad/paging"
import { listRefunds } from "../../../../../../lib/foulad/subscriptions/refunds"

/**
 * GET /sedra/app/admin/billing/refunds?status=pending|succeeded|failed&needs_review=true&tenant_id&invoice_id&limit — Sedra subscription
 * refunds of every business (platform admins). `needs_review=true` lists the refunds that are still pending with a failure_reason (for
 * example `possibly_already_refunded`: Tap said the charge was already refunded but we never saw the refund). Each row has `needs_review`.
 */
export const GET = appRoute({ superAdmin: true, limit: 60 }, async (req) => {
  const q: any = req.query
  return { refunds: await listRefunds(req.scope, { status: q.status ? String(q.status) : undefined, needs_review: q.needs_review === "true", tenant_id: q.tenant_id ? String(q.tenant_id) : undefined, invoice_id: q.invoice_id ? String(q.invoice_id) : undefined, limit: limitOf(q, 50) }) }
})
