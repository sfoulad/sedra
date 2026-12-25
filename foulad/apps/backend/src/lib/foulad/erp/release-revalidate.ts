import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { addMoney, compareMoney, subMoney } from "../finance/money"
import { DELIVERY_SKU, ORDER_FIELDS, REFUND_TAX_ORDER_FIELDS_EXTRA, invoicedEventId } from "./events"
import { creditWithinInvoice, returnedValue, type CreditLine } from "./external-refund-event"
import { remainingCancelCorrection } from "./cancel-correction"
import { priorCredits } from "./credit-state"
import { filedPeriodOf } from "./outbox"
import { cancelCap, returnCredit } from "./return-cap"

/**
 * Release-time revalidation of a held financial event. The release planner of #400 (planRelease) calls it for every row
 * that already passed rowRefusal, the contract check and the dependency check, in release order, in the preview, in the verification
 * and again under the FOR UPDATE row locks of the handler (the same transaction `trx` is used for the reads below).
 *
 * A held event was built when the fact happened; by the time the ERP confirms its contract, other credits may have been recorded against
 * the same invoice, the order may have changed, or the VAT period of its date may have been filed. This re-reads the CURRENT state (live
 * database reads, never the stored amount as the source of truth) and answers whether the stored event is still valid to send. It only
 * reads: the stored payload, depends_on, event_id, status and reason are never modified, a blocked row stays exactly as stored, and
 * the caller only reports it (and binds the verdict into the approval digest).
 *
 * Block reasons:
 *  - closed_period              the event's posting date falls in a filed (vat.period_closed) period of the tenant (same check as at enqueue time);
 *  - invoice_missing            a credit-bearing event (cancellation, return, refund) whose order invoice is not a live outbox row of the tenant;
 *  - order_not_found            the order cannot be read any more, or does not belong to the tenant;
 *  - credit_exceeds_outstanding the stored credit is more than what is still creditable on the invoice now;
 *  - amount_changed             a partial cancellation whose stored credit_amount / tax_lines no longer equal the remaining correction now
 *                               (for example an earlier credit was dead-lettered, or the order's invoiced lines changed).
 *
 * Credits of the same release set are rows still `held` in the database, so the credit read counts them, except those created AFTER the row
 * being judged (`after`): held credits of one order are judged in creation order, so of two held credits that together exceed the invoice
 * the earlier one is valid and the later one is blocked. The rule uses only stored rows, so the preview and the handler agree whatever ids are bound.
 */
export type RevalidateReason = "closed_period" | "invoice_missing" | "order_not_found" | "credit_exceeds_outstanding" | "amount_changed"
export type RevalidateVerdict = { ok: boolean; reason?: RevalidateReason; detail: string; stored?: string; outstanding?: string; period?: { period_start: string; period_end: string; date: string } }
export type RevalidateOptions = { /** The handler's transaction: every database read of the revalidation goes through it. */ trx?: any; ignore?: string[]; /** The stored row being judged: held credits created after it are not its prior credits (see priorCredits). */ after?: { created_at: Date | string; id: string }; /** A return held as over the invoice (return-cap.ts): judged on the same basis that held it. */ postedBasis?: boolean }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const CREDIT_TYPES = ["order.cancelled", "order.returned", "payment.refunded"]
const sameLines = (a: any[], b: any[]) => a.length === b.length && a.every((l, i) => l.sku === b[i].sku && l.rate === b[i].rate && l.taxable_amount === b[i].taxable_amount && l.tax_amount === b[i].tax_amount)
const ok = (detail: string, extra: Partial<RevalidateVerdict> = {}): RevalidateVerdict => ({ ok: true, detail, ...extra })
const exceeds = (stored: string, outstanding: string): RevalidateVerdict => ({ ok: false, reason: "credit_exceeds_outstanding", detail: `credit_exceeds_outstanding:${stored}>${outstanding}`, stored, outstanding })

