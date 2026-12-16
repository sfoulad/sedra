import { appRoute } from "../../../../../_route"
import { ONBOARDING_MODULE } from "../../../../../../../../modules/onboarding"
import { FouladError } from "../../../../../../../../lib/foulad/errors"
import { revokeInvitations } from "../../../../../../../../lib/foulad/onboarding/invitations"

/** POST /sedra/app/admin/onboarding/invitations/:id/revoke — cancel an unused registration invitation (audited). */
export const POST = appRoute({ superAdmin: true }, async (req, _b, ctx) => {
  const s = (req.scope as any).resolve(ONBOARDING_MODULE)
  const [inv] = await s.listRegistrationInvitations({ id: req.params.id }, { take: 1 })
  if (!inv) throw new FouladError("not_found", "Invitation not found")
  if (inv.status !== "pending") throw new FouladError("conflict", `Invitation is ${inv.status}`, { reason: `invitation_${inv.status}` })
  // Conditional update: an invitation used (or expired) since it was read keeps that status and is not audited as revoked.
  const rows = await revokeInvitations(req.scope, ctx!.actor.id, [inv.id], { kind: "admin" })
  if (!rows.length) {
    const [now] = await s.listRegistrationInvitations({ id: inv.id }, { take: 1 })
    const st = now?.status ?? "missing"
    throw new FouladError("conflict", `Invitation is ${st}`, { reason: `invitation_${st}` })
  }
  return { id: inv.id, status: "revoked" }
})
