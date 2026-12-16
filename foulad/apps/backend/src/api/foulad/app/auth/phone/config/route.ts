import { appRoute } from "../../../_route"
import { defaultPhoneCountry } from "../../../../../../lib/foulad/shopper-phone/countries"
import { phoneConfig } from "../../../../../../lib/foulad/shopper-phone/flow"
import { refreshPhoneSmsSnapshot } from "../../../../../../lib/foulad/shopper-phone/settings"

const q = (req: any, k: string) => { const v = req.query?.[k]; return typeof v === "string" ? v.slice(0, 40) : null }

/**
 * GET /sedra/app/auth/phone/config?country=&locale= — what a merchant client needs to show the phone field (ADR 0018):
 * `status` for merchant sending (off | test_only | production), countries, the preselected country, the reCAPTCHA
 * Enterprise site key, and App Check (`app_check.web` carries the public Firebase web app values a web page needs to
 * activate App Check). No Firebase Auth configuration: Core sends every SMS. Public.
 */
export const GET = appRoute({ auth: false, limit: 60 }, async (req: any) => {
  await refreshPhoneSmsSnapshot(req.scope)
  const country = defaultPhoneCountry({ country: q(req, "country"), region: null, locale: q(req, "locale"), acceptLanguage: String(req.headers["accept-language"] ?? "").slice(0, 200) })
  return phoneConfig(req.scope, { country }, process.env, "merchant")
})
