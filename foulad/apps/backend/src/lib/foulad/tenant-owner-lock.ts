import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { withRefundLock } from "./refund-lock"
import { TENANT_MODULE } from "../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"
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

/** Marks a business that was created for a person and has no owner seat yet: it is born SUSPENDED and activated only after the seat. */
export const PENDING_OWNER = "pending_owner"

/** A failed rollback is never silent: a non-personal log line and an audit row (ids only). */
export async function ownerlessAlert(container: any, kind: "tenant" | "vendor", id: string, tenantId: string | null, note: string, why: string) {
  try { container.resolve("logger")?.error?.(`[sedra] ownerless ${kind} ${id} could not be rolled back (${note}): ${why}`) } catch { /* no logger */ }
  try {
    await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "sedra", tenant_id: tenantId, capability: "onboarding.ownerless_rollback_failed", action_class: "sensitive", status: "failed", channel: "system", input_redacted: { kind, id, note }, result_summary: null, duration_ms: 0 })
  } catch { /* the log line above remains */ }
}

/**
 * A business that must never stay ACTIVE without an owner: suspended (idempotent; also when it was created active), only when it has no
 * person seat at all. A failure is made visible (log and audit, error class only) and returns false. Never throws.
 */
export async function suspendIfOwnerless(container: any, tenantId: string, note: string) {
  try {
    const svc = container.resolve(TENANT_MODULE)
    const seats = await svc.listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 1 })
    if (seats.length) return false
    const [t] = await svc.listTenants({ id: tenantId }, { take: 1 })
    if (!t) return false
    if (t.status === "suspended" && (t.settings as any)?.ownerless_rollback) return true
    await svc.updateTenants({ id: tenantId, status: "suspended", settings: { ...(t.settings ?? {}), ownerless_rollback: note } })
    return true
  } catch (e: any) {
    await ownerlessAlert(container, "tenant", tenantId, tenantId, note, `${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""}`)
    return false
  }
}

/** Activates a business born pending an owner, once its owner seat exists (and only then). Clears the pending note. */
export async function activateOwnedTenant(container: any, tenantId: string) {
  const svc = container.resolve(TENANT_MODULE)
  const [t] = await svc.listTenants({ id: tenantId }, { take: 1 })
  if (!t || !(t.settings as any)?.[PENDING_OWNER]) return false
  if (!(t.settings as any)?.infra_complete) throw new FouladError("conflict", "The business setup is incomplete", { reason: "business_setup_incomplete" })
  const seats = await svc.listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 1 })
  if (!seats.length) throw new FouladError("conflict", "The business has no owner yet", { reason: "owner_seat_missing", retryable: true })
  // Cleared explicitly (the settings update may merge, so a removed key could survive).
  await svc.updateTenants({ id: tenantId, status: "active", settings: { ...(t.settings ?? {}), [PENDING_OWNER]: false, ownerless_rollback: null } })
  return true
}

/** A vendor created for a person is rolled back (removed) when its owner seat cannot be written; a failed removal stays suspended, visible. */
export async function removeOwnerlessVendor(container: any, vendorId: string, tenantId: string) {
  try {
    await container.resolve(MARKETPLACE_MODULE).deleteVendors([vendorId])
    return true
  } catch (e: any) {
    await ownerlessAlert(container, "vendor", vendorId, tenantId, "owner_seat_failed", `${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""}`)
    return false
  }
}

/** The vendor that an earlier, failed attempt of THIS approval created (born suspended, stamped with the application id), or null. */
export async function vendorOfApproval(container: any, tenantId: string, applicationId: string) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(`select id, handle from foulad_vendor where tenant_id = ? and deleted_at is null and metadata->>'approval_application_id' = ? limit 1`, [tenantId, applicationId])
  return (rows[0] as { id: string; handle: string } | undefined) ?? null
}

