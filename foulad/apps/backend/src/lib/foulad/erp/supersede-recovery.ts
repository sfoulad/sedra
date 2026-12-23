import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { withOrderCreditLock } from "../order-credit-lock"
import { withHolderSlot } from "../refund-lock"

/**
 * Detection and safe repair of supersessions damaged BEFORE the atomic flow (supersede.ts): the old flow claimed the original (`meta.superseded_by`) in one
 * autocommitted statement and created the replacement in another, so a crash between them left a claim with no replacement. The atomic flow cannot produce
 * these shapes; this module finds and, for the one provable case, repairs what already exists.
 *
 *  - `claimed_without_replacement`: the original names a replacement that has no live row. `replacement_soft_deleted` marks those whose id also exists
 *    as a soft-deleted row: a replacement did exist, so they are reported and NEVER un-claimed (a person decides).
 *  - `replacement_without_metadata`: a replacement that names an original (`meta.supersedes`) whose own meta does not point back (no superseded_by or no superseded_at).
 *  - `audit_missing`: a complete supersession whose original or replacement audit row is absent.
 *
 * Detection is read-only. The repair (`unclaimLostSupersessions`) removes ONLY the claim keys of an original whose replacement id has no row at all (live or
 * soft-deleted), in one guarded statement with the NOT EXISTS re-checked under the order credit lock, with its audit row in the same transaction. The original's
 * payload, event id, type and status are never touched; the removed values are kept in `meta.supersede_unclaimed`. The next retry of the correction then creates the
 * replacement normally. Everything is tenant-scoped when a tenant is given.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
export const SUPERSEDE_RECOVERY_LIMIT = 200

export type SupersedeIntegrity = {
  claimed_without_replacement: { event_id: string; tenant_id: string; superseded_by: string; replacement_soft_deleted: boolean }[]
  replacement_without_metadata: { event_id: string; tenant_id: string; supersedes: string }[]
  audit_missing: { event_id: string; tenant_id: string; role: "original" | "replacement" }[]
  counts: { claimed_without_replacement: number; replacement_without_metadata: number; audit_missing: number }
  damaged: boolean
}

export async function supersedeIntegrity(c: any, tenantId?: string): Promise<SupersedeIntegrity> {
  const t = tenantId ? "and o.tenant_id = ?" : ""
  const args = tenantId ? [tenantId] : []
  const lim = `limit ${SUPERSEDE_RECOVERY_LIMIT}`
  const a = await pg(c).raw(
    `select o.event_id, o.tenant_id, o.meta->>'superseded_by' as superseded_by,
            exists (select 1 from foulad_erp_outbox r where r.event_id = o.meta->>'superseded_by' and r.deleted_at is not null) as replacement_soft_deleted
       from foulad_erp_outbox o
      where o.deleted_at is null and o.meta->>'superseded_by' is not null ${t}
        and not exists (select 1 from foulad_erp_outbox r where r.event_id = o.meta->>'superseded_by' and r.deleted_at is null and r.tenant_id = o.tenant_id)
      order by o.created_at, o.id ${lim}`, args)
  const b = await pg(c).raw(
    `select r.event_id, r.tenant_id, r.meta->>'supersedes' as supersedes
       from foulad_erp_outbox r join foulad_erp_outbox o on o.event_id = r.meta->>'supersedes' and o.tenant_id = r.tenant_id and o.deleted_at is null
      where r.deleted_at is null and r.meta->>'supersedes' is not null ${t.replace("o.tenant_id", "r.tenant_id")}
        and (o.meta->>'superseded_by' is distinct from r.event_id or o.meta->>'superseded_at' is null)
      order by r.created_at, r.id ${lim}`, args)
  const missing = (role: "original" | "replacement") => pg(c).raw(
    `select ${role === "original" ? "o.event_id" : "r.event_id"} as event_id, o.tenant_id
       from foulad_erp_outbox o join foulad_erp_outbox r on r.event_id = o.meta->>'superseded_by' and r.tenant_id = o.tenant_id and r.deleted_at is null
      where o.deleted_at is null and o.meta->>'superseded_by' is not null ${t}
        and not exists (select 1 from foulad_audit_log l where l.tenant_id = o.tenant_id and l.capability = 'accounting.supersede_blocked' and l.deleted_at is null
                           and l.idempotency_key = ${role === "original" ? "o.event_id" : "r.event_id"} || ':supersede:${role}')
      order by o.created_at, o.id ${lim}`, args)
  const [ao, ar] = await Promise.all([missing("original"), missing("replacement")])
  const claimed = a.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, superseded_by: r.superseded_by, replacement_soft_deleted: !!r.replacement_soft_deleted }))
  const meta = b.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, supersedes: r.supersedes }))
  const audit = [...ao.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, role: "original" as const })), ...ar.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, role: "replacement" as const }))]
  const counts = { claimed_without_replacement: claimed.length, replacement_without_metadata: meta.length, audit_missing: audit.length }
  return { claimed_without_replacement: claimed, replacement_without_metadata: meta, audit_missing: audit, counts, damaged: claimed.length + meta.length + audit.length > 0 }
}

export type UnclaimResult = { dry_run: boolean; candidates: number; unclaimed: string[]; skipped: { event_id: string; reason: string }[] }

/** Un-claims every original whose recorded replacement provably never existed. `dryRun` (default true) only lists them. */
export async function unclaimLostSupersessions(c: any, input: { tenantId?: string; by: string; dryRun?: boolean; now?: Date }): Promise<UnclaimResult> {
  if (!input.by) throw new Error("A recovery is made by a named actor")
  const dry = input.dryRun !== false
  const found = (await supersedeIntegrity(c, input.tenantId)).claimed_without_replacement
  const out: UnclaimResult = { dry_run: dry, candidates: found.length, unclaimed: [], skipped: [] }
  const at = (input.now ?? new Date()).toISOString()
  for (const f of found) {
    if (f.replacement_soft_deleted) { out.skipped.push({ event_id: f.event_id, reason: "replacement_soft_deleted" }); continue }
    if (dry) { out.unclaimed.push(f.event_id); continue }
    const done = await withHolderSlot(() => pg(c).transaction(async (trx: any) => {
      const { rows } = await trx.raw(`select id, payload->>'order_id' as order_id from foulad_erp_outbox where event_id = ? and tenant_id = ? and deleted_at is null`, [f.event_id, f.tenant_id])
      const row = rows?.[0]
      if (!row?.order_id) return false
      return withOrderCreditLock(trx, f.tenant_id, row.order_id, async () => {
        const r = await trx.raw(
          `update foulad_erp_outbox set updated_at = now(),
                  meta = (meta - 'superseded_by' - 'superseded_at' - 'superseded_by_actor' - 'supersede_reason')
                         || jsonb_build_object('supersede_unclaimed', jsonb_build_object('previous_superseded_by', meta->>'superseded_by', 'at', ?::text, 'by', ?::text, 'previous_superseded_at', meta->>'superseded_at', 'previous_by', meta->>'superseded_by_actor'))
            where id = ? and tenant_id = ? and deleted_at is null and meta->>'superseded_by' = ?
              and not exists (select 1 from foulad_erp_outbox x where x.event_id = ?) returning id`,
          [at, input.by, row.id, f.tenant_id, f.superseded_by, f.superseded_by])
        if (!r.rows?.length) return false
        await trx.raw(
          `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, idempotency_key, duration_ms)
           values (?, 'user', ?, ?, 'accounting.supersede_blocked', 'write', 'success', 'system', ?::jsonb, ?::jsonb, ?, 0)`,
          [generateEntityId(undefined, "aud"), input.by, f.tenant_id, JSON.stringify({ role: "original", event_id: f.event_id, action: "unclaim_lost_replacement", previous_superseded_by: f.superseded_by }), JSON.stringify({ outbox_id: row.id }), `${f.event_id}:supersede:unclaim:${f.superseded_by}`])
        return true
      })
    }))
    if (done) out.unclaimed.push(f.event_id)
    else out.skipped.push({ event_id: f.event_id, reason: "changed_since_detection" })
  }
  return out
}
