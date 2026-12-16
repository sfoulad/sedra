/**
 * Core-side mirror of the ERP quotation events (sedra-erp endpoint/sedra_erp/events.py `_quotation`, contract in
 * docs/contracts/erp-quotations.md). Pure, no imports: events.ts delegates every `quotation.*` event here, so an event ERP
 * would refuse with 422 is kept as a dead letter without a call. Core sends NO totals, VAT amounts or numbers: ERP computes
 * and numbers everything; the event carries only what the merchant typed (quantities, unit prices, dates, notes).
 */
export const QUOTATION_EVENT_TYPES = ["quotation.upserted", "quotation.sent", "quotation.lost", "quotation.converted"] as const
export type QuotationEventType = (typeof QUOTATION_EVENT_TYPES)[number]
export const isQuotationType = (t: unknown): t is QuotationEventType => (QUOTATION_EVENT_TYPES as readonly string[]).includes(String(t))

export type QuotationLine = { sku: string; qty: number; price: number } | { description: string; qty: number; price: number; tax_class?: "standard" | "zero" | "exempt" }

const ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const ALLOWED: Record<QuotationEventType, string[]> = {
  "quotation.upserted": ["type", "event_id", "quotation_id", "version", "customer_id", "walkin_key", "customer_name", "date", "valid_until", "lines", "notes"],
  "quotation.sent": ["type", "event_id", "quotation_id", "version"],
  "quotation.lost": ["type", "event_id", "quotation_id", "reason"],
  "quotation.converted": ["type", "event_id", "quotation_id", "order_id", "date"],
}
const dateOk = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))
const money = (v: unknown, zero = false) => typeof v === "number" && Number.isFinite(v) && (zero ? v >= 0 : v > 0) && v <= 1e9 && Math.abs(Math.round(v * 1000) - v * 1000) < 1e-6
const noCtl = (s: string) => ![...s].some((c) => c.charCodeAt(0) < 32)

export function quotationContractViolation(ev: any): string | null {
  const t = ev?.type
  if (!isQuotationType(t)) return "type: unsupported"
  for (const k of Object.keys(ev)) if (!ALLOWED[t].includes(k)) return `${k}: unknown field`
  if (typeof ev.event_id !== "string" || !ID_RE.test(ev.event_id)) return "event_id: invalid"
  if (typeof ev.quotation_id !== "string" || !SHORT_RE.test(ev.quotation_id)) return "quotation_id: invalid"
  const version = () => (Number.isInteger(ev.version) && ev.version >= 1 && ev.version <= 1e9 ? null : "version: invalid")
  if (t === "quotation.sent") return version()
  if (t === "quotation.lost") return ev.reason == null || (typeof ev.reason === "string" && ev.reason.length <= 140 && noCtl(ev.reason)) ? null : "reason: invalid"
  if (t === "quotation.converted") return typeof ev.order_id !== "string" || !ID_RE.test(ev.order_id) ? "order_id: invalid" : dateOk(ev.date) ? null : "date: ISO date expected"
  const bad = version()
  if (bad) return bad
  const c = ev.customer_id, w = ev.walkin_key
  if ((c == null) === (w == null)) return "customer_id/walkin_key: exactly one"
  if (!SHORT_RE.test(String(c ?? w))) return "customer_id/walkin_key: invalid"
  if (ev.customer_name != null && (typeof ev.customer_name !== "string" || ev.customer_name.length > 140 || !noCtl(ev.customer_name))) return "customer_name: invalid"
  if (!dateOk(ev.date)) return "date: ISO date expected"
  if (!dateOk(ev.valid_until)) return "valid_until: ISO date expected"
  if (ev.valid_until < ev.date) return "valid_until: before the quotation date"
  if (ev.notes != null && (typeof ev.notes !== "string" || ev.notes.length > 1000 || /[<>]/.test(ev.notes) || [...ev.notes].some((ch) => ch.charCodeAt(0) < 32 && ch !== "\n" && ch !== "\t"))) return "notes: invalid"
  if (!Array.isArray(ev.lines) || ev.lines.length < 1 || ev.lines.length > 200) return "lines: 1 to 200 lines"
  for (const [i, l] of ev.lines.entries()) {
    if (!l || typeof l !== "object" || Object.keys(l).some((k) => !["sku", "description", "tax_class", "qty", "price"].includes(k)) || (l.sku == null) === (l.description == null)) return `lines[${i}]: exactly one of sku and description`
    if (!money(l.qty) || l.qty > 1e6) return `lines[${i}].qty: invalid`
    if (!money(l.price, true)) return `lines[${i}].price: invalid`
    if (l.sku != null) {
      if (typeof l.sku !== "string" || l.sku.length < 1 || l.sku.length > 64 || "tax_class" in l) return `lines[${i}]: invalid sku line`
    } else {
      if (typeof l.description !== "string" || !l.description.trim() || l.description.length > 140 || /[<>]/.test(l.description) || !noCtl(l.description)) return `lines[${i}].description: invalid`
      if (l.tax_class != null && !["standard", "zero", "exempt"].includes(l.tax_class)) return `lines[${i}].tax_class: invalid`
    }
  }
  return null
}