/**
 * Rolls back ONLY what the failing call itself created for a vendor approval: the seat it wrote (by id), and then the vendor it created
 * (never an adopted vendor, never an ACTIVE one, never a seat that existed before). The seat goes first, so a seat never points at a
 * missing vendor; if the seat cannot be removed the vendor is kept so the retry reuses both. Failures are logged and audited (ids only).
 */
export async function rollBackVendorApproval(container: any, o: { vendorId: string; tenantId: string; seatId?: string | null; vendorCreated: boolean }) {
  try {
    const [v] = await container.resolve(MARKETPLACE_MODULE).listVendors({ id: o.vendorId }, { take: 1 })
    if (!v || v.status === "active") return false
    if (o.seatId) await container.resolve(TENANT_MODULE).deleteTenantMembers([o.seatId])
  } catch (e: any) {
    await ownerlessAlert(container, "vendor", o.vendorId, o.tenantId, "owner_seat_not_removed", `${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""}`)
    return false
  }
  if (!o.vendorCreated) return false
  // Only a vendor no person seat points at is deleted (another caller's seat on it would be left dangling).
  const { rows } = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select 1 from foulad_tenant_member where vendor_id = ? and actor_type = 'user' and deleted_at is null limit 1`, [o.vendorId])
  if (rows.length) return false
  return removeOwnerlessVendor(container, o.vendorId, o.tenantId)
}

/**
 * Claims ONE application for deciding with a single conditional row update (no connection is held afterwards): only one caller gets the
 * claim id, the others get null at once. A claim older than 5 minutes is expired (a crashed caller never blocks the application).
 */
export async function claimApplication(container: any, applicationId: string): Promise<string | null> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const claim = `claim_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  const { rows } = await pg.raw(
    `update foulad_vendor_application set result = coalesce(result, '{}'::jsonb) || jsonb_build_object('approval_claim', jsonb_build_object('id', ?::text, 'at', now()::text))
      where id = ? and status = 'pending' and deleted_at is null
        and (not jsonb_exists(coalesce(result, '{}'::jsonb), 'approval_claim') or (result->'approval_claim'->>'at')::timestamptz < now() - interval '5 minutes') returning id`, [claim, applicationId])
  return rows.length ? claim : null
}

/**
 * The ONE write that decides an application, fenced by the caller's own claim: it applies only while the application is still `pending`
 * AND carries this caller's claim id (a caller whose claim expired and was taken over, or an application withdrawn meanwhile, writes
 * nothing). The follow-up marker is written in the SAME statement (all steps pending, taken now), so a crash or a double fault after the
 * decision can never lose the audit row silently. Returns false when the fence refused the write.
 */
export async function commitDecision(container: any, o: { id: string; claim: string; status: "approved" | "rejected"; result: any; decided_by: string; decided_at: Date; decision_note: string | null }): Promise<boolean> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `update foulad_vendor_application set status = ?, result = (?::jsonb || jsonb_build_object('notices_pending', '["audit","notify"]'::jsonb, 'notices_taken_at', now()::text)),
        decided_by = ?, decided_at = ?, decision_note = ?, updated_at = now()
      where id = ? and status = 'pending' and deleted_at is null and result->'approval_claim'->>'id' = ? returning id`,
    [o.status, JSON.stringify(o.result ?? {}), o.decided_by, o.decided_at.toISOString(), o.decision_note, o.id, o.claim])
  return rows.length > 0
}

/** Takes the pending follow-up steps of a decided (approved or rejected) application: one caller at a time (a taken marker expires after 5 minutes). */
export async function takeNotices(container: any, applicationId: string): Promise<string[] | null> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `update foulad_vendor_application set result = result || jsonb_build_object('notices_taken_at', now()::text)
      where id = ? and status in ('approved', 'rejected') and deleted_at is null and jsonb_exists(coalesce(result, '{}'::jsonb), 'notices_pending')
        and (not jsonb_exists(result, 'notices_taken_at') or (result->>'notices_taken_at')::timestamptz < now() - interval '5 minutes') returning result->'notices_pending' as steps`, [applicationId])
  return rows.length ? (rows[0].steps as string[]) : null
}

