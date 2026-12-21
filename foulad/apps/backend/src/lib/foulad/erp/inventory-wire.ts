/**
 * Core inventory movement -> ERP wire event (docs/core-contracts/erp-inventory-movements.md in sedra-erp, inventory_events.py).
 * Pure: no container, no database. The event_id is the movement id, so the ERP's idempotency on event_id is the movement's.
 *
 *  - adjustment, count    -> inventory.counted (quantity = the counted physical level, Core's stock_after)
 *  - adjustment, loss     -> inventory.written_off (a decrease with reason damaged or expired; quantity positive)
 *  - adjustment, other    -> inventory.adjusted (signed quantity; reason from the ERP list)
 *  - opening              -> inventory.counted, reason opening
 *  - any reversal         -> inventory.reversed (original_event_id = the reversed movement id)
 *
 * Not mapped (stay held, nothing is sent): `sale` (stock follows order.invoiced update_stock, or order.fulfilled in delivery mode, which
 * the ERP says needs a follow-up before its switch may be on) and `return` (order.returned stays the posting source: sending a
 * movement as well would post the stock twice). Core has no transfer movement and no warehouse registry, so `warehouse` is omitted
 * (the ERP uses the company Stores) and unit_cost is omitted (the ERP answers unit_cost_required when stock has no value yet).
 */
export type ErpInventoryType = "inventory.adjusted" | "inventory.counted" | "inventory.written_off" | "inventory.reversed"
export const HELD_NOT_DEPLOYED = "erp_not_deployed"
/** Distinct hold reason of a movement the ERP has no event for (sale, return, unmapped cases): never releasable. */
export const HELD_NO_EVENT = "erp_no_event_for_movement"

const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/

export type WireMapping =
  | { mapped: true; type: ErpInventoryType; payload: Record<string, unknown> }
  | { mapped: false; reason: "sale_uses_order_fulfilled" | "return_uses_order_returned" | "sku_missing" | "source_ref_invalid" | "event_id_invalid" | "count_level_unknown" | "zero_quantity" | "effective_at_missing" }

const ADJUST_REASON: Record<string, { plus: string; minus: string }> = {
  correction: { plus: "correction", minus: "correction" },
  received: { plus: "found", minus: "other" },
  shrinkage: { plus: "other", minus: "lost" },
}

export function erpInventoryEvent(m: { movement_id: string; type: string; reason: string; source_ref: string; sku?: string | null; quantity: number | string; stock_after?: number | string | null; effective_at?: Date | string | null; reverses?: string | null }): WireMapping {
  if (m.type === "sale" && !m.reverses) return { mapped: false, reason: "sale_uses_order_fulfilled" }
  if (m.type === "return" && !m.reverses) return { mapped: false, reason: "return_uses_order_returned" }
  if (!ID_RE.test(m.movement_id)) return { mapped: false, reason: "event_id_invalid" }
  if (!SHORT_RE.test(String(m.source_ref))) return { mapped: false, reason: "source_ref_invalid" }
  const stamp = m.effective_at ? new Date(m.effective_at) : null
  if (!stamp || Number.isNaN(stamp.getTime())) return { mapped: false, reason: "effective_at_missing" }   // the ERP requires it: a payload without it would be a permanent 422
  const head = { event_id: m.movement_id, source_ref: m.source_ref, effective_at: stamp.toISOString() }
  if (m.reverses) {
    // A reversal of a sale (a Delivery Note or invoice stock posting) is not an inventory document in the ERP: left held.
    if (m.type === "sale") return { mapped: false, reason: "sale_uses_order_fulfilled" }
    if (m.type === "return") return { mapped: false, reason: "return_uses_order_returned" }
    return { mapped: true, type: "inventory.reversed", payload: { type: "inventory.reversed", ...head, original_event_id: m.reverses, reason: "reversal" } }
  }
  if (!m.sku) return { mapped: false, reason: "sku_missing" }
  const q = Number(m.quantity)
  if (m.type === "opening" || m.reason === "count" || m.reason === "opening") {
    if (m.stock_after == null) return { mapped: false, reason: "count_level_unknown" }
    return { mapped: true, type: "inventory.counted", payload: { type: "inventory.counted", ...head, sku: m.sku, quantity: Number(m.stock_after), reason: m.type === "opening" || m.reason === "opening" ? "opening" : "cycle_count" } }
  }
  if (!q) return { mapped: false, reason: "zero_quantity" }
  if (q < 0 && (m.reason === "damaged" || m.reason === "expired")) {
    return { mapped: true, type: "inventory.written_off", payload: { type: "inventory.written_off", ...head, sku: m.sku, quantity: -q, reason: m.reason } }
  }
  const r = ADJUST_REASON[m.reason]
  return { mapped: true, type: "inventory.adjusted", payload: { type: "inventory.adjusted", ...head, sku: m.sku, quantity: q, reason: r ? (q > 0 ? r.plus : r.minus) : "other" } }
}


/* ---- the held row of a movement: complete payload or an explicit "not releasable" mark (never a stub) ---- */

export type LedgerMovement = Parameters<typeof erpInventoryEvent>[0]
export type HeldInventoryRow =
  | { releasable: true; type: ErpInventoryType; payload: Record<string, unknown>; last_error_reason: typeof HELD_NOT_DEPLOYED; unmapped: null }
  | { releasable: false; type: null; payload: null; last_error_reason: typeof HELD_NO_EVENT; unmapped: string }

/** What a movement's held outbox row must carry. Pure and deterministic: the same ledger row always gives the same result. */
export function heldInventoryRow(m: LedgerMovement): HeldInventoryRow {
  const w = erpInventoryEvent(m)
  return w.mapped
    ? { releasable: true, type: w.type, payload: w.payload, last_error_reason: HELD_NOT_DEPLOYED, unmapped: null }
    : { releasable: false, type: null, payload: null, last_error_reason: HELD_NO_EVENT, unmapped: w.reason }
}

/**
 * Rebuild helper for rows held earlier with a stub payload ({event_id,type,source_id,held}) or the old `wire_unconfirmed` reason.
 * Pure and idempotent; never runs by itself. Given the stored outbox row and its ledger movement it returns the patch to apply
 * (payload, type, last_error_reason, meta flags), or null when the row is already exactly right (so a second pass is a no-op).
 * Rows that are not `held`, or whose event_id is not the movement id, are never touched (null).
 */
export function rebuildHeldInventoryPatch(row: { event_id: string; status: string; type?: string; payload?: unknown; last_error_reason?: string | null; meta?: Record<string, any> | null }, m: LedgerMovement) {
  if (row.status !== "held" || row.event_id !== m.movement_id) return null
  const h = heldInventoryRow(m)
  const meta = { ...(row.meta ?? {}), provisional_wire: false, releasable: h.releasable, unmapped: h.unmapped }
  const patch = h.releasable
    ? { type: h.type, payload: h.payload, last_error_reason: h.last_error_reason, meta }
    : { type: row.type, payload: row.payload ?? null, last_error_reason: h.last_error_reason, meta: { ...meta, provisional_wire: true } }
  const same = JSON.stringify([patch.type, patch.payload, patch.last_error_reason, patch.meta]) === JSON.stringify([row.type, row.payload ?? null, row.last_error_reason ?? null, row.meta ?? null])
  return same ? null : patch
}
