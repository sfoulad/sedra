import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"

type C = any

/** User metadata set while an account deletion is running (removed when it completes). No personal data. */
export const DELETION_STARTED_KEY = "sedra_deletion_started_at"
export const DELETION_TENANTS_KEY = "sedra_deletion_tenants"

/** A business owner is an owner seat that is not a marketplace vendor seat (those carry `vendor_id`). */
export const isGenuineOwner = (m: any) => m?.role === "owner" && !m.vendor_id

/** The business's genuine owners other than `userId`. An account that is being deleted does not count. */
export async function otherOwners(c: C, tenantId: string, userId: string): Promise<any[]> {
  const rows = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 500 })
  const others = rows.filter((m: any) => isGenuineOwner(m) && m.actor_id !== userId)
  const ids = others.map((m: any) => m.actor_id).filter(Boolean)
  const users = ids.length ? await c.resolve(Modules.USER)?.listUsers?.({ id: ids }, { take: ids.length }) : []
  const leaving = new Set((users ?? []).filter((u: any) => u.metadata?.[DELETION_STARTED_KEY]).map((u: any) => u.id))
  return others.filter((m: any) => !leaving.has(m.actor_id))
}

async function locked<T>(c: C, keys: string[], job: () => Promise<T>): Promise<T> {
  let locking: any
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  if (!locking || typeof locking.execute !== "function") return job() // containers without the module (unit fakes), as in usage-limits.ts
  return locking.execute(keys, job, { timeout: 15 })
}

/**
 * Every change that can take an owner away from a business runs under this lock (per business), and counts the
 * owners inside it, so two changes at once cannot both see "another owner" and leave none. Redis-backed in production.
 */
export async function withOwnershipLock<T>(c: C, tenantIds: string[], job: () => Promise<T>): Promise<T> {
  if (!tenantIds.length) return job()
  return locked(c, [...new Set(tenantIds)].sort().map((id) => `sedra:ownership:${id}`), job)
}

/**
 * Per account: deleting an account and giving that account a seat never overlap. Always taken before an ownership
 * lock, never inside one.
 */
export const withAccountLock = <T>(c: C, userId: string, job: () => Promise<T>) => locked(c, [`sedra:account:${userId}`], job)

/** Runs `job`, which gives `userId` a seat in a business, only while the account is not deleted or being deleted. */
export function seatingAccount<T>(c: C, userId: string, job: () => Promise<T>): Promise<T> {
  return withAccountLock(c, userId, async () => {
    const [u] = (await c.resolve(Modules.USER)?.listUsers?.({ id: userId }, { take: 1 })) ?? []
    if (u?.metadata?.[DELETION_STARTED_KEY] || u?.metadata?.sedra_deleted_at) throw new FouladError("conflict", "This account has been deleted", { reason: "account_deleted" })
    return job()
  })
}
