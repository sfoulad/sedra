import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { invoicedEventId } from "./events"
import { exactFils, invoiceBasis, type PriorCredit, type RecordedInvoice, type RefundContext } from "./refund-basis"
import { erpEligible, erpSyncEnabled } from "./outbox"

/**
 * Database side of the refund basis (refund-basis.ts is the pure side): what the stored `order.invoiced` row recorded, what earlier refunds,
 * returns and a cancellation already credited, and the money-side cap that keeps a refund inside the invoice. Tenant scoped on every query.
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/** The Medusa refund that is a reversal of a mistaken offline receipt (payment.reversed, not a refund). */
export const notAReversalRefund = (a: string) => `coalesce(${a}.note, '') not like 'Reversal of payrec\\_%' and not exists (select 1 from foulad_payment_record pr where pr.medusa_refund_id = ${a}.id and pr.kind = 'reversal' and pr.deleted_at is null)`

/**
 * The recorded invoice of an order: `seen` is whether any outbox row of the invoice exists (a refund waits for it), `invoice` the recorded lines and totals
 * when the row is posted and carries its body (a held, skipped or dead-lettered invoice records none).
 */
export async function recordedInvoiceOf(c: any, tenantId: string, invoiceEventId: string): Promise<{ seen: boolean; invoice: RecordedInvoice | null }> {
  const { rows } = await pg(c).raw(
    `select status, payload->'lines' as lines, meta->'core'->>'item_tax_total' as item_tax_total, meta->'core'->>'shipping_tax_total' as shipping_tax_total, meta->'core'->>'expected_invoice_total' as expected_invoice_total
       from foulad_erp_outbox where deleted_at is null and tenant_id = ? and event_id = ? and type = 'order.invoiced' limit 1`, [tenantId, invoiceEventId])
  const r = rows[0]
  if (!r) return { seen: false, invoice: null }
  if (["held", "skipped", "failed_permanent"].includes(r.status) || !Array.isArray(r.lines) || !r.lines.length) return { seen: true, invoice: null }
  return { seen: true, invoice: { lines: r.lines, item_tax_total: r.item_tax_total ?? undefined, shipping_tax_total: r.shipping_tax_total ?? undefined, expected_invoice_total: r.expected_invoice_total ?? undefined } }
}

/**
 * What already credited the invoice of an order, from Core's own outbox: refunds that carried tax_lines (their split, exactly), refunds held
 * with no split (`priorUnsplit`: a person decides), earlier returns and a cancellation. A refund row is found through the Medusa refund it
 * came from (a held row keeps no order id), so a held refund is never invisible. Dead letters and skipped rows credited nothing.
 */
export async function refundContextOf(c: any, tenantId: string, orderId: string, excludeEventId: string): Promise<RefundContext> {
  const refunds = await pg(c).raw(
    `select o.payload as payload from foulad_erp_outbox o
       join refund r on r.id = o.source_id and r.deleted_at is null
       join payment p on p.id = r.payment_id
       join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null
      where o.deleted_at is null and o.tenant_id = ? and o.type = 'payment.refunded' and opc.order_id = ? and o.event_id <> ? and o.status not in ('failed_permanent', 'skipped')
        and (jsonb_exists(o.payload, 'invoice_ref') or jsonb_exists(o.payload, 'held'))`, [tenantId, orderId, excludeEventId])
  const priors: PriorCredit[] = []
  let priorUnsplit = false
  let amountOnlyFils = 0
  for (const { payload } of refunds.rows) {
    if (!Array.isArray(payload?.tax_lines)) { priorUnsplit = true; continue }
    if (payload.tax_lines.length === 0) {   // an explicit empty split (invoice without tax data): only the amount is known
      const a = exactFils(payload.amount)
      if (a === null || a <= 0) priorUnsplit = true; else amountOnlyFils += a
      continue
    }
    for (const l of payload.tax_lines) {
      const net = exactFils(l?.taxable_amount), tax = exactFils(l?.tax_amount)
      if (net === null || tax === null || typeof l?.sku !== "string" || typeof l?.rate !== "string") { priorUnsplit = true; continue }
      priors.push({ sku: l.sku, rate: l.rate, net, tax })
    }
  }
  const others = await pg(c).raw(
    `select type, payload from foulad_erp_outbox where deleted_at is null and tenant_id = ? and payload->>'order_id' = ? and event_id <> ? and type in ('order.returned', 'order.cancelled') and status not in ('failed_permanent', 'skipped')`, [tenantId, orderId, excludeEventId])
  return {
    priors, priorUnsplit, amountOnlyFils,
    returns: others.rows.filter((r: any) => r.type === "order.returned").map((r: any) => (r.payload?.lines ?? []).map((l: any) => ({ sku: String(l.sku), qty: Number(l.qty) }))),
    cancelled: others.rows.some((r: any) => r.type === "order.cancelled"),
  }
}

