import { z } from "zod"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { ErpStateError, suspendErpBusiness } from "../../../../../../../lib/foulad/erp/business"

/** POST /sedra/app/admin/accounting/:tenant/suspend { reason } (platform admins, audited). Suspend one business's accounting (merchant sees "suspended"). Nothing is deleted; no new ledger start for it. */
export const POST = appRoute({ superAdmin: true, body: z.object({ reason: z.string().min(3).max(500) }).strict() }, async (req, b, ctx) => {
  const t = (req.params as any).tenant
  try {
    const row = await suspendErpBusiness(req.scope, t, b.reason)
    await audit(req.scope, ctx!.actor, t, "admin.accounting.suspend", "sensitive", { reason: b.reason }, { state: row.state })
    return { tenant_id: t, state: row.state }
  } catch (e) {
    if (e instanceof ErpStateError) throw new FouladError("conflict", e.message, { reason: e.reason })
    throw e
  }
})
