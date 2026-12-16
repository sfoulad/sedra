import { z } from "zod"
import { appRoute } from "../../_route"
import { signInWithPhone } from "../../../../../lib/foulad/onboarding/phone"
import { clientIp } from "../../../../../lib/foulad/client-ip"
import { APP_CHECK_HEADER } from "../../../../../lib/foulad/shopper-phone/app-check"

/**
 * POST /sedra/app/auth/phone — merchant sign-in with a verified mobile number. Provider `sedra` (a code Core sent, the
 * same as POST /sedra/app/auth/phone/verify); `firebase` and `dev` are for fictional test numbers only (ADR 0018). The
 * account that owns this verified number signs in; otherwise a new account is created with the number already verified.
 */
export const POST = appRoute({ auth: false, limit: 10, body: z.object({
  provider: z.enum(["sedra", "firebase", "dev"]).optional().describe("sedra: Core-sent SMS (default when verification_id is given); firebase: test numbers only"),
  verification_id: z.string().min(8).max(64).optional().describe("sedra provider: from POST /sedra/app/auth/phone/start"),
  code: z.string().max(10).optional().describe("sedra provider: the 6-digit SMS code"),
  id_token: z.string().max(4096).optional().describe("firebase provider (fictional test numbers only): Firebase phone ID token"),
  secret: z.string().max(200).optional().describe("dev provider only (automated tests)"),
  phone: z.string().max(30).optional().describe("dev provider only: fictional test number +1 NXX 555-01XX"),
}).strict().extend({ device_name: z.string().max(80).optional() }) }, async (req, b) => {
  const { provider, device_name, ...rest } = b
  const p = provider ?? (rest.verification_id ? "sedra" : "firebase")
  const input = p === "sedra" ? { verification_id: rest.verification_id, code: rest.code, app_check: (req.headers[APP_CHECK_HEADER] as string) ?? null } : rest
  return signInWithPhone(req.scope, p, input, clientIp(req as any) || null, device_name)
})
