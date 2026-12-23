import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"

type C = any

/** A business owner is an owner seat that is not a marketplace vendor seat (those carry `vendor_id`). */
export const isGenuineOwner = (m: any) => m?.role === "owner" && !m.vendor_id

export async function genuineOwners(c: C, tenantId: string): Promise<any[]> {
  const owners = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 500 })
  return owners.filter(isGenuineOwner)
}

/**
 * Every change that can take an owner away from a business runs under this lock (per business), and counts the
 * owners inside it, so two changes at once cannot both see "another owner" and leave none. Redis-backed in production.
 */
export async function withOwnershipLock<T>(c: C, tenantIds: string[], job: () => Promise<T>): Promise<T> {
  if (!tenantIds.length) return job()
  const keys = [...new Set(tenantIds)].sort().map((id) => `sedra:ownership:${id}`)
  let locking: any
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  if (!locking || typeof locking.execute !== "function") return job() // containers without the module (unit fakes), as in usage-limits.ts
  return locking.execute(keys, job, { timeout: 15 })
}
