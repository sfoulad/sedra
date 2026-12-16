import { z } from "zod"
import { route } from "../../../_lib"
import * as A from "../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../lib/foulad/customer-auth"
import { assertCustomerEmailSignInOpen } from "../../../../../../lib/foulad/customer-auth-v2"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { attributableClientIp } from "../../../../../../lib/foulad/client-ip"
void z; void A; void Auth; void FouladError

/** POST /sedra/customer/auth/email/verify { email, code } — returns a customer token (creates the account on first sign-in). */
export const POST = route({ auth: false, limit: 20, body: z.object({ email: z.string().max(254), code: z.string().max(10) }).strict() }, async (req, b) => {
  assertCustomerEmailSignInOpen()
  return Auth.verifyEmailCode(req.scope, b.email, b.code, attributableClientIp(req as any))
})
