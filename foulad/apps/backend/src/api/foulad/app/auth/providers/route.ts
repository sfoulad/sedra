import { appRoute } from "../../_route"
import "../../../../../lib/foulad/app-auth"
import { listIdentityProviders } from "../../../../../lib/foulad/identity"
import { offeredSignInMethods } from "../../../../../lib/foulad/customer-auth-status"
import { refreshEmailBudget } from "../../../../../lib/foulad/email-budget"
import { phoneProviderStatus } from "../../../../../lib/foulad/onboarding/phone"

/**
 * GET /sedra/app/auth/providers — sign-in methods enabled in this deployment (render buttons from this).
 * Additive: `email` (6-digit email codes) and `phone` (merchant phone sign-in through Core-sent SMS: `config`, `start` and
 * `verify` are the endpoints). No Firebase web configuration is returned (ADR 0018: clients never send SMS themselves).
 */
export const GET = appRoute({ auth: false, limit: 60 }, async (req: any) => {
  // Email codes are off once the monthly sending cap is reached (email-budget.ts), for merchants as for shoppers.
  await refreshEmailBudget(req.scope).catch(() => undefined)
  const ph = phoneProviderStatus()
  const sedra = ph.providers.includes("sedra")
  return {
    providers: listIdentityProviders(),
    email: { available: offeredSignInMethods().email },
    // ADR 0018: Core sends the SMS. Clients do not use Firebase Auth, so no Firebase web configuration is returned here;
    // the public reCAPTCHA and App Check values are at the `config` endpoint.
    phone: {
      available: sedra, production: ph.production,
      config: sedra ? "/sedra/app/auth/phone/config" : null,
      start: sedra ? "/sedra/app/auth/phone/start" : null,
      verify: sedra ? "/sedra/app/auth/phone/verify" : null,
    },
  }
})
