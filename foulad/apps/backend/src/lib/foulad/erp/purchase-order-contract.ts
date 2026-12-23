/**
 * Core-side mirror of the ERP purchase-order lifecycle events (sedra-erp endpoint/sedra_erp/events.py `_po_event`, contract in
 * sedra-erp docs/core-contracts/erp-procurement.md). Pure, no imports: events.ts delegates every `purchase_order.*` event here,
 * so an event ERP would refuse with 422 is kept as a dead letter without a call.
 *
 * Core keeps no purchase order, no receipt and no balance. The ERP is the system of record: `po_id` is the event id of the
 * `purchase_order.create` event, the same value a supplier bill sends as `purchase_order_event_id`.
 *
 * Money on the wire is an exact 3-decimal string ("2.500"); this mirror accepts strings and numbers.
 *
 * HELD (default off): ERP answers "not available to Core until ERP posts deployed". Until the owner turns SEDRA_ERP_PROCUREMENT on
 * (after ERP confirms the wire on issue 39), every row is stored `held` with reason HELD_PROCUREMENT_UNCONFIRMED and nothing is
 * delivered.
 */
export const PURCHASE_ORDER_EVENT_TYPES = ["purchase_order.create", "purchase_order.opened", "purchase_order.updated", "purchase_order.cancelled", "purchase_order.received"] as const
export type PurchaseOrderEventType = (typeof PURCHASE_ORDER_EVENT_TYPES)[number]
export const isPurchaseOrderType = (t: unknown): t is PurchaseOrderEventType => (PURCHASE_ORDER_EVENT_TYPES as readonly string[]).includes(String(t))

export const PROCUREMENT_ENV = "SEDRA_ERP_PROCUREMENT"
export const HELD_PROCUREMENT_UNCONFIRMED = "erp_procurement_unconfirmed"
/** The event types a held procurement row can have: the five purchase_order.* events and a supplier bill that names an order (linked purchase.invoiced). */
export const PROCUREMENT_RELEASE_TYPES = [...PURCHASE_ORDER_EVENT_TYPES, "purchase.invoiced"] as const
export const procurementEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[PROCUREMENT_ENV] ?? "").trim())

const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const RECEIVED_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
const ALLOWED: Record<PurchaseOrderEventType, string[]> = {
  "purchase_order.create": ["type", "event_id", "date", "required_by", "supplier_id", "supplier_name", "lines"],
  "purchase_order.opened": ["type", "event_id", "po_id"],
  "purchase_order.cancelled": ["type", "event_id", "po_id"],
  "purchase_order.updated": ["type", "event_id", "po_id", "version", "date", "required_by", "supplier_id", "supplier_name", "lines"],
  "purchase_order.received": ["type", "event_id", "po_id", "lines"],
}
const dateOk = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v
/** Money and quantity as ERP takes it: an exact decimal string with at most 3 places (what Core sends) or, for compatibility, a number with at most 3 places. */
const DEC_RE = /^\d{1,10}(\.\d{1,3})?$/
const money = (v: unknown, zero = false, max = 1e9) => {
  const n = typeof v === "string" ? (DEC_RE.test(v) ? Number(v) : NaN) : typeof v === "number" ? v : NaN
  return Number.isFinite(n) && (zero ? n >= 0 : n > 0) && n <= max && (typeof v === "string" || Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6)
}
const noCtl = (s: string) => ![...s].some((c) => c.charCodeAt(0) < 32)

function party(ev: any): string | null {
  if (!SHORT_RE.test(String(ev.supplier_id ?? ""))) return "supplier_id: invalid"
  if (ev.supplier_name != null && (typeof ev.supplier_name !== "string" || ev.supplier_name.length < 1 || ev.supplier_name.length > 140 || !noCtl(ev.supplier_name))) return "supplier_name: invalid"
  return null
}