/** Records the outcome of the follow-up steps: the marker is removed when none failed, else it keeps exactly the failed steps. */
export async function finishNotices(container: any, applicationId: string, failed: string[]) {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  await pg.raw(
    `update foulad_vendor_application set result = case when ?::jsonb = '[]'::jsonb then result - 'notices_pending' - 'notices_taken_at'
        else (result - 'notices_taken_at') || jsonb_build_object('notices_pending', ?::jsonb) end where id = ? and jsonb_exists(coalesce(result, '{}'::jsonb), 'notices_pending')`,
    [JSON.stringify(failed), JSON.stringify(failed), applicationId])
}

/** The applicant's withdrawal: only while pending and NOT being decided (no live claim); false when refused. */
export async function withdrawApplication(container: any, applicationId: string, applicantId: string): Promise<boolean> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `update foulad_vendor_application set status = 'withdrawn', updated_at = now()
      where id = ? and applicant_user_id = ? and status = 'pending' and deleted_at is null
        and (not jsonb_exists(coalesce(result, '{}'::jsonb), 'approval_claim') or (result->'approval_claim'->>'at')::timestamptz < now() - interval '5 minutes') returning id`, [applicationId, applicantId])
  return rows.length > 0
}

/** Releases this caller's claim (a decided application already replaced `result`); never throws. */
export async function releaseApplicationClaim(container: any, applicationId: string, claim: string) {
  try {
    const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    await pg.raw(`update foulad_vendor_application set result = nullif(result - 'approval_claim', '{}'::jsonb) where id = ? and status = 'pending' and result->'approval_claim'->>'id' = ?`, [applicationId, claim])
  } catch { /* the claim expires by itself */ }
}

/**
 * Discards a business that was never completed, in ONE conditional statement: only while it is still suspended, still pending its owner,
 * has NO infrastructure-complete stamp and NO person seat (a business that gained a seat, was activated by an operator or was completed by
 * a concurrent attempt is never touched). Its default website address is released with it (the address row is soft deleted, so the
 * public address no longer resolves and the rebuilt business gets the plain address). Returns false when the business is not eligible;
 * a database failure is logged and audited (id and error class only) and returns false. Never throws.
 */
export async function discardTenant(container: any, tenantId: string) {
  try {
    const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    return await pg.transaction(async (trx: any) => {
      const { rows } = await trx.raw(
        `update foulad_tenant set deleted_at = now() where id = ? and deleted_at is null and status = 'suspended'
           and coalesce((settings->>'pending_owner')::boolean, false) and not coalesce((settings->>'infra_complete')::boolean, false)
           and not exists (select 1 from foulad_tenant_member m where m.tenant_id = foulad_tenant.id and m.deleted_at is null) returning id`, [tenantId])
      if (!rows.length) return false
      await trx.raw(`update foulad_website set deleted_at = now() where tenant_id = ? and deleted_at is null`, [tenantId])
      return true
    })
  } catch (e: any) {
    await ownerlessAlert(container, "tenant", tenantId, tenantId, "incomplete_not_discarded", `${String(e?.name ?? "Error")}${e?.code ? `/${String(e.code)}` : ""}`)
    return false
  }
}

/**
 * provisionTenant, but a business left INCOMPLETE by an earlier failed attempt of the SAME application (`isOwn`) and holding no person
 * seat is discarded and built again, so a retry converges instead of dead-ending. Anything else incomplete is returned as is (the
 * caller refuses it before seating).
 */
export async function provisionCompleting<R extends { tenant: any }>(container: any, provision: () => Promise<R>, isOwn: (settings: any) => boolean): Promise<R> {
  const r = await provision()
  const st: any = r.tenant?.settings ?? {}
  if (!st[PENDING_OWNER] || st.infra_complete || !isOwn(st)) return r
  const seats = await container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: r.tenant.id, actor_type: "user" }, { take: 1 })
  if (seats.length) return r
  if (!(await discardTenant(container, r.tenant.id))) return r
  return provision()
}
