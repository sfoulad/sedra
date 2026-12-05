import { z } from "zod"
import { appRoute } from "../../_route"
import { activePhone, attachVerifiedPhone, phoneHistory, phoneProviderStatus, phoneView, verifyProof } from "../../../../../lib/foulad/onboarding/phone"
import { getPolicy, phoneRequiredForMerchantAccess, phoneRequiredToCreate } from "../../../../../lib/foulad/onboarding/policy"
import { clientIp } from "../../../../../lib/foulad/client-ip"
import { APP_CHECK_HEADER } from "../../../../../lib/foulad/shopper-phone/app-check"
import { clientSupportsPhoneOtp } from "../../../../../lib/foulad/app-client"

/**
 * GET /sedra/app/me/phone — my verified mobile number (masked), its verification history and what requires it.
 * `providers` is empty for a client that cannot verify a number itself (no `X-Sedra-Client`, or iOS before Build 18,
 * app-client.ts): Sedra iOS Builds 15 to 17 enable a Send Code button that cannot work whenever it is non-empty.
 */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const policy = await getPolicy(req.scope)
  return {
    phone: phoneView(await activePhone(req.scope, ctx!.actor.id)), history: await phoneHistory(req.scope, ctx!.actor.id),
    required: { create_business: phoneRequiredToCreate(policy), merchant_access: phoneRequiredForMerchantAccess(policy) },
    providers: clientSupportsPhoneOtp(req.headers as any) ? phoneProviderStatus().providers : [], test_numbers_only: phoneProviderStatus().test_only,
  }
})

/**
 * POST /sedra/app/me/phone — verify a mobile number for the signed-in account, or change it (verifying the NEW
 * number only). Changing signs out the account's other sessions and sends a security notification.
 * Errors (reason): provider_not_configured, invalid_token, verification_too_old, token_reused, too_many_attempts,
 * phone_in_use, too_many_changes, test_numbers_only.
 */
export const POST = appRoute({ limit: 10, body: z.object({
  provider: z.enum(["sedra", "firebase", "dev"]).optional().describe("sedra: Core-sent SMS (default when verification_id is given); firebase: test numbers only"),
  verification_id: z.string().min(8).max(64).optional().describe("sedra provider: from POST /sedra/app/auth/phone/start"),
  code: z.string().max(10).optional().describe("sedra provider: the 6-digit SMS code"),
  id_token: z.string().max(4096).optional().describe("firebase provider (fictional test numbers only): Firebase phone ID token"),
  secret: z.string().max(200).optional().describe("dev provider only (automated tests)"),
  phone: z.string().max(30).optional().describe("dev provider only: fictional test number +1 NXX 555-01XX"),
}).strict() }, async (req, b, ctx) => {
  const { provider, ...rest } = b
  const p = provider ?? (rest.verification_id ? "sedra" : "firebase")
  const input = p === "sedra" ? { verification_id: rest.verification_id, code: rest.code, app_check: (req.headers[APP_CHECK_HEADER] as string) ?? null } : rest
  const proof = await verifyProof(req.scope, p, input, { userId: ctx!.actor.id, ip: clientIp(req as any) || null })
  return attachVerifiedPhone(req.scope, ctx!.actor.id, proof, ctx!.sessionId)
})
