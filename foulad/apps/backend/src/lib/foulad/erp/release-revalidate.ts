import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { addMoney, compareMoney, subMoney } from "../finance/money"
import { DELIVERY_SKU, ORDER_FIELDS, REFUND_TAX_ORDER_FIELDS_EXTRA, invoicedEventId } from "./events"
import { creditWithinInvoice, returnedValue, type CreditLine } from "./external-refund-event"
import { remainingCancelCorrection } from "./cancel-correction"
import { priorCredits } from "./credit-state"
import { filedPeriodOf } from "./outbox"

/**
 * Release-time revalidation of a held financial event (called by releaseHeldEvents just before a row would move to pending).
 *
 * A held event was built when the fact happened; by the time the ERP confirms its contract, other credits may have been recorded against
 * the same invoice, the order may have changed, or the VAT period of its date may have been filed. This re-reads the CURRENT state (live
 * database reads, never the stored amount as the source of truth) and answers whether the stored event is still valid to send. It only
 * reads: the stored payload, held_event, depends_on and event_id are never modified, and a blocked row keeps its hold exactly as it was
 * (the caller records only meta.release_blocked).
 *
 * Block reasons:
 *  - closed_period            the event's posting date falls in a filed (vat.period_closed) period of the tenant (same check as enqueue time);
 *  - invoice_missing          a credit-bearing event (cancellation, return, refund) whose order invoice is not a posted/held outbox row of the tenant;
 *  - order_not_found          the order cannot be read any more;
 *  - credit_exceeds_outstanding  the stored credit is more than what is still creditable on the invoice now (meta: stored vs outstanding);
 *  - amount_changed           a partial cancellation whose stored credit_amount / tax_lines no longer equal the remaining correction now
 *                             (for example a credit recorded earlier was removed, or the order's invoiced lines changed).
 * Credits released earlier in the same call count as prior credits (dedupe by event id), so two held credits that together exceed the invoice
 * release only the first.
 */
export type RevalidateBlock = { reason: "closed_period" | "invoice_missing" | "order_not_found" | "credit_exceeds_outstanding" | "amount_changed"; detail: string; stored?: string; outstanding?: string; period?: { period_start: string; period_end: string; date: string } }
export type RevalidateExtra = { tenant_id: string; type: string; event_id: string; payload: any }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const CREDIT_TYPES = ["order.cancelled", "order.returned", "payment.refunded"]
const sameLines = (a: any[], b: any[]) => a.length === b.length && a.every((l, i) => l.sku === b[i].sku && l.rate === b[i].rate && l.taxable_amount === b[i].taxable_amount && l.tax_amount === b[i].tax_amount)

export async function revalidateForRelease(c: any, tenantId: string, event: any, extras: RevalidateExtra[] = []): Promise<RevalidateBlock | null> {
  if (!event || typeof event !== "object") return null
  const period = await filedPeriodOf(c, tenantId, event.type, event)
  if (period) return { reason: "closed_period", detail: `closed_period:${period.period_start}..${period.period_end}`, period }
  if (!CREDIT_TYPES.includes(event.type) || typeof event.order_id !== "string") return null
  // A refund that only pays a return's or cancellation's credit note (no invoice_ref) credits nothing by itself.
  if (event.type === "payment.refunded" && event.invoice_ref === undefined) return null

  const { rows: inv } = await pg(c).raw(`select status from foulad_erp_outbox where tenant_id = ? and event_id = ? and deleted_at is null limit 1`, [tenantId, invoicedEventId(event.order_id)])
  if (!inv?.[0] || ["failed_permanent", "skipped"].includes(inv[0].status)) return { reason: "invoice_missing", detail: "invoice_missing" }
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields: [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA], filters: { id: event.order_id } })
  if (!order) return { reason: "order_not_found", detail: "order_not_found" }

  const db = await priorCredits(c, tenantId, event.order_id, event.event_id)
  const seen = new Set<string>([...db.standalone.map((r: any) => r.event_id), ...db.returnRows.map((r: any) => r.event_id)])
  const others = extras.filter((e) => e.tenant_id === tenantId && e.event_id !== event.event_id && e.payload?.order_id === event.order_id && !seen.has(e.event_id))
  const standalone = [...db.standalone, ...others.filter((e) => e.type === "payment.refunded" || (e.type === "order.cancelled" && e.payload.credit_amount !== undefined))]
  const returns: CreditLine[][] = [...db.returns, ...others.filter((e) => e.type === "order.returned").map((e) => (e.payload.lines ?? []) as CreditLine[])]
  const refundedSoFar = standalone.reduce((s: string, r: any) => addMoney(s, r.type === "order.cancelled" ? r.payload.credit_amount : r.payload.amount), "0.000")
  const base = creditWithinInvoice(order, DELIVERY_SKU, { standaloneRefunded: refundedSoFar, earlierReturns: returns, thisReturn: [] })
  const outstanding = compareMoney(base.invoiced, base.credited) > 0 ? subMoney(base.invoiced, base.credited) : "0.000"

  if (event.type === "order.returned") {
    const stored = returnedValue(order, event.lines ?? [], DELIVERY_SKU)
    return compareMoney(stored, outstanding) > 0 ? { reason: "credit_exceeds_outstanding", detail: `credit_exceeds_outstanding:${stored}>${outstanding}`, stored, outstanding } : null
  }
  if (event.type === "payment.refunded") {
    const stored = addMoney("0.000", event.amount)
    return compareMoney(stored, outstanding) > 0 ? { reason: "credit_exceeds_outstanding", detail: `credit_exceeds_outstanding:${stored}>${outstanding}`, stored, outstanding } : null
  }
  // order.cancelled: the remaining correction now (same function and inputs as when the event was built).
  const fresh = remainingCancelCorrection(order, DELIVERY_SKU, { standaloneTaxLines: standalone.filter((r: any) => r.type === "payment.refunded").map((r: any) => r.payload.tax_lines ?? []), returns })
  const live = fresh.kind === "none" ? "0.000" : fresh.kind === "partial" ? fresh.credit_amount : base.invoiced
  const stored = event.credit_amount !== undefined ? addMoney("0.000", event.credit_amount) : base.invoiced   // a plain cancellation credits the whole invoice
  // Money check first (independent of tax lines: a refund without tax data still used part of the invoice), then the exact remaining correction.
  if (compareMoney(stored, outstanding) > 0) return { reason: "credit_exceeds_outstanding", detail: `credit_exceeds_outstanding:${stored}>${outstanding}`, stored, outstanding }
  if (compareMoney(stored, live) > 0) return { reason: "credit_exceeds_outstanding", detail: `credit_exceeds_outstanding:${stored}>${live}`, stored, outstanding: live }
  if (event.credit_amount !== undefined && (compareMoney(stored, live) !== 0 || (fresh.kind === "partial" && !sameLines(event.tax_lines ?? [], fresh.tax_lines)))) return { reason: "amount_changed", detail: `amount_changed:${stored}!=${live}`, stored, outstanding: live }
  return null
}
