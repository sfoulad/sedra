import { z } from "zod"
import { route } from "../../../_lib"
import { startLink } from "../../../../../../lib/foulad/customer-oauth"

/**
 * POST /sedra/customer/account/link/start { provider: apple|google, binding_hash } — web link mode, step 1: the
 * provider URL for adding Apple or Google to THIS account. Needs a sign-in within 10 minutes (403
 * recent_auth_required). `binding_hash` = SHA-256 hex of a secret the account page keeps in this browser.
 */
export const POST = route({ limit: 10, body: z.object({ provider: z.enum(["apple", "google"]), binding_hash: z.string().length(64) }).strict() }, async (req, b, id) =>
  startLink(req.scope, id!, req.headers.authorization, b.provider, b.binding_hash))