export async function revalidateForRelease(c: any, tenantId: string, event: any, opts: RevalidateOptions = {}): Promise<RevalidateVerdict> {
  if (!event || typeof event !== "object") return ok("no_event")
  const db = opts.trx ?? pg(c)
  const period = await filedPeriodOf(c, tenantId, event.type, event, db)
  if (period) return { ok: false, reason: "closed_period", detail: `closed_period:${period.period_start}..${period.period_end}`, period }
  if (!CREDIT_TYPES.includes(event.type) || typeof event.order_id !== "string") return ok("no_credit")
  // A refund that only pays a return's or cancellation's credit note (no invoice_ref) credits nothing by itself.
  if (event.type === "payment.refunded" && event.invoice_ref === undefined) return ok("no_credit")

  const { rows: inv } = await db.raw(`select status from foulad_erp_outbox where tenant_id = ? and event_id = ? and deleted_at is null limit 1`, [tenantId, invoicedEventId(event.order_id)])
  if (!inv?.[0] || ["failed_permanent", "skipped"].includes(inv[0].status)) return { ok: false, reason: "invoice_missing", detail: "invoice_missing" }
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields: [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA], filters: { id: event.order_id } })
  // Tenant: the invoice row above is looked up by (tenant, event id), so an order of another tenant has no invoice row here and was refused already.
  if (!order) return { ok: false, reason: "order_not_found", detail: "order_not_found" }

  if (event.type === "order.returned" && opts.postedBasis) {
    const { posted, credited, mine } = await returnCredit(c, tenantId, event.order_id, event.lines ?? [], [event.event_id, ...(opts.ignore ?? [])], opts.trx, opts.after)
    const left = compareMoney(posted, credited) > 0 ? subMoney(posted, credited) : "0.000"
    return compareMoney(mine, left) > 0 ? exceeds(mine, left) : ok("within_outstanding", { stored: mine, outstanding: left })
  }

  const prior = await priorCredits(c, tenantId, event.order_id, [event.event_id, ...(opts.ignore ?? [])], opts.trx, opts.after)
  const standalone = prior.standalone
  const returns: CreditLine[][] = prior.returns
  const refundedSoFar = standalone.reduce((s: string, r: any) => addMoney(s, r.type === "order.cancelled" ? r.payload.credit_amount : r.payload.amount), "0.000")
  const base = creditWithinInvoice(order, DELIVERY_SKU, { standaloneRefunded: refundedSoFar, earlierReturns: returns, thisReturn: [] })
  const outstanding = compareMoney(base.invoiced, base.credited) > 0 ? subMoney(base.invoiced, base.credited) : "0.000"

  if (event.type === "order.returned") {
    const stored = returnedValue(order, event.lines ?? [], DELIVERY_SKU)
    return compareMoney(stored, outstanding) > 0 ? exceeds(stored, outstanding) : ok("within_outstanding", { stored, outstanding })
  }
  if (event.type === "payment.refunded") {
    const stored = addMoney("0.000", event.amount)
    return compareMoney(stored, outstanding) > 0 ? exceeds(stored, outstanding) : ok("within_outstanding", { stored, outstanding })
  }
  // order.cancelled: the remaining correction now (same function and inputs as when the event was built).
  const fresh = remainingCancelCorrection(order, DELIVERY_SKU, { standaloneTaxLines: standalone.filter((r: any) => r.type === "payment.refunded").map((r: any) => r.payload.tax_lines ?? []), returns, cap: await cancelCap(c, tenantId, event.order_id, [event.event_id, ...(opts.ignore ?? [])], opts.trx, opts.after) })
  const live = fresh.kind === "none" ? "0.000" : fresh.kind === "partial" ? fresh.credit_amount : base.invoiced
  const stored = event.credit_amount !== undefined ? addMoney("0.000", event.credit_amount) : base.invoiced   // a plain cancellation credits the whole invoice
  // Money check first (independent of tax lines: a refund without tax data still used part of the invoice), then the exact remaining correction.
  if (compareMoney(stored, outstanding) > 0) return exceeds(stored, outstanding)
  if (fresh.kind === "unplaced") return { ok: false, reason: "amount_changed", detail: "credit_unplaced", stored, outstanding }   // a prior refund without a tax split: the remainder cannot be verified exactly
  if (compareMoney(stored, live) > 0) return exceeds(stored, live)
  if (event.credit_amount !== undefined && (compareMoney(stored, live) !== 0 || (fresh.kind === "partial" && !sameLines(event.tax_lines ?? [], fresh.tax_lines)))) return { ok: false, reason: "amount_changed", detail: `amount_changed:${stored}!=${live}`, stored, outstanding: live }
  return ok("within_outstanding", { stored, outstanding })
}
