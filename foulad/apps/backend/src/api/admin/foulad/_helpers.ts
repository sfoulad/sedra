import { assertAccountActive } from "../../../lib/foulad/account-deleted"
import type { AuthenticatedMedusaRequest } from "@medusajs/framework/http"
import { actorFromUser } from "../../../lib/foulad/actor"
import { FouladError } from "../../../lib/foulad/errors"
import { withRequestContext, type Actor } from "../../../lib/foulad/authz"
import { audit } from "../../../lib/foulad/admin-audit"

/**
 * The Core Admin API (/admin/foulad/*) is a platform administration surface. A platform administrator acts here in the
 * platform context, and every such request is audited (platform.admin_access: who, route, business named); merchant
 * staff are evaluated by membership as everywhere else. docs/security-standards.md "Tenant authorization".
 */
export async function adminActor(req: AuthenticatedMedusaRequest) {
  if (req.auth_context?.actor_type !== "user") throw new FouladError("unauthenticated", "Admin user session required")
  // A person whose account deletion has started is refused here too (the Medusa admin JWT outlives the app session).
  await assertAccountActive(req.scope, req.auth_context.actor_id)
  const raw = await actorFromUser(req.scope, req.auth_context.actor_id)
  if (!raw.platformAdmin) return withRequestContext(raw)
  const actor: Actor = { ...raw, platformRole: true, context: "platform" }
  const q = (req.query ?? {}) as Record<string, any>
  const p = ((req as any).params ?? {}) as Record<string, any>
  const ref = p.tenant ?? q.tenant ?? q.tenant_id ?? (req.body as any)?.tenant ?? null
  await audit(req.scope, actor, null, "platform.admin_access", req.method === "GET" ? "read" : "write", { surface: "core_admin", method: req.method, path: req.path, tenant: typeof ref === "string" ? ref : null, params: p }, {})
  return actor
}

export function requirePlatformAdmin(actor: { platformAdmin: boolean }) {
  if (!actor.platformAdmin) throw new FouladError("forbidden", "Platform administrator role required")
}
