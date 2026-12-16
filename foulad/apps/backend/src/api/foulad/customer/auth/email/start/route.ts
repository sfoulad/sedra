import { z } from "zod"
import { route } from "../../../_lib"
import * as A from "../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../lib/foulad/customer-auth"
import { assertCustomerEmailSignInOpen } from "../../../../../../lib/foulad/customer-auth-v2"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { attributableClientIp } from "../../../../../../lib/foulad/client-ip"
void z; void A; void Auth; void FouladError

/** POST /sedra/customer/auth/email/start { email, locale? } — sends a 6-digit sign-in code (10 minutes). Works for new and existing accounts. */
export const POST = route({ auth: false, limit: 10, body: z.object({ email: z.string().max(254), locale: z.enum(["en", "ar"]).optional() }).strict() }, async (req, b) => {
  assertCustomerEmailSignInOpen()
  return Auth.startEmailSignIn(req.scope, b.email, b.locale ?? "en", (req.headers["x-sedra-dev-secret"] as string) ?? null, "cust", attributableClientIp(req as any))
})
