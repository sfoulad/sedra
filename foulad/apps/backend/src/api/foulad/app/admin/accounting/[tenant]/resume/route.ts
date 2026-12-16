import { z } from "zod"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { ErpStateError, resumeErpBusiness } from "../../../../../../../lib/foulad/erp/business"

/** POST /sedra/app/admin/accounting/:tenant/resume { reason } (platform admins, audited). Resume a suspended business: a ledger that exists at ERP returns to ready, one that never started returns to the queue. */
export const POST = appRoute({ superAdmin: true, body: z.object({ reason: z.string().min(3).max(500) }).strict() }, async (req, b, ctx) => {
  const t = (req.params as any).tenant
  try {
    const row = await resumeErpBusiness(req.scope, t)
    await audit(req.scope, ctx!.actor, t, "admin.accounting.resume", "sensitive", { reason: b.reason }, { state: row.state })
    return { tenant_id: t, state: row.state }
  } catch (e) {
    if (e instanceof ErpStateError) throw new FouladError("conflict", e.message, { reason: e.reason })
    throw e
  }
})
