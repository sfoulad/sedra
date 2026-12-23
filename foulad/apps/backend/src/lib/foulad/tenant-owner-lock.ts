import { FouladError } from "./errors"
import { withRefundLock } from "./refund-lock"
import { TENANT_MODULE } from "../../modules/tenant"
import { assertAccountActive, markedAmong } from "./account-deleted"

/**
 * One per-business lock for every path that REMOVES an owner seat from a business (today: account deletion). The last-owner
 * check reads the owner rows and the removal writes them; without a shared lock two owners can each read "the other owner is
 * still there", both pass, and the business is left ownerless. With this lock the owners are re-read INSIDE the lock, so the
 * second operation sees the first.
 *
 * Mechanism: the same one as the refund and order-credit locks (refund-lock.ts `withRefundLock`): a transaction-scoped Postgres
 * advisory lock `pg_advisory_xact_lock(hashtextextended(key, 0))` on one dedicated connection, cross-process, released at commit or
 * rollback, with a bounded wait and a bounded number of holders per process. No second mechanism.
 *
 * One key per business covers the business owners and every vendor's owners of that business (a vendor seat is a membership of
 * the same business). Several businesses: the keys are sorted and taken in ONE call, so two calls over opposite pairs cannot
 * deadlock. A wait that times out is a retryable 409 `account_change_in_progress`; nothing was changed then.
 */
export const tenantOwnersKey = (tenantId: string) => `sedra:tenant-owners:${tenantId}`

/** Per-person lock: serialises account deletion with every writer that would seat or sign in that person (account-deleted.ts). */
export const accountKey = (userId: string) => `sedra:account:${userId}`

/** `opts.userIds` adds per-person account locks to the SAME single sorted acquisition (no second lock call, so no ordering deadlock). */
export async function withTenantOwnerLock<T>(container: any, tenantIds: string[], fn: () => Promise<T>, opts: { userIds?: string[] } = {}): Promise<T> {
  const keys = [...new Set([...tenantIds.filter(Boolean).map(tenantOwnersKey), ...(opts.userIds ?? []).filter(Boolean).map(accountKey)])].sort()
  if (!keys.length) return fn()
  let started = false
  try {
    return await withRefundLock(container, keys, () => { started = true; return fn() })
  } catch (e: any) {
    // Only the lock-acquisition path (before `fn` started) emits refund_in_progress; give it a wording that fits.
    if (!started && e?.details?.reason === "refund_in_progress") {
      throw new FouladError("conflict", "Another change to this business's owners is in progress. Try again in a moment", { reason: "account_change_in_progress", retryable: true })
    }
    throw e
  }
}

/**
 * True when `member` is an owner seat and no OTHER user owner of the same kind exists in its business. Kinds: business owners have
 * vendor_id null; the owners of one vendor share that vendor_id (a vendor seat never counts for the business, nor for another vendor).
 * Call it INSIDE `withTenantOwnerLock` for the member's business, with `member` read inside the same lock.
 */
export async function isOnlyOwnerOfKind(tenants: any, member: { id: string; tenant_id: string; role: string; vendor_id?: string | null }, container?: any): Promise<boolean> {
  if (member.role !== "owner") return false
  const owners = await tenants.listTenantMembers({ tenant_id: member.tenant_id, actor_type: "user", role: "owner" }, { take: 500 })
  // An owner whose account deletion has started (marker) is on the way out and does not count as the one who stays.
  const gone = container ? await markedAmong(container, owners.map((o: any) => o.actor_id)) : new Set<string>()
  return !owners.some((o: any) => o.id !== member.id && !gone.has(o.actor_id) && (o.vendor_id ?? null) === (member.vendor_id ?? null))
}

/**
 * The one way to seat a PERSON as a member of a business outside invitation acceptance (provisioning, application approval): under the
 * person's account lock, refused when the account is marked deleted. A seat written for a deleted account would survive the final sweep.
 */
export async function createUserSeat(container: any, seat: { tenant_id: string; actor_id: string; role: string; vendor_id?: string | null }) {
  return withTenantOwnerLock(container, [], async () => {
    await assertAccountActive(container, seat.actor_id)
    return container.resolve(TENANT_MODULE).createTenantMembers({ tenant_id: seat.tenant_id, actor_type: "user", actor_id: seat.actor_id, role: seat.role, ...(seat.vendor_id ? { vendor_id: seat.vendor_id } : {}) })
  }, { userIds: [seat.actor_id] })
}

/**
 * A business created for a person who is then found deleted (the account was marked between the first check and the seat) must
 * never stay ACTIVE without an owner: it is suspended, with a non-personal note in its settings, and only when it has no person seat
 * at all. Returns true when it was suspended. Never throws.
 */
export async function suspendIfOwnerless(container: any, tenantId: string, note: string) {
  try {
    const svc = container.resolve(TENANT_MODULE)
    const seats = await svc.listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 1 })
    if (seats.length) return false
    const [t] = await svc.listTenants({ id: tenantId }, { take: 1 })
    if (!t) return false
    await svc.updateTenants({ id: tenantId, status: "suspended", settings: { ...(t.settings ?? {}), ownerless_rollback: note } })
    return true
  } catch {
    return false
  }
}
