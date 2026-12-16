import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { sendError } from "../../../../../../lib/foulad/http"
import { adminResetBreaker } from "../../../../../../lib/foulad/shopper-phone/admin"
import { adminActor, requirePlatformAdmin } from "../../../../foulad/_helpers"

/** POST /admin/sedra/shopper-phone/breaker/reset { reason } — closes the SMS circuit breaker. Platform administrators only. */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    requirePlatformAdmin(actor)
    const p = z.object({ reason: z.string().min(3).max(300) }).strict().safeParse(req.body ?? {})
    if (!p.success) throw new FouladError("invalid_input", "Invalid request", z.treeifyError(p.error))
    await adminResetBreaker(req.scope, actor.id, p.data.reason)
    res.json({ circuit_breaker: { open: false } })
  } catch (e) {
    sendError(res, e)
  }
}
