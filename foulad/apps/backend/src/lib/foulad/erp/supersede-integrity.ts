import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { notReallySupersededSql } from "./outbox"

/**
 * Read-only detection of supersessions (accounting.supersede_blocked) that are not whole: damage left by the earlier two-commit code, or by any
 * out-of-band edit. The atomic flow (supersede.ts) cannot produce these shapes. Nothing here writes: the repair of the first three shapes is the next correction
 * of the same original (it restores the claim and the link, never makes a second replacement, and audits what it restored); a missing audit row is a finding for a person.
 *
 *  - `claim_without_replacement`: the original names a correction (`meta.superseded_by`) that does not exist as a row that will be sent. Counted as uncorrected by
 *    period_blocked_items and sync_status; listed here so the damage is visible even when nobody opens that report.
 *  - `replacement_without_claim`: a live replacement whose original does not name it. The original shows as uncorrected although its correction exists.
 *  - `link_missing`: a replacement that names its original only in `meta.supersedes` (the unique `supersedes` column is empty), so the database cannot refuse a second one.
 *  - `audit_missing`: a whole supersession lacking its original or replacement audit row (`<event id>:supersede:original|replacement`).
 * Tenant-scoped when a tenant is given; at most SUPERSEDE_INTEGRITY_LIMIT rows per shape are listed, counts are exact.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
export const SUPERSEDE_INTEGRITY_LIMIT = 200

export type SupersedeIntegrity = {
  claim_without_replacement: { event_id: string; tenant_id: string; superseded_by: string }[]
  replacement_without_claim: { event_id: string; tenant_id: string; supersedes: string }[]
  link_missing: { event_id: string; tenant_id: string; supersedes: string }[]
  audit_missing: { event_id: string; tenant_id: string; role: "original" | "replacement" }[]
  counts: { claim_without_replacement: number; replacement_without_claim: number; link_missing: number; audit_missing: number }
  damaged: boolean
}

export async function supersedeIntegrity(c: any, tenantId?: string): Promise<SupersedeIntegrity> {
  const db = pg(c)
  const t = (alias: string) => (tenantId ? `and ${alias}.tenant_id = ?` : "")
  const args = tenantId ? [tenantId] : []
  const lim = `limit ${SUPERSEDE_INTEGRITY_LIMIT}`
  // A replacement row: live, will be sent (a skipped row never is), names its original in the unique column or, for the earlier code, in meta only.
  const rep = `r.deleted_at is null and r.status <> 'skipped' and coalesce(r.supersedes, r.meta->>'supersedes') is not null`
  const [a, b, l, ao, ar] = await Promise.all([
    db.raw(`select o.event_id, o.tenant_id, o.meta->>'superseded_by' as superseded_by from foulad_erp_outbox o
             where o.deleted_at is null and o.meta->>'superseded_by' is not null and ${notReallySupersededSql("o")} ${t("o")} order by o.created_at, o.id ${lim}`, args),
    db.raw(`select r.event_id, r.tenant_id, coalesce(r.supersedes, r.meta->>'supersedes') as supersedes from foulad_erp_outbox r
              join foulad_erp_outbox o on o.event_id = coalesce(r.supersedes, r.meta->>'supersedes') and o.tenant_id = r.tenant_id and o.deleted_at is null
             where ${rep} and o.meta->>'superseded_by' is distinct from r.event_id ${t("r")} order by r.created_at, r.id ${lim}`, args),
    db.raw(`select r.event_id, r.tenant_id, r.meta->>'supersedes' as supersedes from foulad_erp_outbox r
             where r.deleted_at is null and r.status <> 'skipped' and r.supersedes is null and r.meta->>'supersedes' is not null ${t("r")} order by r.created_at, r.id ${lim}`, args),
    ...(["original", "replacement"] as const).map((role) => db.raw(
      `select ${role === "original" ? "o.event_id" : "r.event_id"} as event_id, o.tenant_id
         from foulad_erp_outbox o join foulad_erp_outbox r on r.event_id = o.meta->>'superseded_by' and r.tenant_id = o.tenant_id and ${rep}
        where o.deleted_at is null and o.meta->>'superseded_by' is not null ${t("o")}
          and not exists (select 1 from foulad_audit_log l where l.tenant_id = o.tenant_id and l.capability = 'accounting.supersede_blocked' and l.deleted_at is null
                             and l.idempotency_key = ${role === "original" ? "o.event_id" : "r.event_id"} || ':supersede:${role}')
        order by o.created_at, o.id ${lim}`, args)),
  ])
  const out = {
    claim_without_replacement: a.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, superseded_by: r.superseded_by })),
    replacement_without_claim: b.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, supersedes: r.supersedes })),
    link_missing: l.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, supersedes: r.supersedes })),
    audit_missing: [...ao.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, role: "original" as const })), ...ar.rows.map((r: any) => ({ event_id: r.event_id, tenant_id: r.tenant_id, role: "replacement" as const }))],
  }
  const counts = { claim_without_replacement: out.claim_without_replacement.length, replacement_without_claim: out.replacement_without_claim.length, link_missing: out.link_missing.length, audit_missing: out.audit_missing.length }
  return { ...out, counts, damaged: Object.values(counts).some((n) => n > 0) }
}
