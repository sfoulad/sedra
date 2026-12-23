import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { appRoute } from "../../../../_route"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { resolveTenant } from "../../../../../../../lib/foulad/pipeline"
import { audit } from "../../../../../../../lib/foulad/admin-audit"
import { TENANT_MODULE } from "../../../../../../../modules/tenant"
import { assertTestIdentitySeat } from "../../../../../../../lib/foulad/qa-scope"
import { isGenuineOwner, otherOwners, seatingAccount, withAccountLock, withOwnershipLock } from "../../../../../../../lib/foulad/ownership"
import { losesAuthorizerRight, revokeConnectionsAuthorizedBy } from "../../../../../../../lib/foulad/ai-connections"

const Body = z.object({
  tenant: z.string().min(1),
  role: z.enum(["viewer", "operator", "manager", "owner"]).optional(),
  remove: z.boolean().optional(),
}).strict().refine((b) => b.remove || b.role, { message: "role is required unless remove is true" })

/**
 * POST /sedra/app/admin/users/:id/memberships { tenant, role } — add or change a person's role in a business.
 * { tenant, remove: true } removes it. A business can never lose its last owner. Audited.
 */
export const POST = appRoute({ superAdmin: true, limit: 30, body: Body }, async (req, b, ctx) => {
  const s = req.scope as any
  const [user] = await s.resolve(Modules.USER).listUsers({ id: req.params.id }, { take: 1 })
  if (!user) throw new FouladError("not_found", "User not found")
  const t = await resolveTenant(req.scope, b.tenant)
  if (!t) throw new FouladError("not_found", "Business not found")
  const svc = s.resolve(TENANT_MODULE)
  // Under the ownership lock: the owner count and the change are one step (lib/foulad/ownership.ts).
  const seating = b.remove ? withAccountLock : seatingAccount
  const { existing, previousRole, result } = await seating(s, user.id, () => withOwnershipLock(s, [t.id], async () => {
    const [existing] = await svc.listTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: user.id }, { take: 1 })
    const losingOwner = isGenuineOwner(existing) && (b.remove || b.role !== "owner")
    if (losingOwner && !(await otherOwners(s, t.id, user.id)).length) throw new FouladError("conflict", "A business must keep at least one owner", { reason: "last_owner" })
    if (existing?.vendor_id && !b.remove) throw new FouladError("conflict", "Vendor seats are managed through the marketplace")
    // QA scope (qa-scope.ts): a test identity is seated only on a permanent QA business, even by a platform administrator.
    if (!b.remove) await assertTestIdentitySeat(req.scope, ctx!.actor, user.id, t, "admin.memberships.set")
    const previousRole = existing?.role ?? null
    let result: any
    if (b.remove) {
      if (!existing) throw new FouladError("not_found", "Not a member")
      await svc.deleteTenantMembers([existing.id])
      result = { tenant_id: t.id, user_id: user.id, removed: true }
    } else if (existing) {
      await svc.updateTenantMembers({ id: existing.id, role: b.role })
      result = { tenant_id: t.id, user_id: user.id, role: b.role, previous_role: existing.role }
    } else {
      await svc.createTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: user.id, role: b.role })
      result = { tenant_id: t.id, user_id: user.id, role: b.role, previous_role: null }
    }
    return { existing, previousRole, result }
  }))
  if (existing && losesAuthorizerRight(previousRole, { removed: !!b.remove, role: b.role })) {
    // AI connections this person authorized for the business stop with their owner access.
    await revokeConnectionsAuthorizedBy(req.scope, t.id, user.id, b.remove ? "member_removed" : "owner_role_removed", ctx!.actor)
  }
  await audit(req.scope, ctx!.actor, t.id, "admin.memberships.set", "sensitive", { user_id: user.id, ...b }, result)
  return result
})
