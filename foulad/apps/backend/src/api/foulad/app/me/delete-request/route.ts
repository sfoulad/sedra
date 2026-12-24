import { z } from "zod"
import { appRoute } from "../../_route"
import { deleteMyAccount, previewAccountDeletion } from "../../../../../lib/foulad/profile"

/**
 * POST /sedra/app/me/delete-request { confirm: "DELETE", reauth? } — delete the signed-in Sedra account now.
 * Needs recent authentication. Refused (409) for a business's only owner or a marketplace vendor's only owner
 * (reason=sole_owner, tenant_ids, vendor_ids) and for platform administrators. Removes memberships, sign-in methods,
 * sessions and personal data (docs/account-deletion.md); financial records and the audit log stay.
 * `delete_shopper_account: true` (optional, default false) also erases the linked shopper account; the response says
 * `shopper_account: "none" | "retained" | "deleted"`. GET previews the outcome and changes nothing.
 */
export const POST = appRoute({ limit: 20, allowDeleted: true, body: z.object({ confirm: z.string(), reauth: z.object({ provider: z.string() }).passthrough().optional(), delete_shopper_account: z.boolean().optional() }).strict() },
  async (req, b, ctx) => deleteMyAccount(req.scope, ctx!.actor, ctx!.sessionId, b.confirm, b.reauth as any, { deleteShopper: b.delete_shopper_account === true }))

export const GET = appRoute({}, async (req, _b, ctx) => previewAccountDeletion(req.scope, ctx!.actor))
