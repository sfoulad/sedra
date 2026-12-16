import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET /sedra/customer/account/sign-in-methods; POST { provider, id_token, nonce? } links Apple, Google or a verified phone (Firebase token) to this account (apps)
 * (signed in within 10 minutes; 409 identity_in_use for another account's method; audited; never merges). */
export const GET = route({ stepUp: "history" }, async (req, _b, id) => ({ methods: await Auth.listSignInMethods(req.scope, id!) }))
export const POST = route({ limit: 10, body: z.object({ provider: z.enum(["apple", "google", "phone"]), id_token: z.string().min(20).max(5000), nonce: z.string().max(200).optional() }).strict() }, async (req, b, id) => {
  await Auth.linkCustomerSignInMethod(req.scope, id!, req.headers.authorization, b.provider, b.id_token, b.nonce)
  return { methods: await Auth.listSignInMethods(req.scope, id!) }
})
