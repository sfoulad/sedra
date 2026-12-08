import { FouladError } from "./errors"
import { hasRole, vendorScopeIn, type Actor, type Role } from "./authz"
import { resolveTenant } from "./pipeline"

/**
 * Resolves a business from a path/body reference and checks the caller's role (platform admins pass).
 * Marketplace vendor seats hold roles only inside their vendor scope: they may read (min "viewer"),
 * but business-level changes (min above viewer) are refused for them.
 */
export async function tenantFor(container: any, actor: Actor, ref: string, min: Role = "viewer") {
  const t = await resolveTenant(container, ref)
  // Unknown and unauthorized look the same (no business enumeration).
  // Only a platform administrator learns "not a member"; anyone else gets the unknown-business answer (no oracle).
  if (t && actor.context === "merchant" && actor.platformRole && !actor.memberships[t.id]) throw new FouladError("not_a_member", `You are not a team member of "${ref}"`)
  if (!t || (!actor.platformAdmin && !hasRole(actor, t.id, min))) throw new FouladError("tenant_forbidden", `Not authorized for business "${ref}" with role >= ${min}`)
  if (!actor.platformAdmin && min !== "viewer" && vendorScopeIn(actor, t.id)) throw new FouladError("forbidden", "Marketplace vendor accounts cannot change business settings")
  await assertStaffPhone(container, actor)
  return t
}

/**
 * Refuses a marketplace vendor seat (same error as the capability pipeline gives for a capability that is not
 * vendor-aware). For business-wide reads a vendor seat must never see: the business's sales and finance reports
 * cover every vendor and the business's own sales. Platform admins are not vendor seats.
 */
export function assertNotVendorSeat(actor: Actor, tenantId: string) {
  if (vendorScopeIn(actor, tenantId)) throw new FouladError("forbidden", "Not available to marketplace vendor accounts", { reason: "vendor_seat" })
}

/**
 * Mandatory verified mobile for merchant staff (owners, managers, employees) once Platform Admin sets the phone
 * requirement to "enforced". People only: AI connections and API clients act under an owner's authorization.
 */
const phoneCache = new Map<string, number>()
export async function assertStaffPhone(container: any, actor: Actor) {
  if (actor.platformAdmin || actor.type !== "user" || actor.actingAs) return
  const { getPolicy, phoneRequiredForMerchantAccess } = require("./onboarding/policy")
  if (!phoneRequiredForMerchantAccess(await getPolicy(container))) return
  const at = phoneCache.get(actor.id)
  if (at && Date.now() - at < 60_000) return
  const { activePhone } = require("./onboarding/phone")
  if (!(await activePhone(container, actor.id))) throw new FouladError("forbidden", "Verify your mobile number to manage this business", { reason: "phone_verification_required" })
  phoneCache.set(actor.id, Date.now())
}
