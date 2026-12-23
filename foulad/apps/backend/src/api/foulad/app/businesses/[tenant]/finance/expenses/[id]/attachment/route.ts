import { assertDownloadAllowed } from "../../../../../../../../../lib/foulad/act-as-downloads"
import { appRoute } from "../../../../../../_route"
import { hasRole, vendorScopeIn } from "../../../../../../../../../lib/foulad/authz"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { expenseAttachment } from "../../../../../../../../../lib/foulad/expenses"
import { FouladError } from "../../../../../../../../../lib/foulad/errors"

/**
 * GET …/finance/expenses/{id}/attachment — the receipt of an expense (managers and owners; vendor seats their own).
 * Private, never cached. Same session, rate limit and staff-phone rules as every app route (appRoute, tenantFor).
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx, res) => {
  const actor = ctx!.actor
  const t = await tenantFor(req.scope, actor, req.params.tenant)
  if (!hasRole(actor, t.id, "manager")) throw new FouladError("tenant_forbidden", "Not authorized for this business")
  await assertDownloadAllowed(req.scope, actor, t, "expense_receipt", req.params.id)
  const a = await expenseAttachment({ container: req.scope, tenantId: t.id, vendorId: vendorScopeIn(actor, t.id) }, req.params.id)
  res.setHeader("Cache-Control", "private, no-store")
  res.setHeader("Content-Type", a.content_type)
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Content-Disposition", `attachment; filename="${(a.filename ?? `receipt-${req.params.id}`).replace(/[^\w.\- ]/g, "_")}"`)
  res.status(200).send(a.body)
})
