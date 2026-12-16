import { z } from "zod"
import { appRoute } from "../../../_route"
import { adminUpdatePhoneSms } from "../../../../../../lib/foulad/shopper-phone/admin"
import { PhoneSmsSettingsSchema } from "../../../../../../lib/foulad/shopper-phone/settings"
import { requireRecentAuth } from "../../../../../../lib/foulad/profile"

const Body = z.object({
  settings: PhoneSmsSettingsSchema.partial(),
  reason: z.string().min(3).max(300),
  reauth: z.object({ provider: z.string() }).passthrough().optional(),
}).strict()

/**
 * POST /sedra/app/admin/shopper-phone/settings { settings, reason, reauth? } — platform administrators signed in to
 * the Sedra app. Exactly the same change as POST /admin/sedra/shopper-phone/settings (same validation, preconditions,
 * revision and audit, under the administrator's own user id). A recent sign-in is required: a session started in the
 * last few minutes, or `reauth` with a fresh token from one of the account's own sign-in methods (403
 * recent_auth_required otherwise). Real SMS still needs SEDRA_PHONE_PRODUCTION=1 and the server key.
 */
export const POST = appRoute({ superAdmin: true, limit: 10, body: Body }, async (req, b, ctx) => {
  await requireRecentAuth(req.scope, ctx!.actor, ctx!.sessionId, b.reauth as any)
  return adminUpdatePhoneSms(req.scope, ctx!.actor.id, b.settings, b.reason)
})
