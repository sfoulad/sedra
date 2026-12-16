import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { FouladError } from "../../../../../lib/foulad/errors"
import { sendError } from "../../../../../lib/foulad/http"
import { adminUpdatePhoneSms } from "../../../../../lib/foulad/shopper-phone/admin"
import { PhoneSmsSettingsSchema } from "../../../../../lib/foulad/shopper-phone/settings"
import { adminActor, requirePlatformAdmin } from "../../../foulad/_helpers"

const Body = z.object({ settings: PhoneSmsSettingsSchema.partial(), reason: z.string().min(3).max(300) }).strict()

/**
 * POST /admin/sedra/shopper-phone/settings { settings: { sms_enabled?, daily_limit?, monthly_limit?, ... }, reason }
 * — platform administrators only. Takes effect on the next send on every instance (read fresh before each send).
 * Real SMS still needs SEDRA_PHONE_PRODUCTION=1 and the server key. Revision and audit recorded.
 */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    requirePlatformAdmin(actor)
    const p = Body.safeParse(req.body ?? {})
    if (!p.success) throw new FouladError("invalid_input", "Invalid request", z.treeifyError(p.error))
    res.json(await adminUpdatePhoneSms(req.scope, actor.id, p.data.settings, p.data.reason))
  } catch (e) {
    sendError(res, e)
  }
}
