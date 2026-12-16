import { z } from "zod"
import { route } from "../../../_lib"
import { completeLink } from "../../../../../../lib/foulad/customer-oauth"
import { listSignInMethods } from "../../../../../../lib/foulad/customer-auth"

/**
 * POST /sedra/customer/account/link/complete { code, binding } — web link mode, step 3: attaches the method the
 * provider just verified, only for the same signed-in shopper and browser. 403 link_not_bound / link_expired /
 * recent_auth_required; 409 identity_in_use (never merged). Audited.
 */
export const POST = route({ limit: 10, body: z.object({ code: z.string().min(20).max(200), binding: z.string().min(20).max(200) }).strict() }, async (req, b, id) => {
  const r = await completeLink(req.scope, id!, req.headers.authorization, b.code, b.binding)
  return { ...r, methods: await listSignInMethods(req.scope, id!) }
})
