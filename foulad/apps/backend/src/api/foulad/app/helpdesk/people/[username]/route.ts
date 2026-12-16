import { Modules } from "@medusajs/framework/utils"
import { appRoute } from "../../../_route"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { lookupUsername } from "../../../../../../lib/foulad/usernames"

const SUPPORT_ROLES = new Set(["owner", "manager", "operator"])

/**
 * GET /sedra/app/helpdesk/people/{username}: exact lookup for people who answer support (a business seat of operator or
 * above, or a platform administrator). Returns username, display name and type only; never a search, 30 per hour.
 */
export const GET = appRoute({ limit: 60 }, async (req, _b, ctx) => {
  const a = ctx!.actor
  const seat = Object.entries(a.memberships ?? {}).some(([t, r]) => SUPPORT_ROLES.has(r as string) && !a.vendorScopes?.[t])
  if (!a.platformAdmin && !seat) throw new FouladError("forbidden", "You do not have permission to find people by username.", { reason: "missing_permission", permission: "support.reply" })
  return lookupUsername(req.scope, a.id, (req.params as any).username, async (type, id) => {
    try {
      if (type === "person") {
        const [u] = await req.scope.resolve(Modules.USER).listUsers({ id }, { take: 1, select: ["id", "first_name", "last_name", "metadata"] })
        const dn = (u?.metadata as any)?.sedra_profile?.display_name
        return ((typeof dn === "string" && dn.trim()) || [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim() || null)?.slice(0, 80) ?? null
      }
      const [cu] = await req.scope.resolve(Modules.CUSTOMER).listCustomers({ id }, { take: 1, select: ["id", "first_name", "last_name"] })
      return [cu?.first_name, cu?.last_name].filter(Boolean).join(" ").trim().slice(0, 80) || null
    } catch { return null }
  })
})
