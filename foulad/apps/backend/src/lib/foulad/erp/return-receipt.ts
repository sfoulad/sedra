import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { HELD_CREDIT_EXCEEDS } from "./return-cap"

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

/** Units per order line confirmed by the applied steps of these actions, added up over all steps. */
async function receivedSteps(c: any, returnId: string, actions: string[]): Promise<Map<string, number>> {
  const { rows } = await pg(c).raw(
    `select a.details->>'reference_id' as item_id, sum((a.details->>'quantity')::numeric)::text as quantity from "return" r
       join order_change_action a on a.return_id = r.id and a.applied = true and a.deleted_at is null and a.action in (${actions.map(() => "?").join(", ")})
      where r.id = ? group by 1`, [...actions, returnId])
  return new Map<string, number>((rows ?? []).map((r: any) => [String(r.item_id), Number(r.quantity)]))
}

/**
 * What Medusa has put back into stock of a return, over all steps: the undamaged receive actions only (`received_quantity` holds just the last
 * step and includes damaged units). A return with no receive action at all falls back to `received_quantity` less `damaged_quantity`.
 */
export async function restockedReturnItems(c: any, returnId: string, items: any[]): Promise<{ item_id: string; quantity: number }[]> {
  const all = await receivedSteps(c, returnId, RECEIVE_ACTIONS)
  const good = all.size ? await receivedSteps(c, returnId, ["RECEIVE_RETURN_ITEM"]) : null
  return items.map((i) => ({ item_id: String(i.item_id), quantity: good ? good.get(String(i.item_id)) ?? 0 : Number(i.received_quantity ?? 0) - Number(i.damaged_quantity ?? 0) }))
}

/** The return's items with `received_quantity` = what was confirmed so far (never above the requested quantity; 0 when nothing arrived). */
export async function confirmedReturnItems(c: any, returnId: string, items: any[]): Promise<any[]> {
  const steps = await receivedSteps(c, returnId, RECEIVE_ACTIONS)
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
  /** Units recorded without money because the invoice was already credited (skipCapped). Not covered: credited if that credit fails. */
  capped: Map<string, number>
  cappedIds: string[]
  eventIds: string[]
  latest: any | null
}

/** Every `order.returned` row of this return (tenant-scoped). An unbuilt dead letter covers nothing (it is healed under its id). */
export async function returnCoverage(c: any, tenantId: string, returnId: string): Promise<ReturnCoverage> {
  const { rows } = await pg(c).raw(
    `select * from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'order.returned' and source_id = ? order by created_at asc, id asc`, [tenantId, returnId])
  const ids = new Set<string>(rows.map((r: any) => r.event_id))
  const out: ReturnCoverage = { opaque: null, covered: new Map(), capped: new Map(), cappedIds: [], eventIds: [], latest: null }
  const add = (m: Map<string, number>, lines: ReturnLine[]) => { for (const l of lines) m.set(l.sku, round6((m.get(l.sku) ?? 0) + Number(l.qty))) }
  const recredited = new Set<string>(rows.flatMap((r: any) => r.meta?.recredits ?? []))
  for (const r of rows) {
    if (r.status === "skipped" && r.last_error_reason === HELD_CREDIT_EXCEEDS) out.cappedIds.push(r.event_id)
    const lines: ReturnLine[] | undefined = r.payload?.lines ?? r.meta?.return_lines
    if (!lines) {
      if (r.status === "skipped") out.opaque = r
      continue
    }
    out.eventIds.push(r.event_id)
    out.latest = r
    // A row replaced by a correction is counted once, through the correction.
    if ((r.meta?.superseded_by && ids.has(r.meta.superseded_by)) || recredited.has(r.event_id)) continue
    add(r.status === "skipped" && r.last_error_reason === HELD_CREDIT_EXCEEDS ? out.capped : out.covered, lines)
  }
  return out
}

/** `lines` minus what is already covered, per sku. */
export const uncoveredLines = (lines: ReturnLine[], covered: Map<string, number>): ReturnLine[] =>
  lines.map((l) => ({ sku: l.sku, qty: round6(l.qty - (covered.get(l.sku) ?? 0)) })).filter((l) => l.qty > 0)

/** The id of the next event of a return: the original id first, then `:2`, `:3`, ... */
export function nextReturnEventId(base: string, used: string[]): string {
  if (!used.includes(base)) return base
  let n = 2
  while (used.includes(`${base}:${n}`)) n++
  return `${base}:${n}`
}
