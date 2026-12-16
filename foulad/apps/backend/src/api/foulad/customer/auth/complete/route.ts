import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** POST /sedra/customer/auth/complete { code } — exchanges the one-time code from an Apple/Google redirect for a token. */
export const POST = route({ auth: false, limit: 30, body: z.object({ code: z.string().min(10).max(100) }).strict() }, async (req, b) => {
  const v = await Auth.takeCompletionCode(req.scope, b.code)
  // Additive (owner 2026-12-04): true when this sign-in found an earlier account at the same email that it did not join; the page sends the person to the guarded claim.
  return { token: v.token, token_type: "Bearer", customer_id: v.customer_id, return_to: v.return_to, claim_available: v.claim_available === true }
})
