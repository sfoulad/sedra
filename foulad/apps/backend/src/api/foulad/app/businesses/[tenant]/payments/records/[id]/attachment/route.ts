import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { appActor } from "../../../../../../../../../lib/foulad/app-auth"
import { withRequestContext } from "../../../../../../../../../lib/foulad/authz"
import { applyActAs } from "../../../../../../../../../lib/foulad/act-as"
import { resolveTenant } from "../../../../../../../../../lib/foulad/pipeline"
import { hasPermission } from "../../../../../../../../../lib/foulad/permissions"
import { attachmentOf } from "../../../../../../../../../lib/foulad/offline-payments"
import { FouladError } from "../../../../../../../../../lib/foulad/errors"
import { sendError } from "../../../../../../../../../lib/foulad/http"

/** GET …/payments/records/{id}/attachment — the receipt of a recorded payment (people who may record or confirm payments). Private, never cached. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await applyActAs(req.scope, withRequestContext((await appActor(req.scope, req.headers.authorization)).actor, req.headers as any, req.query as any), req.headers as any)
    const t = await resolveTenant(req.scope, req.params.tenant)
    if (!t || !(hasPermission(actor, t, "payments.record") || hasPermission(actor, t, "payments.confirm"))) throw new FouladError("tenant_forbidden", "Not authorized for this business")
    const a = await attachmentOf(req.scope, t.id, req.params.id)
    res.setHeader("Cache-Control", "private, no-store")
    res.setHeader("Content-Type", a.content_type)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Content-Disposition", `attachment; filename="${(a.filename ?? `receipt-${req.params.id}`).replace(/[^\w.\- ]/g, "_")}"`)
    res.status(200).send(a.body)
  } catch (e) {
    sendError(res, e)
  }
}
