import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { listBusinessInvoices } from "../../../../../../../lib/foulad/billing"

/**
 * GET …/billing/invoices?limit=&cursor=&status= — this business's Sedra subscription invoice history, newest first (managers).
 * Read only; same fields as the overview's `invoices`; drafts are never listed. Returns invoices, count, limit, next_cursor.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  return listBusinessInvoices(req.scope, t.id, req.query as Record<string, unknown>)
})
