import { z } from "zod"
import { appRoute } from "../../_route"
import { deleteMyAccount } from "../../../../../lib/foulad/profile"

/**
 * POST /sedra/app/me/delete-request { confirm: "DELETE", delete_shopper_account?: boolean, reauth? } — delete the signed-in Sedra account now.
 * Needs recent authentication. Refused (409) for a business's only owner or a marketplace vendor's only owner
 * (reason=sole_owner, tenant_ids, vendor_ids) and for platform administrators. Removes memberships, sign-in methods,
 * `delete_shopper_account: true` also erases the linked shopper account (absent or false: it is unlinked and kept); the response says
 * `shopper_account: unlinked_kept | deleted | none`. Removes memberships, sign-in methods,
 * sessions and personal data (docs/account-deletion.md); financial records and the audit log stay.
 */
export const POST = appRoute({ limit: 20, allowDeleted: true, body: z.object({ confirm: z.string(), delete_shopper_account: z.boolean().optional(), reauth: z.object({ provider: z.string() }).passthrough().optional() }).strict() },
  async (req, b, ctx) => deleteMyAccount(req.scope, ctx!.actor, ctx!.sessionId, b.confirm, b.reauth as any, { deleteShopperAccount: b.delete_shopper_account === true }))
