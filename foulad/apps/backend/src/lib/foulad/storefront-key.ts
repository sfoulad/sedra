import { Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { tenantFor } from "./tenant-access"
import { vendorScopeIn, type Actor } from "./authz"
import { TenantScope } from "./scope"

/**
 * The business's own storefront publishable key (public by design: storefront pages send it with every request),
 * for its owners. Lets automation such as the production QA credential workflow read a test business's key
 * through the app API instead of a platform-admin route. Owners only, never vendor seats; revoked keys are skipped.
 */
export async function storefrontKey(c: any, actor: Actor, ref: string) {
  const t = await tenantFor(c, actor, ref, "owner")
  if (vendorScopeIn(actor, t.id)) throw new FouladError("forbidden", "Marketplace vendor seats cannot read the storefront key")
  const ids = await TenantScope.publishableKeyIds(c, t.id)
  const keys = ids.length ? await c.resolve(Modules.API_KEY).listApiKeys({ id: ids, type: "publishable", revoked_at: null }, { take: 1, order: { created_at: "ASC" } }) : []
  if (!keys.length) throw new FouladError("not_found", "This business has no storefront key")
  return { tenant_id: t.id, handle: t.handle, publishable_key: keys[0].token }
}
