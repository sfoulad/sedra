import { appRoute } from "../../../../_route"
import { tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { reconcile } from "../../../../../../../lib/foulad/reconciliation"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { offsetFrom } from "../../../../../../../lib/foulad/paging"

/**
 * GET /sedra/app/businesses/:tenant/payments/reconciliation?from&to&limit&cursor — gateway payments vs the provider
 * (managers). Paged: `count` and `next_cursor` (pass it back as `cursor`; null on the last page).
 */
export const GET = appRoute({ limit: 20 }, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant, "manager")
  const q = req.query as any
  const to = q.to ? new Date(String(q.to)) : new Date()
  const from = q.from ? new Date(String(q.from)) : new Date(to.getTime() - 30 * 864e5)
  if (isNaN(+from) || isNaN(+to) || from >= to) throw new FouladError("invalid_input", "from/to must be ISO dates with from < to")
  return reconcile(req.scope, t.id, { from, to, limit: Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100), offset: offsetFrom(q) })
})
