import { MathBN, ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "../errors"

/**
 * Movement-level bank reconciliation read (docs/contracts/accounting-setup.md, "Reconciliation movements").
 *
 * Lists each money movement Core kept as `reconciliation_required` (outbox rows with status `skipped` and that reason): the figures
 * are Core's own (`meta.movement`), never sent to the ERP. This is a database read of one business's rows: it never calls the
 * ledger, never writes, and never exposes the ERP business id, the ledger document, the actor or the stored payload.
 */
export type Localized = { en: string; ar: string }
export type MovementStatus = "outstanding"

export type MovementItem = {
  event_id: string
  source_id: string
  type: string
  type_label: Localized
  amount: string | null
  currency: string | null
  date: string | null
  direction: "in" | "out"
  direction_label: Localized
  reconciliation_status: MovementStatus
  reconciliation_status_label: Localized
}
export type MovementTotal = { currency: string; count: number; in: string; out: string; net: string }
export type MovementsPage = {
  items: MovementItem[]
  totals: MovementTotal[]
  outstanding: { count: number; amount_unavailable: number; by_currency: MovementTotal[] }
  count: number
  has_more: boolean
  next_before: string | null
}

export const MOVEMENTS_DEFAULT_LIMIT = 50
export const MOVEMENTS_MAX_LIMIT = 100

const STATUS_LABEL: Record<MovementStatus, Localized> = {
  outstanding: { en: "Not yet in the ledger", ar: "غير مسجلة بعد في الدفاتر" },
}
const DIRECTION_LABEL: Record<"in" | "out", Localized> = {
  in: { en: "Money in", ar: "مبلغ وارد" },
  out: { en: "Money out", ar: "مبلغ صادر" },
}
const TYPE_LABEL: Record<string, Localized> = {
  "payment.refunded": { en: "Refund", ar: "استرداد" },
  "chargeback.opened": { en: "Chargeback", ar: "نزاع دفع" },
}
const TYPE_FALLBACK: Localized = { en: "Money movement", ar: "حركة مالية" }

const DECIMAL = /^-?\d+(\.\d+)?$/

/** Pure: the exact decimal string of a stored amount (never a float, never rounded), or null when it is not a decimal. */
export function exactAmount(raw: unknown, currency: string | null): string | null {
  const s = typeof raw === "string" ? raw.trim() : typeof raw === "number" && Number.isFinite(raw) && !/e/i.test(String(raw)) ? String(raw) : ""
  if (!DECIMAL.test(s)) return null
  const frac = (s.split(".")[1] ?? "").length
  // BHD is shown with 3 decimals; a value with more precision is kept as stored (never rounded).
  return currency === "BHD" && frac <= 3 ? MathBN.convert(s).toFixed(3) : MathBN.convert(s).toString()
}

const metaOf = (m: unknown): any => {
  if (typeof m !== "string") return m ?? null
  try {
    return JSON.parse(m)
  } catch {
    return null
  }
}

/** Pure: one skipped outbox row to the merchant-facing item. */
export function movementItem(r: { event_id: string; type: string; source_id: string; meta: unknown }): MovementItem {
  const mv = metaOf(r.meta)?.movement ?? {}
  const currency = typeof mv.currency === "string" && mv.currency ? mv.currency.toUpperCase() : null
  const direction = mv.direction === "in" ? "in" : "out"
  return {
    event_id: r.event_id, source_id: r.source_id, type: r.type, type_label: TYPE_LABEL[r.type] ?? TYPE_FALLBACK,
    amount: exactAmount(mv.amount, currency), currency, date: typeof mv.at === "string" ? mv.at : null,
    direction, direction_label: DIRECTION_LABEL[direction],
    reconciliation_status: "outstanding", reconciliation_status_label: STATUS_LABEL.outstanding,
  }
}

/** Pure: totals per currency over every item (currencies are never added together). Items without a valid amount are counted, not summed. */
export function movementTotals(items: MovementItem[]): { totals: MovementTotal[]; unavailable: number } {
  const by = new Map<string, { count: number; in: any; out: any }>()
  let unavailable = 0
  for (const i of items) {
    if (i.amount === null || i.currency === null) { unavailable++; continue }
    const t = by.get(i.currency) ?? { count: 0, in: MathBN.convert(0), out: MathBN.convert(0) }
    t.count++
    t[i.direction] = MathBN.add(t[i.direction], i.amount)
    by.set(i.currency, t)
  }
  const totals = [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([currency, t]) => {
    const dec = (v: any) => (currency === "BHD" ? MathBN.convert(v).toFixed(3) : v.toString())
    return { currency, count: t.count, in: dec(t.in), out: dec(t.out), net: dec(MathBN.sub(t.in, t.out)) }
  })
  return { totals, unavailable }
}

/** Pure: pages the rows (newest first, already ordered) after the `before` event id. An unknown cursor is refused. */
export function buildMovementsPage(rows: { event_id: string; type: string; source_id: string; meta: unknown }[], opts: { limit?: number; before?: string } = {}): MovementsPage {
  const limit = Math.min(MOVEMENTS_MAX_LIMIT, Math.max(1, Math.trunc(opts.limit ?? MOVEMENTS_DEFAULT_LIMIT)))
  const all = rows.map(movementItem)
  let start = 0
  if (opts.before) {
    const at = all.findIndex((i) => i.event_id === opts.before)
    if (at < 0) throw new FouladError("invalid_input", "That page marker is not valid", { reason: "invalid_cursor" })
    start = at + 1
  }
  const items = all.slice(start, start + limit)
  const has_more = all.length > start + limit
  const { totals, unavailable } = movementTotals(all)
  return {
    items, totals, outstanding: { count: all.length, amount_unavailable: unavailable, by_currency: totals },
    count: all.length, has_more, next_before: has_more && items.length ? items[items.length - 1].event_id : null,
  }
}

/** The business's reconciliation_required movements, newest first. Tenant-scoped; soft-deleted rows are excluded. */
export async function reconciliationMovements(c: any, tenantId: string, opts: { limit?: number; before?: string } = {}): Promise<MovementsPage> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select event_id, type, source_id, meta from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'skipped' and last_error_reason = 'reconciliation_required' order by created_at desc, id desc`,
    [tenantId],
  )
  return buildMovementsPage(rows, opts)
}
