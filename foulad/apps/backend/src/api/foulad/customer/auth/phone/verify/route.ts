import { z } from "zod"
import { route } from "../../../_lib"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { APP_CHECK_HEADER } from "../../../../../../lib/foulad/shopper-phone/app-check"
import { verifyPhoneSignIn } from "../../../../../../lib/foulad/shopper-phone/flow"

const Body = z.object({
  verification_id: z.string().min(8).max(64),
  code: z.string().max(10).optional(),
  choice: z.enum(["new_account"]).optional(),
  link: z.boolean().optional(),
}).strict().refine((b) => !!b.code || !!b.choice, { path: ["code"], message: "code (or choice after phone_reassignment_check) is required" })

/**
 * POST /sedra/customer/auth/phone/verify — checks the code (5 attempts per code, a daily cap of wrong codes per
 * number) and signs in. `link: true` adds the number to the signed-in account instead: a link, so it needs the shared
 * step-up gate (lib/foulad/step-up.ts, "strong": a sign-in in the last 10 minutes with a proven non-phone method; a
 * phone session gets 403 step_up_required). After `phone_reassignment_check` or `phone_step_up_required` the client
 * may resend the same verification_id with `choice: "new_account"` (no new SMS). Returns a customer token. ADR 0018.
 */
export const POST = route({ auth: false, limit: 20, body: Body, stepUp: (b) => (b.link ? "strong" : null) }, async (req, b, customerId) => {
  let linkTo: string | null = null
  if (b.link) {
    if (!customerId) throw new FouladError("unauthenticated", "Sign in to your Sedra account")
    linkTo = customerId
  }
  return verifyPhoneSignIn(req.scope, { verification_id: b.verification_id, code: b.code ?? null, choice: b.choice ?? null }, { linkTo, appCheckHeader: req.headers[APP_CHECK_HEADER] })
})
