import { z } from "zod"
import { tenantFor } from "../../../../../../../../../lib/foulad/tenant-access"
import { appRoute } from "../../../../../../_route"
import { startContactVerification } from "../../../../../../../../../lib/foulad/business-contact-otp"
import { APP_CHECK_HEADER } from "../../../../../../../../../lib/foulad/shopper-phone/app-check"
import { phoneClientIp } from "../../../../../../../../../lib/foulad/shopper-phone/flow"
import { clientIp } from "../../../../../../../../../lib/foulad/client-ip"

/**
 * POST /sedra/app/businesses/:tenant/profile/contact-verification/:channel/start (channel: phone | email) — sends a
 * code to the business's own profile phone or email (the target is never taken from the client). Owners and managers;
 * people only (no MCP tool). Phone body needs `recaptcha` like POST /sedra/app/auth/phone/start and returns
 * `verification_id`; email needs no body. Errors (reason): contact_otp_disabled, contact_value_missing, already_verified,
 * resend_cooldown, too_many_codes, invalid_phone, not_a_mobile_number, phone_test_only, act_as_not_allowed.
 */
export const POST = appRoute({ limit: 10, body: z.object({
  locale: z.string().max(35).optional(),
  recaptcha: z.object({
    token: z.string().min(20).max(4000),
    assessment_token: z.string().min(20).max(4000).optional(),
    version: z.enum(["enterprise", "v2"]).default("enterprise"),
    client: z.enum(["web", "ios", "android"]).default("web"),
  }).strict().optional(),
}).strict() }, async (req, b, ctx) => {
  // Central business guard first (membership and role); the library checks again.
  await tenantFor(req.scope, ctx!.actor, String(req.params.tenant), "manager")
  return startContactVerification(req.scope, ctx!.actor, String(req.params.tenant), String(req.params.channel), {
    locale: b.locale ?? null,
    recaptcha: b.recaptcha ? (b.recaptcha.version === "v2" ? { kind: "v2", token: b.recaptcha.token } : { kind: "enterprise", token: b.recaptcha.token, client: b.recaptcha.client, assessment_token: b.recaptcha.assessment_token ?? null }) : null,
  }, { ip: String(req.params.channel) === "phone" ? phoneClientIp(req as any) : clientIp(req as any) || null, appCheckHeader: req.headers[APP_CHECK_HEADER] })
})
