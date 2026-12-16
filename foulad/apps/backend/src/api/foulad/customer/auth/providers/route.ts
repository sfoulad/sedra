import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
import { refreshEmailBudget } from "../../../../../lib/foulad/email-budget"
import { refreshPhoneSmsSnapshot } from "../../../../../lib/foulad/shopper-phone/settings"
void z; void A; void Auth; void FouladError

/**
 * GET /sedra/customer/auth/providers — sign-in methods offered to shoppers. Reads the shared email sending counter
 * first, so a reached monthly cap reports email as off on every instance, and the platform admin's shopper SMS
 * activation (ADR 0018), so phone is never reported as production while real SMS is off.
 */
export const GET = route({ auth: false }, async (req) => {
  await refreshEmailBudget(req.scope).catch(() => undefined)
  await refreshPhoneSmsSnapshot(req.scope)
  return Auth.customerProviders()
})
