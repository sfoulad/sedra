import { z } from "zod"
import { appRoute } from "../../../_route"
import { signInWithPhone } from "../../../../../../lib/foulad/onboarding/phone"
import { clientIp } from "../../../../../../lib/foulad/client-ip"
import { APP_CHECK_HEADER } from "../../../../../../lib/foulad/shopper-phone/app-check"

/**
 * POST /sedra/app/auth/phone/verify — merchant sign-in with the code Core sent (POST /sedra/app/auth/phone/start).
 * The same as POST /sedra/app/auth/phone with `provider: "sedra"`: 5 attempts per code, the verification must have been
 * started for the merchant purpose, App Check `X-Firebase-AppCheck` as at start. The account that owns this verified
 * number signs in; otherwise a new account is created with the number already verified. To verify or change the
 * number of a signed-in account, send the same body to POST /sedra/app/me/phone with `provider: "sedra"`.
 */
export const POST = appRoute({ auth: false, limit: 20, body: z.object({
  verification_id: z.string().min(8).max(64),
  code: z.string().min(4).max(10),
  device_name: z.string().max(80).optional(),
}).strict() }, async (req, b) =>
  signInWithPhone(req.scope, "sedra", { verification_id: b.verification_id, code: b.code, app_check: (req.headers[APP_CHECK_HEADER] as string) ?? null }, clientIp(req as any) || null, b.device_name))
