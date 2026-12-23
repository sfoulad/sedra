import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Events blocked by a closed accounting period, for reconciliation (owner directive 2026-12-22, item 2). Two shapes exist and both are listed:
 *  - `core_filed_period`: Core refused to send a fact dated inside a VAT period it filed (status `skipped`, reason `closed_period`). The stored payload
 *    holds only ids; the window is in `meta.closed_period`.
 *  - `erp_refused`: ERP answered 422 `period_closed` (status `failed_permanent`). The event is stored exactly as sent; ERP names no window, so the window
 *    is Core's own filed VAT period containing the date when it has one, else null (never invented).
 * Read-only and tenant-scoped. An original is NEVER re-dated: `correction_required` stays true until a person supersedes it with a new audited event
 * (supersede.ts), after which `superseded_by` names the new event id.
 */
export type PeriodBlockedItem = {
  event_id: string; type: string; source_id: string; origin: "core_filed_period" | "erp_refused"; status: string
  date: string | null; window: { period_start: string; period_end: string } | null
  superseded_by: string | null; correction_required: boolean
}
export const PERIOD_BLOCKED_LIMIT = 200
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const obj = (v: any) => (typeof v === "string" ? JSON.parse(v) : v)

export async function periodBlockedItems(c: any, tenantId: string, toDate?: string): Promise<{ items: PeriodBlockedItem[]; count: number; open_count: number; has_more: boolean }> {
  const { rows } = await pg(c).raw(
    `select event_id, type, source_id, status, payload, meta,
            (meta->>'superseded_by' is not null and not exists (select 1 from foulad_erp_outbox r where r.event_id = foulad_erp_outbox.meta->>'superseded_by' and r.deleted_at is null and r.tenant_id = foulad_erp_outbox.tenant_id)) as replacement_missing
       from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null
        and ((status = 'skipped' and last_error_reason = 'closed_period') or (status = 'failed_permanent' and meta->>'erp_code' = 'period_closed'))
      order by created_at asc, id asc`, [tenantId])
  const all: PeriodBlockedItem[] = rows.map((r: any) => {
    const meta = obj(r.meta) ?? {}, payload = obj(r.payload) ?? {}
    const w = meta.closed_period
    const origin = r.status === "skipped" ? "core_filed_period" : "erp_refused"
    const date = typeof payload.date === "string" ? payload.date.slice(0, 10) : typeof w?.date === "string" ? w.date : null
    // A claim whose replacement does not exist (damage from before the atomic flow) does not count as superseded: the correction is still required.
    const superseded_by = typeof meta.superseded_by === "string" && !r.replacement_missing ? meta.superseded_by : null
    return {
      event_id: r.event_id, type: r.type, source_id: r.source_id, origin, status: r.status, date,
      window: w?.period_start && w?.period_end ? { period_start: String(w.period_start), period_end: String(w.period_end) } : null,
      superseded_by, correction_required: !superseded_by,
    } as PeriodBlockedItem
  }).filter((i: PeriodBlockedItem) => !toDate || !i.date || i.date <= toDate)
  return { items: all.slice(0, PERIOD_BLOCKED_LIMIT), count: all.length, open_count: all.filter((i) => i.correction_required).length, has_more: all.length > PERIOD_BLOCKED_LIMIT }
}
