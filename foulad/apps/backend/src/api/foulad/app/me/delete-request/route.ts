import { z } from "zod"
import { appRoute } from "../../_route"
import { deleteMyAccount } from "../../../../../lib/foulad/profile"

/**
 * POST /sedra/app/me/delete-request { confirm: "DELETE", reauth? } — delete the signed-in Sedra account now.
 * Needs recent authentication. Refused (409) for a business's only owner or a marketplace vendor's only owner
 * (reason=sole_owner, tenant_ids, vendor_ids) and for platform administrators. Removes memberships, sign-in methods,
 * sessions and personal data (docs/account-deletion.md); financial records and the audit log stay.
 */
export const POST = appRoute({ limit: 20, allowDeleted: true, body: z.object({ confirm: z.string(), reauth: z.object({ provider: z.string() }).passthrough().optional() }).strict() },
  async (req, b, ctx) => deleteMyAccount(req.scope, ctx!.actor, ctx!.sessionId, b.confirm, b.reauth as any))
