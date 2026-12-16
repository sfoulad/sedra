import { z } from "zod"
import { appRoute } from "../../../_route"
import { recoverCustomerEmail } from "../../../../../../lib/foulad/account-recovery"

/**
 * POST /sedra/app/admin/customers/email-recovery { proof_code, reason, confirm? } — step 2 of support-led email
 * recovery (ADR 0017). Without `confirm`: a preview (method kinds, what would change; no personal data; the code stays
 * valid). With `confirm: true`: the recovery (audit row first; the code works once). Platform administrators in a
 * signed-in app session only: never API credentials or MCP (this is not a capability). 409 holder_verified when the
 * other account has a verified Google, Apple or phone method.
 */
export const POST = appRoute({ superAdmin: true, limit: 10, body: z.object({ proof_code: z.string().min(20).max(200), reason: z.string().trim().min(10).max(500), confirm: z.boolean().optional() }).strict() }, async (req, b, ctx) =>
  recoverCustomerEmail(req.scope, ctx!.actor, b.proof_code, b.reason, b.confirm === true))
