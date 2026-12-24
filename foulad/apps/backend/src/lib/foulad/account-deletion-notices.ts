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
    const owners = await svc.listTenantMembers({ tenant_id: b.tenant_id, actor_type: "user", role: "owner" }, { take: 50 })
    const gone = await markedAmong(c, owners.map((o: any) => o.actor_id))
    const to = owners.map((o: any) => o.actor_id as string).filter((id: string) => id !== userId && !gone.has(id))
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
