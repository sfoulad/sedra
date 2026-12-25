import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { listAllRows } from "./api-clients"
import { markedAmong } from "./account-deleted"

const sql = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/** Active credentials the person created that businesses keep using, by business: { tenant_id, integration, gateway } (counts only, never a secret or a key column). */
export async function stayingActiveByBusiness(c: any, userId: string) {
  const { rows } = await sql(c).raw(`select id, kind from foulad_api_client where deleted_at is null and status = 'active' and kind <> 'ai_assistant' and created_by = ?`, [userId])
  const svc = c.resolve(TENANT_MODULE)
  const by = new Map<string, { tenant_id: string; integration: number; gateway: number }>()
  for (const r of rows as { id: string; kind: string }[]) {
    const seats = await listAllRows((f, o) => svc.listTenantMembers(f, o), { actor_type: "api_client", actor_id: r.id })
    for (const t of new Set(seats.map((s: any) => s.tenant_id as string))) {
      const cur = by.get(t) ?? { tenant_id: t, integration: 0, gateway: 0 }
      if (r.kind === "gateway") cur.gateway++
      else cur.integration++
      by.set(t, cur)
    }
  }
  return [...by.values()].sort((a, b) => a.tenant_id.localeCompare(b.tenant_id))
}

/** The business's own owners who are still there. A seller seat in a marketplace (vendor_id set) is not an owner of the business and is told nothing about it. */
async function businessOwners(c: any, tenantId: string, userId: string) {
  const owners = (await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 200 })).filter((o: any) => !o.vendor_id)
  const gone = await markedAmong(c, owners.map((o: any) => o.actor_id))
  return owners.map((o: any) => o.actor_id as string).filter((id: string) => id !== userId && !gone.has(id))
}

/**
 * Tells the owners of each business which integrations the deleted person created and that they stay active (counts only, no secrets).
 * Once per business and deletion (an audit row claimed under an advisory lock, like the AI revoke notice); the push is not awaited.
 */
export async function noticeIntegrationsStayActive(c: any, userId: string) {
  const list = await stayingActiveByBusiness(c, userId)
  if (!list.length) return { businesses: 0 }
  const pg = sql(c)
  const svc = c.resolve(TENANT_MODULE)
  const { generateEntityId } = require("@medusajs/framework/utils")
  let notified = 0
  for (const b of list) {
    const claimed = await pg.transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:acct-del:integrations:${b.tenant_id}:${userId}`])
      const seen = (await trx.raw(`select 1 from foulad_audit_log where capability = 'account.deletion.integrations_stay_active' and tenant_id = ? and input_redacted->>'user_id' = ? limit 1`, [b.tenant_id, userId])).rows.length > 0
      if (seen) return false
      await trx.raw(
        `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at) values (?, 'system', 'sedra', ?, 'account.deletion.integrations_stay_active', 'sensitive', 'success', 'system', ?::jsonb, ?::jsonb, 0, now(), now())`,
        [generateEntityId(undefined, "aud"), b.tenant_id, JSON.stringify({ user_id: userId, reason: "account_deleted" }), JSON.stringify({ integration: b.integration, gateway: b.gateway })])
      return true
    })
    if (!claimed) continue
    const to = await businessOwners(c, b.tenant_id, userId)
    const parts = [b.integration ? `${b.integration} integration${b.integration > 1 ? "s" : ""}` : "", b.gateway ? `${b.gateway} gateway connection${b.gateway > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ")
    const { notifyUsers } = require("./push")
    // Not awaited: a slow push never delays the deletion.
    notifyUsers(c, to, {
      title: "Integrations stay active",
      body: `A team member who was removed created ${parts} for this business. They stay active and only keep an internal id. Review them under AI & Integrations.`,
      data: { type: "ai_connection", tenant_id: b.tenant_id, deep_link: `sedra://business/${b.tenant_id}/ai`, route: "business.ai" },
    }).catch(() => undefined)
    notified++
  }
  return { businesses: list.length, notified }
}

/**
 * Tells the owners how many upcoming bookings and services still point at the deleted person's booking profile (counts only), so they can reassign them.
 * Once per business and deletion, like the integration notice; the push is not awaited.
 */
export async function noticeStaffReassign(c: any, userId: string) {
  const pg = sql(c)
  const { rows: staff } = await pg.raw(`select id, tenant_id from foulad_booking_staff where user_id = ? and deleted_at is null`, [userId])
  const { generateEntityId } = require("@medusajs/framework/utils")
  const by = new Map<string, { bookings: number; services: number }>()
  for (const s of staff as { id: string; tenant_id: string }[]) {
    const b = (await pg.raw(`select count(*)::int as n from foulad_booking where deleted_at is null and tenant_id = ? and staff_id = ? and starts_at > now() and status in ('hold', 'pending_confirmation', 'confirmed')`, [s.tenant_id, s.id])).rows[0].n
    const v = (await pg.raw(`select count(*)::int as n from foulad_booking_service where deleted_at is null and tenant_id = ? and status = 'active' and jsonb_exists(coalesce(staff_ids, '[]'::jsonb), ?)`, [s.tenant_id, s.id])).rows[0].n
    const cur = by.get(s.tenant_id) ?? { bookings: 0, services: 0 }
    by.set(s.tenant_id, { bookings: cur.bookings + b, services: cur.services + v })
  }
  for (const [tenantId, n] of by) {
    if (!n.bookings && !n.services) continue
    const claimed = await pg.transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:acct-del:staff:${tenantId}:${userId}`])
      const seen = (await trx.raw(`select 1 from foulad_audit_log where capability = 'account.deletion.staff_reassign' and tenant_id = ? and input_redacted->>'user_id' = ? limit 1`, [tenantId, userId])).rows.length > 0
      if (seen) return false
      await trx.raw(
        `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at) values (?, 'system', 'sedra', ?, 'account.deletion.staff_reassign', 'sensitive', 'success', 'system', ?::jsonb, ?::jsonb, 0, now(), now())`,
        [generateEntityId(undefined, "aud"), tenantId, JSON.stringify({ user_id: userId, reason: "account_deleted" }), JSON.stringify({ upcoming_bookings: n.bookings, services: n.services })])
      return true
    })
    if (!claimed) continue
    const { notifyUsers } = require("./push")
    notifyUsers(c, await businessOwners(c, tenantId, userId), {
      title: "Reassign bookings",
      body: `A team member who was removed can no longer be booked. Upcoming bookings assigned to them: ${n.bookings}. Services that name them: ${n.services}.`,
      data: { type: "booking", tenant_id: tenantId, deep_link: `sedra://business/${tenantId}/bookings`, route: "business.bookings" },
    }).catch(() => undefined)
  }
}
