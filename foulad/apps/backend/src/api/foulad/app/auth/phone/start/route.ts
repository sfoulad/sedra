import { z } from "zod"
import { appRoute } from "../../../_route"
import { APP_CHECK_HEADER } from "../../../../../../lib/foulad/shopper-phone/app-check"
import { phoneClientIp, startPhoneSignIn } from "../../../../../../lib/foulad/shopper-phone/flow"

/**
 * POST /sedra/app/auth/phone/start — sends a merchant verification code through Core (ADR 0018): the same flow,
 * limits and global SMS budget as shopper phone sign-in (country allowlist, App Check `X-Firebase-AppCheck`, Core's
 * reCAPTCHA Enterprise assessment, per-number and per-IP limits). Returns `verification_id`; then
 * POST /sedra/app/auth/phone/verify `{ verification_id, code }` (sign-in) or POST /sedra/app/me/phone
 * `{ provider: "sedra", verification_id, code }` (verify or change the number). Public (sign-in starts without a session).
 */
export const POST = appRoute({ auth: false, limit: 10, body: z.object({
  phone: z.string().min(4).max(32),
  country: z.string().regex(/^[A-Za-z]{2}$/).optional(),
  locale: z.string().max(35).optional(),
  recaptcha: z.object({
    token: z.string().min(20).max(4000).describe("reCAPTCHA Enterprise token, action sendVerificationCode (for Firebase)"),
    assessment_token: z.string().min(20).max(4000).optional().describe("second token, action sedra_phone_start (Core assesses it)"),
    version: z.enum(["enterprise", "v2"]).default("enterprise"),
    client: z.enum(["web", "ios", "android"]).default("web"),
  }).strict(),
}).strict() }, async (req, b) =>
  startPhoneSignIn(req.scope, {
    phone: b.phone, country: b.country ?? null, locale: b.locale ?? null, purpose: "merchant",
    recaptcha: b.recaptcha.version === "v2" ? { kind: "v2", token: b.recaptcha.token } : { kind: "enterprise", token: b.recaptcha.token, client: b.recaptcha.client, assessment_token: b.recaptcha.assessment_token ?? null },
  }, { ip: phoneClientIp(req as any), appCheckHeader: req.headers[APP_CHECK_HEADER] }))