/** The gross of the invoice the ledger holds for the order, in fils, exactly; null when no invoice is recorded or its total is not exact. */
async function recordedGrossOf(c: any, tenantId: string, orderId: string): Promise<number | null> {
  const { invoice: inv } = await recordedInvoiceOf(c, tenantId, invoicedEventId(orderId))
  if (!inv) return null
  const basis = invoiceBasis(inv, null)
  // A classless invoice needs the order's tax lines to be placed; its gross is still known exactly from the recorded totals.
  return basis.ok ? basis.gross : exactFils(inv.expected_invoice_total)
}

const trimZeros = (s: string) => s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")

/**
 * The cap of a PLAIN refund (one that pays a return's, a cancellation's or an amount-aware cancellation's credit note, so it carries no invoice_ref and
 * no tax split): the money paid back on the order, across every payment, can never exceed the invoice the ledger holds. true = this refund would take the
 * total above it, so the caller HOLDS it (held_refund_exceeds_invoice), exactly like a standalone refund above what remains.
 * What counts against this refund: every other refund of the order that was created before it, and every refund that already has a live outbox row
 * (pending, held for another reason, sent, applied), whenever it was created; never a refund whose own row is held_refund_exceeds_invoice (it credits
 * nothing), a dead letter or a skipped row. So two refunds that together pass the invoice never both stand, whichever is emitted first. With no recorded
 * invoice (or an inexact figure) there is no cap to apply here and the refund is built as it always was. An inexact refund amount cannot be verified and is held.
 */
export async function plainRefundExceedsInvoice(c: any, tenantId: string, orderId: string, refund: { id: string; amount: unknown }): Promise<boolean> {
  const gross = await recordedGrossOf(c, tenantId, orderId)
  if (gross === null) return false
  const now = exactFils(typeof refund.amount === "number" ? refund.amount : trimZeros(String(refund.amount)))
  if (now === null) return true
  const { rows } = await pg(c).raw(
    `select coalesce(sum(r.amount), 0)::text as total from refund r join payment p on p.id = r.payment_id
       join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null
       left join foulad_erp_outbox o on o.deleted_at is null and o.tenant_id = ? and o.type = 'payment.refunded' and o.source_id = r.id
      where opc.order_id = ? and r.id <> ? and r.deleted_at is null and r.status <> 'failed' and ${notAReversalRefund("r")}
        and not coalesce(o.status = 'held' and o.last_error_reason = 'held_refund_exceeds_invoice', false)
        and ((r.created_at, r.id) < (select r2.created_at, r2.id from refund r2 where r2.id = ?) or (o.id is not null and o.status not in ('failed_permanent', 'skipped')))`, [tenantId, orderId, refund.id, refund.id])
  const already = exactFils(trimZeros(String(rows[0]?.total ?? "0")))
  if (already === null) return true
  return already + now > gross
}

/**
 * The money side of the refund basis (owner decision 2026-12-22): every refund of an order, summed across all of its payments, can never exceed
 * the invoice the ledger holds, so a customer is never paid back money the ERP would refuse to credit (permanent 422 refund_exceeds_invoice).
 * Only for a tenant with ERP sync on and a POSTED invoice row for the order; otherwise it does nothing. The refunds already made are read from
 * Medusa's refund table (the money that left), not from the outbox (which a subscriber fills a moment later). `replayKey` leaves out the refund
 * being replayed under the same idempotency key. A refund above the cap is refused with reason `refund_exceeds_invoice`; the difference is for a person.
 */
export async function assertRefundWithinInvoice(c: any, tenantId: string, orderId: string, amount: unknown, opts: { replayKey?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = opts.env ?? process.env
  if (!erpSyncEnabled(env)) return
  if (!(await erpEligible(c, tenantId, env)).ok) return
  const gross = await recordedGrossOf(c, tenantId, orderId)
  if (gross === null) return
  const now = exactFils(typeof amount === "number" ? amount : String(amount))
  if (now === null) throw new FouladError("conflict", "The refund amount is not an exact amount", { reason: "refund_exceeds_invoice" })
  const { rows } = await pg(c).raw(
    `select coalesce(sum(r.amount), 0)::text as total from refund r join payment p on p.id = r.payment_id
       join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null
      where opc.order_id = ? and r.deleted_at is null and r.status <> 'failed' and ${notAReversalRefund("r")} and (? = '' or coalesce(r.idempotency_key, '') <> ?)`, [orderId, opts.replayKey ?? "", opts.replayKey ?? ""])
  const already = exactFils(String(rows[0]?.total ?? "0").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""))
  if (already === null) throw new FouladError("conflict", "The refunds already made are not an exact amount", { reason: "refund_exceeds_invoice" })
  if (already + now > gross) throw new FouladError("conflict", "The refund is more than what is left of the invoice in the books; a person decides the difference", { reason: "refund_exceeds_invoice" })
}
