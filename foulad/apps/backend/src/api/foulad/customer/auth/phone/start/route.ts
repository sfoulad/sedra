import { z } from "zod"
import { route } from "../../../_lib"
import { APP_CHECK_HEADER } from "../../../../../../lib/foulad/shopper-phone/app-check"
import { phoneClientIp, startPhoneSignIn } from "../../../../../../lib/foulad/shopper-phone/flow"

const Body = z.object({
  phone: z.string().min(4).max(32),
  country: z.string().regex(/^[A-Za-z]{2}$/).optional(),
  locale: z.string().max(35).optional(),
  recaptcha: z.object({
    /** For Firebase: reCAPTCHA Enterprise token with action sendVerificationCode. */
    token: z.string().min(20).max(4000),
    /** For Core's own assessment: a second token from the same site key, action sedra_phone_start (single use). */
    assessment_token: z.string().min(20).max(4000).optional(),
    version: z.enum(["enterprise", "v2"]).default("enterprise"),
    client: z.enum(["web", "ios", "android"]).default("web"),
  }).strict(),
}).strict()

/**
 * POST /sedra/customer/auth/phone/start — Core checks availability, the country allowlist, App Check
 * (X-Firebase-AppCheck), the abuse limits, its own reCAPTCHA Enterprise assessment and the SMS budget, then asks
 * Firebase to send a 6-digit code in Arabic or English.
 * Returns an opaque `verification_id` (10 minutes). ADR 0018.
 */
export const POST = route({ auth: false, limit: 10, body: Body }, async (req, b) =>
  startPhoneSignIn(req.scope, {
    phone: b.phone, country: b.country ?? null, locale: b.locale ?? null,
    recaptcha: b.recaptcha.version === "v2" ? { kind: "v2", token: b.recaptcha.token } : { kind: "enterprise", token: b.recaptcha.token, client: b.recaptcha.client, assessment_token: b.recaptcha.assessment_token ?? null },
  }, { ip: phoneClientIp(req as any), appCheckHeader: req.headers[APP_CHECK_HEADER] }))
