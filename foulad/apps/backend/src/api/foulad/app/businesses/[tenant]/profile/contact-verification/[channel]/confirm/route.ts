import { z } from "zod"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { appRoute } from "../../../../../../_route"
import { confirmContactVerification } from "../../../../../../../../../lib/foulad/business-contact-otp"
import { APP_CHECK_HEADER } from "../../../../../../../../../lib/foulad/shopper-phone/app-check"

/**
 * POST /sedra/app/businesses/:tenant/profile/contact-verification/:channel/confirm { code, verification_id? } — checks
 * the 6-digit code (phone also needs the `verification_id` from start). Owners and managers; people only (no MCP tool).
 * 200 { channel, verified: true, verified_value, verified_at }. Errors (reason): code_invalid (attempts_remaining),
 * code_expired, too_many_attempts, contact_changed, phone_mismatch, invalid_code_format.
 */
export const POST = appRoute({ limit: 20, body: z.object({
  code: z.string().max(10),
  verification_id: z.string().min(8).max(64).optional(),
}).strict() }, async (req, b, ctx) => {
  // Central business guard first (membership and role); the library checks again.
  await tenantFor(req.scope, ctx!.actor, String(req.params.tenant), "manager")
  return confirmContactVerification(req.scope, ctx!.actor, String(req.params.tenant), String(req.params.channel), { code: b.code, verification_id: b.verification_id ?? null }, { appCheckHeader: req.headers[APP_CHECK_HEADER] })
})
