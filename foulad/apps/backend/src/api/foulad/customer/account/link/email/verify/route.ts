import { z } from "zod"
import { route } from "../../../../_lib"
import { linkCustomerEmail, listSignInMethods } from "../../../../../../../lib/foulad/customer-auth"

/**
 * POST /sedra/customer/account/link/email/verify { email, code } — adds the email address the code proves to THIS
 * account (sign-in within 10 minutes; 409 identity_in_use if it signs in to another account; audited).
 */
export const POST = route({ limit: 10, body: z.object({ email: z.string().min(3).max(254), code: z.string().regex(/^\d{6}$/) }).strict() }, async (req, b, id) => {
  await linkCustomerEmail(req.scope, id!, req.headers.authorization, b.email, b.code)
  return { linked: "email", methods: await listSignInMethods(req.scope, id!) }
})