/** Order lines carry a price (ERP `_priced_lines`): 1 to 200, distinct skus, qty above 0, price 0 allowed. */
function pricedLines(lines: unknown): string | null {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 200) return "lines: 1 to 200 lines"
  const seen = new Set<string>()
  for (const [i, l] of lines.entries()) {
    if (!l || typeof l !== "object" || Object.keys(l).some((k) => !["sku", "qty", "price"].includes(k)) || typeof l.sku !== "string" || l.sku.length < 1 || l.sku.length > 64) return `lines[${i}]: invalid`
    if (!money(l.qty, false, 1e6)) return `lines[${i}].qty: invalid`
    if (!money(l.price, true)) return `lines[${i}].price: invalid`
    if (seen.has(l.sku)) return "lines: duplicate sku"
    seen.add(l.sku)
  }
  return null
}

export function purchaseOrderContractViolation(ev: any): string | null {
  const t = ev?.type
  if (!isPurchaseOrderType(t)) return "type: unsupported"
  for (const k of Object.keys(ev)) if (!ALLOWED[t].includes(k)) return `${k}: unknown field`
  if (typeof ev.event_id !== "string" || !ID_RE.test(ev.event_id)) return "event_id: invalid"
  if (t === "purchase_order.create") {
    if (!dateOk(ev.date)) return "date: ISO date expected"
    const p = party(ev)
    if (p) return p
    if (ev.required_by != null) {
      if (!dateOk(ev.required_by)) return "required_by: ISO date expected"
      if (ev.required_by < ev.date) return "required_by: before the order date"
    }
    return pricedLines(ev.lines)
  }
  if (typeof ev.po_id !== "string" || !ID_RE.test(ev.po_id)) return "po_id: invalid"
  if (t === "purchase_order.opened" || t === "purchase_order.cancelled") return null
  if (t === "purchase_order.updated") {
    if (!Number.isInteger(ev.version) || ev.version < 1 || ev.version > 1e9) return "version: positive integer"
    if (ev.date == null && ev.required_by == null && ev.supplier_id == null && ev.lines == null) return "event: nothing to update (date, required_by, supplier_id or lines)"
    if (ev.supplier_name != null && ev.supplier_id == null) return "supplier_name: needs supplier_id"
    if (ev.supplier_id != null) { const p = party(ev); if (p) return p }
    for (const k of ["date", "required_by"]) if (ev[k] != null && !dateOk(ev[k])) return `${k}: ISO date expected`
    if (ev.date != null && ev.required_by != null && ev.required_by < ev.date) return "required_by: before the order date"
    return ev.lines == null ? null : pricedLines(ev.lines)
  }
  // purchase_order.received: quantities only (no price), one received_at per event (one receipt has one date)
  if (!Array.isArray(ev.lines) || ev.lines.length < 1 || ev.lines.length > 200) return "lines: 1 to 200 lines"
  const stamps = new Set<string>(), skus = new Set<string>()
  for (const [i, l] of ev.lines.entries()) {
    if (!l || typeof l !== "object" || Object.keys(l).some((k) => !["sku", "quantity", "received_at"].includes(k)) || typeof l.sku !== "string" || l.sku.length < 1 || l.sku.length > 64) return `lines[${i}]: invalid`
    if (!money(l.quantity, false, 1e6)) return `lines[${i}].quantity: invalid`
    const m = typeof l.received_at === "string" ? RECEIVED_RE.exec(l.received_at) : null
    if (!m || !dateOk(m[1]) || Number(m[2] ?? 0) > 23 || Number(m[3] ?? 0) > 59 || Number(m[4] ?? 0) > 59) return `lines[${i}].received_at: ISO date or date and time expected`
    stamps.add(l.received_at)
    if (skus.has(l.sku)) return "lines: duplicate sku"
    skus.add(l.sku)
  }
  return stamps.size === 1 ? null : "lines: one receipt has one received_at, send one event per delivery"
}
