import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * What a merchant has confirmed as received of a return, and what of it the ERP already has as credit events.
 *
 * Medusa sets `return.received_at` only when EVERY requested unit has arrived, so a partial receipt has none. A return is therefore credited
 * from its received quantities: each `order.returned` event carries only the units not covered by an earlier event of the same return
 * (`ret_<id>:returned`, then `ret_<id>:returned:2`, ...), so a later receipt credits the remainder once and a replay credits nothing.
 */
const RECEIVE_ACTIONS = ["RECEIVE_RETURN_ITEM", "RECEIVE_DAMAGED_RETURN_ITEM"]
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
const round6 = (n: number) => Math.round(n * 1e6) / 1e6

/** SQL: the units of return `<alias>` confirmed by applied receive actions (one row per confirmed step, so steps add up). */
export const receiveActionsSql = (alias: string) =>
  `from order_change_action a where a.return_id = ${alias}.id and a.applied = true and a.deleted_at is null and a.action in (${RECEIVE_ACTIONS.map((x) => `'${x}'`).join(", ")})`

/** The return's items with `received_quantity` = what was confirmed so far (never above the requested quantity; 0 when nothing arrived). */
export async function confirmedReturnItems(c: any, returnId: string, items: any[]): Promise<any[]> {
  const { rows } = await pg(c).raw(
    `select a.details->>'reference_id' as item_id, sum((a.details->>'quantity')::numeric)::text as quantity from "return" r
       join order_change_action a on a.return_id = r.id and a.applied = true and a.deleted_at is null and a.action in (${RECEIVE_ACTIONS.map(() => "?").join(", ")})
      where r.id = ? group by 1`, [...RECEIVE_ACTIONS, returnId])
  const steps = new Map<string, number>((rows ?? []).map((r: any) => [String(r.item_id), Number(r.quantity)]))
  return items.map((i) => {
    const got = Math.max(Number(i.received_quantity ?? 0), steps.get(String(i.item_id)) ?? 0)
    return { ...i, received_quantity: Math.min(got, Number(i.quantity ?? got)) }
  })
}

export type ReturnLine = { sku: string; qty: number }

export type ReturnCoverage = {
  /** A skipped row written before lines were recorded: what it covered is unknown, so nothing more is sent for this return. */
  opaque: any | null
  /** Units already represented by a row (sent, waiting, held, dead-lettered or skipped): never emitted again. */
  covered: Map<string, number>
  /** Units of rows that count against the invoice (same statuses as priorCredits). */
  credited: Map<string, number>
  eventIds: string[]
  latest: any | null
}

/** Every `order.returned` row of this return (tenant-scoped). An unbuilt dead letter covers nothing (it is healed under its id). */
export async function returnCoverage(c: any, tenantId: string, returnId: string): Promise<ReturnCoverage> {
  const { rows } = await pg(c).raw(
    `select * from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'order.returned' and source_id = ? order by created_at asc, id asc`, [tenantId, returnId])
  const ids = new Set<string>(rows.map((r: any) => r.event_id))
  const out: ReturnCoverage = { opaque: null, covered: new Map(), credited: new Map(), eventIds: [], latest: null }
  const add = (m: Map<string, number>, lines: ReturnLine[]) => { for (const l of lines) m.set(l.sku, round6((m.get(l.sku) ?? 0) + Number(l.qty))) }
  for (const r of rows) {
    const lines: ReturnLine[] | undefined = r.payload?.lines ?? r.meta?.return_lines
    if (!lines) {
      if (r.status === "skipped") out.opaque = r
      continue
    }
    out.eventIds.push(r.event_id)
    out.latest = r
    // A row replaced by a correction is counted once, through the correction.
    if (r.meta?.superseded_by && ids.has(r.meta.superseded_by)) continue
    add(out.covered, lines)
    if (!["failed_permanent", "skipped"].includes(r.status)) add(out.credited, lines)
  }
  return out
}

/** `lines` minus what is already covered, per sku. */
export const uncoveredLines = (lines: ReturnLine[], covered: Map<string, number>): ReturnLine[] =>
  lines.map((l) => ({ sku: l.sku, qty: round6(l.qty - (covered.get(l.sku) ?? 0)) })).filter((l) => l.qty > 0)

export const withCredited = (lines: ReturnLine[], credited: Map<string, number>): ReturnLine[] => {
  const sum = new Map(credited)
  for (const l of lines) sum.set(l.sku, round6((sum.get(l.sku) ?? 0) + l.qty))
  return [...sum].map(([sku, qty]) => ({ sku, qty }))
}

/** The id of the next event of a return: the original id first, then `:2`, `:3`, ... */
export function nextReturnEventId(base: string, used: string[]): string {
  if (!used.includes(base)) return base
  let n = 2
  while (used.includes(`${base}:${n}`)) n++
  return `${base}:${n}`
}
