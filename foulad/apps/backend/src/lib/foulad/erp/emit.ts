import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { HELD_SETTLEMENT_WIRE, buildChargebackResolvedEvent, buildSettledWithDetail } from "./settlement-event"
import { TenantScope } from "../scope"
import { HELD_CANCEL_UNCREDITED, HELD_CREDIT_EXCEEDS, cancelCap, invoicedTotalOf, returnCredit } from "./return-cap"
import { confirmedReturnItems, nextReturnEventId, returnCoverage, uncoveredLines, type ReturnLine } from "./return-receipt"
import { vatRegistrationOf } from "../vat"
import {
  DELIVERY_SKU, ORDER_FIELDS, PAYMENT_FIELDS, REFUND_TAX_ORDER_FIELDS_EXTRA, buildCancelledEvent, buildCapturedEvent, buildChargebackEvent, buildDepositEvent, depositProviderEnabled, buildInvoicedEvent, buildRefundedEvent, buildReturnedEvent, buildReversedEvent, buildSettledEvent,
  advanceEventId, cancelledEventId, captureEventId, capturedEventId, capturesOf, depositEventId, invoicedEventId, refundedEventId, returnedEventId, reversedEventId, localDate, type Built, type OriginalInvoice,
} from "./events"
import { HELD_INVOICE_AMENDED, HELD_INVOICE_UNVERIFIED, HELD_NOT_DEPLOYED, HELD_REFUND_CREDIT_FAULT, creditWithinInvoice, invoiceBasisTotal, invoiceMatchesOrder, standaloneRefundEnabled } from "./external-refund-event"
import { CANCEL_AMOUNT_WIRE_CONFIRMED, HELD_CANCEL_AMOUNT, HELD_CANCEL_UNPLACED, remainingCancelCorrection, type CancelCorrection } from "./cancel-correction"
import { externalRefundOfMedusaRefund } from "../external-refunds"
import { addMoney, compareMoney, sumMoney, subMoney } from "../finance/money"
import { LINE_TAX_ORDER_FIELDS_EXTRA, isTaxHoldReason, lineTaxClassEnabled } from "./line-tax-treatment"
import { ensureOrderMaster, foreignProductsOf } from "./master"
import { actorFrom, enqueueErpEvent, findByEventId, isReleasableHold, isUnbuilt, erpEligible, erpSyncEnabled, type ErpActor, type PreLedgerMovement, auditHeldUncredited } from "./outbox"
import { settleDeterministic, type EnqueueSettled as EnqueueResult } from "./enqueue-settle"
import { booksStartFor, ensureErpBusiness, placedBeforeBooks } from "./business"
import { withOrderCreditLock } from "../order-credit-lock"

/**
 * Emitters called by the subscribers right after the commerce event, and by the catch-up sweep (ADR 0021). The tenant is
 * always derived from server data (the order's sales channel, the booking's tenant), never from client input. Every
 * emitter is idempotent: the event id comes from the source record, so a second call for the same fact returns the existing
 * outbox row. Logs carry ids and reason codes only.
 *
 * Order of facts in ERP: customer and items, then the invoice, then payment / credit note, then refund. The outbox
 * enforces it with `depends_on` (the credit note and refund of one order also wait on each other, see outbox.ts).
 *
 * Pre-ledger rule (no history is replayed): the books of a business start when its ledger is requested
 * (foulad_erp_business.books_start_at). A fact that belongs to an order placed BEFORE that moment (its invoice, payment, credit
 * note, refund, chargeback; a deposit captured before it) is never sent: it is recorded as a `skipped` outbox row with reason
 * `pre_ledger` (one row per fact, audited, counted in accounting.sync_status). Without that, a payment or refund of an old
 * order would wait forever for an invoice that is not in the ledger, or post a wrong entry. An opening-balance import is out of
 * scope (docs/contracts/accounting-setup.md).
 */
const log = (c: any) => c.resolve("logger")
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/**
 * The refund row that reversePayment writes for a reversal carries the note `Reversal of <record id>: <reason>` from the same
 * insert (the payment record of the reversal is written a moment later, so the note is the only marker that exists when the
 * refund event fires). A reversal is not a refund: it becomes payment.reversed (emitPaymentReversed) and never payment.refunded.
 * `refund` is the Medusa table; the marker is also what the catch-up sweep excludes.
 */
export const REVERSAL_NOTE_PREFIX = "Reversal of "
export const notAReversalRefund = (a: string) => `coalesce(${a}.note, '') not like 'Reversal of payrec\\_%' and not exists (select 1 from foulad_payment_record pr where pr.medusa_refund_id = ${a}.id and pr.kind = 'reversal' and pr.deleted_at is null)`

/** A refund waits this long so the credit note that must precede it (same Medusa workflow) is enqueued first. */
export const REFUND_SETTLE_MS = 90_000

type Gate = { tenantId: string; tenant: any }

async function orderOf(c: any, orderId: string, fields = ORDER_FIELDS) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields, filters: { id: orderId } })
  return order ?? null
}

async function gateFor(c: any, order: any, env: NodeJS.ProcessEnv): Promise<Gate | { status: "skipped"; reason: string }> {
  if (!order?.sales_channel_id) return { status: "skipped", reason: "order_not_found" }
  const tenantId = await TenantScope.tenantOfSalesChannel(c, order.sales_channel_id)
  if (!tenantId) return { status: "skipped", reason: "no_tenant" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  return { tenantId, tenant: gate.tenant }
}
const isGate = (g: any): g is Gate => !!g && typeof g.tenantId === "string"

async function enqueueBuilt<T extends { event_id: string; type: string }>(
  c: any, gate: Gate, built: Built<T, any>, type: any, sourceId: string, actor: ErpActor, env: NodeJS.ProcessEnv, extra: { dependsOn?: string[]; notBefore?: Date; fallbackEventId?: string; preLedger?: boolean; booksStartAt?: Date | null; movement?: PreLedgerMovement; hold?: string; heldRow?: string; heldKeepEvent?: boolean; returnLines?: ReturnLine[]; capped?: string; recredits?: string[] } = {},
): Promise<EnqueueResult> {
  const eventId = built.ok ? built.event.event_id : extra.fallbackEventId ?? fallbackId(type, sourceId)
  const r = settleDeterministic(c, await enqueueErpEvent(c, {
    tenantId: gate.tenantId, type, eventId, sourceId, event: built.ok && (!extra.heldRow || extra.heldKeepEvent) ? (built.event as any) : null, failure: built.ok ? undefined : built.reason, actor,
    meta: extra.returnLines ? { return_lines: extra.returnLines, ...(extra.recredits?.length ? { recredits: extra.recredits } : {}) } : built.ok && built.core ? { core: built.core } : null, dependsOn: extra.dependsOn, notBefore: extra.notBefore, preLedger: extra.preLedger, booksStartAt: extra.booksStartAt, movement: extra.movement, hold: extra.hold, heldRow: extra.heldRow, capped: extra.capped,
  }, env), `emit ${type}`)
  if (r.status === "created") log(c).info(`[erp] outbox ${r.row.event_id} ${r.row.status}`)
  return r
}

const dateOf = (v: unknown): Date | null => {
  if (!v) return null
  const d = new Date(v as any)
  return Number.isNaN(d.getTime()) ? null : d
}
/** A money movement dated on or after the start of the books (it happened inside the books period). */
const inBooks = (biz: any, at: unknown) => !!biz?.books_start_at && !!dateOf(at) && !placedBeforeBooks(biz, at as any)
const ORDER_CUSTOMER_FIELDS = ["id", "sales_channel_id", "created_at", "customer_id", "customer.first_name", "customer.last_name"]

/**
 * A capture after the books started on an order placed before them: deposit.received without an order (an unallocated
 * customer receipt), under its own id `pay_<payment>:advance:<capture>`. Bank (or clearing) and the customer's advance are
 * right at once; the advance is allocated to the order's receivable when its opening balance is imported (out of scope).
 */
async function enqueueAdvance(c: any, g: Gate, payment: any, order: any, cap: { id: string; amount: unknown; created_at?: unknown }, actor: ErpActor, env: NodeJS.ProcessEnv): Promise<EnqueueResult> {
  const name = [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(" ") || null
  const single = cap.amount === null ? payment : { ...payment, captures: [{ amount: cap.amount, created_at: cap.created_at }], captured_at: cap.created_at ?? payment.captured_at }
  const built = buildDepositEvent(single, { customer_id: order.customer_id ?? null, customer_name: name }, { timeZone: g.tenant.timezone, withProvider: depositProviderEnabled(env) })
  const eventId = advanceEventId(payment.id, cap.id)
  const ev = built.ok ? { ...built, event: { ...built.event, event_id: eventId } } : built
  return enqueueBuilt(c, g, ev as any, "deposit.received", payment.id, actor, env, { fallbackEventId: eventId })
}

/** The id of an event that could not be built (a dead letter row still needs the deterministic id of its source). */
function fallbackId(type: string, sourceId: string) {
  switch (type) {
    case "order.invoiced": return invoicedEventId(sourceId)
    case "payment.captured": return capturedEventId(sourceId)
    case "order.cancelled": return cancelledEventId(sourceId)
    case "order.returned": return returnedEventId(sourceId)
    case "payment.refunded": return refundedEventId(sourceId)
    case "payment.reversed": return reversedEventId(sourceId)
    case "deposit.received": return depositEventId(sourceId)
    default: return `${type.replace(/\W/g, "_")}_${sourceId}:unbuildable`.slice(0, 96)
  }
}

/** order.invoiced for an order placed or completed (ERP facts: customer, items and delivery item first). */
export async function emitOrderInvoiced(c: any, orderId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const lineTaxClass = lineTaxClassEnabled(env)
  const order = await orderOf(c, orderId, lineTaxClass ? [...ORDER_FIELDS, ...LINE_TAX_ORDER_FIELDS_EXTRA] : ORDER_FIELDS)
  const g = await gateFor(c, order, env)
  if (!isGate(g)) return g
  // An invoice is the first fact of a ledger it requests: the books start at the order itself, so this order is inside them.
  const biz = await ensureErpBusiness(c, g.tenantId, { booksStartAt: booksStartFor(order.created_at) })
  const pre = placedBeforeBooks(biz, order.created_at)
  const built = buildInvoicedEvent(order, { timeZone: g.tenant.timezone, vatRegistered: vatRegistrationOf(g.tenant).registered, lineTaxClass })
  if (pre) return enqueueBuilt(c, g, built, "order.invoiced", order.id, actorFrom(order.metadata?.created_by, correlationId ?? order.id), env, { preLedger: true })
  // An order with an item of another business (marketplace) cannot be posted to one ledger: kept as a dead letter with the
  // reason, never touching the vendor's outbox (ensureOrderMaster would otherwise emit the vendor's items for the vendor).
  if (built.ok && (await foreignProductsOf(c, g.tenantId, order)).length) {
    return enqueueBuilt(c, g, { ok: false, reason: "marketplace_unsupported" }, "order.invoiced", order.id, actorFrom(order.metadata?.created_by, correlationId ?? order.id), env)
  }
  // A tax-treatment hold (flag SEDRA_ERP_LINE_TAX_CLASS only) is a `held` row with its reason, never a dead letter: nothing is sent, a person decides.
  const heldRow = !built.ok && isTaxHoldReason(built.reason) ? built.reason : undefined
  const dependsOn = built.ok ? await ensureOrderMaster(c, g.tenantId, order, env) : []
  return enqueueBuilt(c, g, built, "order.invoiced", order.id, actorFrom(order.metadata?.created_by, correlationId ?? order.id), env, { dependsOn, ...(heldRow ? { heldRow } : {}) })
}

async function orderOfPayment(c: any, payment: any): Promise<string | null> {
  const { rows } = await pg(c).raw(`select order_id from order_payment_collection where payment_collection_id = ? and deleted_at is null limit 1`, [payment.payment_collection_id])
  return rows[0]?.order_id ?? null
}

async function offlineMethodOf(c: any, paymentId: string): Promise<string | null> {
  const { rows } = await pg(c).raw(`select method from foulad_payment_record where medusa_payment_id = ? and kind = 'payment' and deleted_at is null limit 1`, [paymentId])
  return rows[0]?.method ?? null
}

/**
 * payment.captured for a payment of an order (after its invoice). A captured payment of a booking becomes deposit.received
 * (a customer advance: a booking has no invoice). A collection with neither is not a ledger fact.
 */
export async function emitPaymentCaptured(c: any, paymentId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult[]> {
  if (!erpSyncEnabled(env)) return [{ status: "skipped", reason: "disabled" }]
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [payment] } = await query.graph({ entity: "payment", fields: PAYMENT_FIELDS, filters: { id: paymentId } })
  if (!payment?.payment_collection_id) return [{ status: "skipped", reason: "payment_not_found" }]
  const capturedBy = (payment.captures ?? []).map((x: any) => x.created_by).filter(Boolean).pop()
  const actor = actorFrom(capturedBy, correlationId ?? payment.id)
  const orderId = await orderOfPayment(c, payment)
  if (!orderId) return [await emitBookingDeposit(c, payment, actor, env)]
  const order = await orderOf(c, orderId, ORDER_CUSTOMER_FIELDS)
  const g = await gateFor(c, order, env)
  if (!isGate(g)) return [g]
  // Whichever fact of the order comes first (payment before invoice, or both at once) puts the order inside the books.
  const biz = await ensureErpBusiness(c, g.tenantId, { booksStartAt: booksStartFor(order.created_at) })
  const pre = placedBeforeBooks(biz, order.created_at)
  const offline = await offlineMethodOf(c, payment.id)
  // One event per capture: a later (partial) capture of the same payment is its own fact and is posted too. A payment with
  // no capture rows keeps the single event of its amount. A row emitted before per-capture ids carried the capture sum at
  // that time: captures up to that sum are already posted under it, so they are not posted again.
  const caps = capturesOf(payment)
  if (!caps.length) {
    if (pre && inBooks(biz, payment.captured_at ?? payment.created_at)) return [await enqueueAdvance(c, g, payment, order, { id: "payment", amount: null, created_at: payment.captured_at ?? payment.created_at }, actor, env)]
    const built = buildCapturedEvent(payment, order.id, { timeZone: g.tenant.timezone, offlineMethod: offline })
    return [await enqueueBuilt(c, g, built, "payment.captured", payment.id, actor, env, { dependsOn: [invoicedEventId(order.id)], preLedger: pre })]
  }
  const legacy = await findByEventId(c, capturedEventId(payment.id))
  let covered = legacy?.payload?.amount !== undefined ? Number(legacy.payload.amount) : 0
  const out: EnqueueResult[] = []
  for (const [i, cap] of caps.entries()) {
    const ref = { id: String(cap.id ?? i), amount: cap.amount, created_at: cap.created_at, first: i === 0 }
    // Money received after the books started for an order placed before: posted as an unallocated customer receipt (advance),
    // so the bank and the customer's balance are right; it is allocated when the opening balance of that order is imported.
    if (pre && inBooks(biz, cap.created_at)) { out.push(await enqueueAdvance(c, g, payment, order, ref, actor, env)); continue }
    if (i > 0 && covered > 0 && covered + 1e-9 >= caps.slice(0, i + 1).reduce((s: number, x: any) => s + Number(x.amount ?? 0), 0)) continue
    const built = buildCapturedEvent(payment, order.id, { timeZone: g.tenant.timezone, offlineMethod: offline, capture: ref })
    out.push(await enqueueBuilt(c, g, built, "payment.captured", payment.id, actor, env, { dependsOn: [invoicedEventId(order.id)], fallbackEventId: captureEventId(payment.id, ref.id, ref.first), preLedger: pre }))
  }
  return out
}

async function emitBookingDeposit(c: any, payment: any, actor: ErpActor, env: NodeJS.ProcessEnv): Promise<EnqueueResult> {
  const { rows } = await pg(c).raw(`select id, tenant_id, customer_id, guest from foulad_booking where payment_collection_id = ? and deleted_at is null limit 1`, [payment.payment_collection_id])
  const b = rows[0]
  if (!b) return { status: "skipped", reason: "no_order" }
  const gate = await erpEligible(c, b.tenant_id, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  const capturedAt = dateOf(payment.captured_at) ?? new Date()
  // A deposit is cash: a ledger it requests starts at the capture, so the deposit itself is inside the books.
  const biz = await ensureErpBusiness(c, b.tenant_id, { booksStartAt: booksStartFor(capturedAt) })
  // A deposit captured before the books started is not posted (pre_ledger), like the facts of an order placed before.
  const pre = placedBeforeBooks(biz, capturedAt)
  let name: string | null = null
  if (b.customer_id) {
    const query = c.resolve(ContainerRegistrationKeys.QUERY)
    const { data: [cu] } = await query.graph({ entity: "customer", fields: ["first_name", "last_name"], filters: { id: b.customer_id } })
    name = [cu?.first_name, cu?.last_name].filter(Boolean).join(" ") || null
  }
  const built = buildDepositEvent(payment, { id: b.id, customer_id: b.customer_id, customer_name: name }, { timeZone: gate.tenant.timezone, withProvider: depositProviderEnabled(env) })
  return enqueueBuilt(c, { tenantId: b.tenant_id, tenant: gate.tenant }, built, "deposit.received", payment.id, actor, env, { preLedger: pre })
}

/**
 * Standalone refunds already credited to the order's invoice, and the earlier returns, from Core's own outbox (never failed or skipped rows).
 * Used to hold a return or cancellation that would credit the invoice a second time (see creditWithinInvoice).
 */
export async function priorCredits(c: any, tenantId: string, orderId: string, excludeEventId: string | string[]) {
  const exclude = Array.isArray(excludeEventId) ? excludeEventId : [excludeEventId]
  const { rows } = await pg(c).raw(
    `select type, event_id, payload from foulad_erp_outbox where deleted_at is null and tenant_id = ? and payload->>'order_id' = ? and status not in ('failed_permanent', 'skipped') and event_id not in (${exclude.map(() => "?").join(", ")})
        and (type = 'order.returned' or (type = 'payment.refunded' and jsonb_exists(payload, 'invoice_ref')) or (type = 'order.cancelled' and jsonb_exists(payload, 'credit_amount')))`, [tenantId, orderId, ...exclude])
  return {
    // A cancellation with credit_amount is a money-only credit like a standalone refund.
    standalone: rows.filter((r: any) => r.type === "payment.refunded" || r.type === "order.cancelled"),
    returns: rows.filter((r: any) => r.type === "order.returned").map((r: any) => (r.payload.lines ?? []) as { sku: string; qty: number }[]),
  }
}

/** Exported for the integration spec: would this return (null: the rest of the invoice) credit the invoice beyond its total given every stored credit, a held amount cancellation included? */
export async function creditHeld(c: any, tenantId: string, order: any, thisReturn: { sku: string; qty: number }[] | null, excludeEventId: string | string[]): Promise<boolean> {
  const { posted, credited, mine } = await returnCredit(c, tenantId, order.id, thisReturn, excludeEventId)
  return compareMoney(sumMoney([credited, mine]), posted) > 0
}

/** What a cancellation still has to credit given every earlier standalone refund and return (see cancel-correction.ts). */
async function cancelCorrectionOf(c: any, tenantId: string, order: any): Promise<CancelCorrection> {
  const { standalone, returns } = await priorCredits(c, tenantId, order.id, cancelledEventId(order.id))
  const taxOrder = await orderOf(c, order.id, [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA])
  return remainingCancelCorrection(taxOrder, DELIVERY_SKU, { standaloneTaxLines: standalone.filter((r: any) => r.type === "payment.refunded").map((r: any) => r.payload.tax_lines ?? []), returns, cap: await cancelCap(c, tenantId, order.id, cancelledEventId(order.id)) })
}

/**
 * Every refund of the order that is bound for the ledger, across ALL its payments and every stored row (pending, held, sent or applied;
 * never a dead letter or a skipped row), except the event being built: refunds that carry invoice_ref (they issue their own credit) AND
 * plain refunds (they pay a return's or cancellation's credit note). This is the cumulative cap's input. Plain refunds must count: once any
 * credit note exists a refund is classified plain, and it would otherwise pass the invoice total unchecked.
 */
export async function priorCreditedRefunds(c: any, tenantId: string, orderId: string, excludeEventId: string): Promise<string> {
  const { rows } = await pg(c).raw(
    `select payload->>'amount' as amount from foulad_erp_outbox where deleted_at is null and tenant_id = ? and type = 'payment.refunded' and payload->>'order_id' = ?
        and status not in ('failed_permanent', 'skipped') and event_id <> ?`, [tenantId, orderId, excludeEventId])
  return rows.reduce((sum: string, r: any) => addMoney(sum, r.amount ?? 0), "0.000")
}

/**
 * Does the invoice that was posted for the order still match the order as it stands (not amended after invoicing)? true when no
 * invoice row exists yet (it will be built from the order as it is now, and the refund waits for it); null = an invoice row exists
 * but carries no total to compare with (cannot be verified).
 */
async function invoiceStillMatches(c: any, tenantId: string, order: any): Promise<boolean | null> {
  const { rows } = await pg(c).raw(`select meta->'core'->>'expected_invoice_total' as total from foulad_erp_outbox where deleted_at is null and tenant_id = ? and event_id = ? and status <> 'skipped' limit 1`, [tenantId, invoicedEventId(order.id)])
  if (!rows[0]) return true
  return invoiceMatchesOrder(order, DELIVERY_SKU, rows[0].total)
}

/**
 * The invoice a refund is split over (owner decision 2026-12-22: the original, not the order as it stands): the recorded order.invoiced
 * row, or, while no row exists, the invoice as it will be built (the refund waits for it). Undefined when the row records no usable
 * invoice (held, skipped, dead letter, no exact totals): the match check of invoiceStillMatches then decides, as before.
 */
async function originalInvoiceOf(c: any, tenantId: string, order: any, excludeEventId: string, timeZone: string, lineTaxClass: boolean): Promise<OriginalInvoice | undefined> {
  const { rows } = await pg(c).raw(`select status, payload->'lines' as lines, meta->'core' as core from foulad_erp_outbox where deleted_at is null and tenant_id = ? and event_id = ? limit 1`, [tenantId, invoicedEventId(order.id)])
  let row = rows[0]
  if (!row) {
    const built = buildInvoicedEvent(order, { timeZone, vatRegistered: true, lineTaxClass })
    if (!built.ok) return undefined
    row = { status: "pending", lines: built.event.lines, core: built.core }
  }
  const totals = ["item_tax_total", "shipping_tax_total", "expected_invoice_total"]
  if (["held", "skipped", "failed_permanent"].includes(row.status) || !row.lines?.length || totals.some((k) => typeof row.core?.[k] !== "number")) return undefined
  const { standalone } = await priorCredits(c, tenantId, order.id, excludeEventId)
  return { invoice: { ...row.core, lines: row.lines }, priorLines: standalone.filter((r: any) => r.type === "payment.refunded").map((r: any) => r.payload.tax_lines ?? []) }
}

/** order.cancelled: a full credit note after the invoice. */
export async function emitOrderCancelled(c: any, orderId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const order = await orderOf(c, orderId, ["id", "currency_code", "canceled_at", "created_at", "sales_channel_id", "metadata"])
  const g = await gateFor(c, order, env)
  if (!isGate(g)) return g
  const biz = await ensureErpBusiness(c, g.tenantId, { booksStartAt: booksStartFor(order.created_at) })
  const pre = placedBeforeBooks(biz, order.created_at)
  // The cancel-correction read (cancelCorrectionOf: earlier standalone refunds / returns, held amount cancels included), the decision and the
  // enqueue of the exact (possibly held) event run in ONE block under the order's credit lock (order-credit-lock.ts, #409): two credits of one
  // order cannot each read the other's absence. The cancellation credits only the remainder (money only; stock is the return's own path).
  return withOrderCreditLock(c, g.tenantId, order.id, async () => {
    const correction: CancelCorrection = pre ? { kind: "full" } : await cancelCorrectionOf(c, g.tenantId, order)
    // Part of the posted invoice that this cancellation does not credit (an order amended after invoicing): a held row with the figures and an
    // audit entry, for a person to settle. It carries no credit, is never sent or released. `cancelCredit` is what the cancellation row credits
    // ("0.000" when none can be built, and then the marker takes the cancellation's own event id).
    const markUncredited = async (eventId: string, cancelCredit: string) => {
      const cancelId = cancelledEventId(order.id)
      const { posted, credited } = await returnCredit(c, g.tenantId, order.id, [], cancelId)
      // Returns received but not yet emitted will still be credited: they are not part of the gap.
      const open = (await cancelCap(c, g.tenantId, order.id, cancelId)) ?? (compareMoney(posted, credited) > 0 ? subMoney(posted, credited) : "0.000")
      if (compareMoney(open, cancelCredit) <= 0) return
      const built = buildCancelledEvent(order, { timeZone: g.tenant.timezone })
      const core = { currency: "BHD", total: subMoney(open, cancelCredit), invoice_total: posted, credited, cancel_credit: cancelCredit }
      const r = await enqueueBuilt(c, g, built.ok ? { ...built, event: { ...built.event, event_id: eventId }, core } : built, "order.cancelled", order.id, actorFrom(order.metadata?.cancelled_by ?? order.metadata?.created_by, correlationId ?? order.id), env, { heldRow: HELD_CANCEL_UNCREDITED, fallbackEventId: eventId })
      if (r.status === "created") await auditHeldUncredited(c, r.row)
    }
    // Nothing can be built within the posted invoice. Fully credited: nothing to do.
    const stop = async () => {
      await markUncredited(cancelledEventId(order.id), "0.000")
      return { status: "skipped", reason: "credit_exceeds_invoice" } as EnqueueResult
    }
    if (correction.kind === "none") return stop()
    // An earlier standalone refund has no tax split (untaxed invoice): the remainder cannot be placed exactly, so no event is built and the cancellation is HELD for a person, never sent as a full credit note on top of it.
    if (correction.kind === "unplaced") return enqueueBuilt(c, g, { ok: false, reason: "invalid_input" }, "order.cancelled", order.id, actorFrom(order.metadata?.cancelled_by ?? order.metadata?.created_by, correlationId ?? order.id), env, { dependsOn: [invoicedEventId(order.id)], heldRow: HELD_CANCEL_UNPLACED, fallbackEventId: cancelledEventId(order.id) })
    const partial = correction.kind === "partial" ? correction : undefined
    // The remainder is worked out from the order as it stands; it must also fit the posted invoice (an order amended after invoicing): nothing is built then.
    if (partial && !pre) {
      const { posted, credited } = await returnCredit(c, g.tenantId, order.id, [], cancelledEventId(order.id))
      if (compareMoney(sumMoney([credited, partial.credit_amount]), posted) > 0) return stop()
    }
    const built = buildCancelledEvent(order, { timeZone: g.tenant.timezone }, partial)
    const result = await enqueueBuilt(c, g, built, "order.cancelled", order.id, actorFrom(order.metadata?.cancelled_by ?? order.metadata?.created_by, correlationId ?? order.id), env, { dependsOn: [invoicedEventId(order.id)], preLedger: pre, hold: partial && !CANCEL_AMOUNT_WIRE_CONFIRMED ? HELD_CANCEL_AMOUNT : undefined })
    // An order amended DOWN after invoicing: the partial fits the invoice but leaves some of it uncredited. Judged on the stored row's credit.
    const stored = partial && !pre && (result.status === "created" || result.status === "exists") ? result.row.payload?.credit_amount : undefined
    if (stored !== undefined) await markUncredited(`ord_${order.id}:cancel_uncredited`, stored)
    return result
  })
}

/**
 * order.returned: the confirmed received units of one return as a credit note after the invoice. A partial receipt credits what arrived; a
 * later one only the remainder, under its own event id (see return-receipt.ts). A return that was merely requested credits nothing.
 */
export async function emitOrderReturned(c: any, orderId: string, returnId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const order = await orderOf(c, orderId)
  const g = await gateFor(c, order, env)
  if (!isGate(g)) return g
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const readReturn = async () => {
    const { data: [ret] } = await query.graph({ entity: "return", fields: ["id", "order_id", "received_at", "updated_at", "items.item_id", "items.quantity", "items.received_quantity"], filters: { id: returnId } })
    if (!ret || ret.order_id !== order.id) return null
    return { ...ret, items: await confirmedReturnItems(c, ret.id, ret.items ?? []) }
  }
  const arrived = (ret: any) => ret.items.some((i: any) => i.received_quantity > 0)
  const first = await readReturn()
  if (!first) return { status: "skipped", reason: "return_not_found" }
  // A credit note follows the merchant's confirmed receipt only.
  if (!arrived(first)) return { status: "skipped", reason: "return_not_received" }
  const biz = await ensureErpBusiness(c, g.tenantId, { booksStartAt: booksStartFor(order.created_at) })
  const pre = placedBeforeBooks(biz, order.created_at)
  // What arrived, what earlier events cover, the credit cap and the write are read and done under the order's credit lock.
  return withOrderCreditLock(c, g.tenantId, order.id, async () => {
    const ret = await readReturn()
    if (!ret) return { status: "skipped", reason: "return_not_found" } as EnqueueResult
    const base = returnedEventId(ret.id)
    const done = await returnCoverage(c, g.tenantId, ret.id)
    if (done.opaque) return { status: "exists", row: done.opaque } as EnqueueResult
    // Read again inside the lock: an amendment commits under the same lock, so the event is built from the committed order.
    let built = buildReturnedEvent((await orderOf(c, orderId)) ?? order, ret, { timeZone: g.tenant.timezone })
    let lines: ReturnLine[] | undefined
    if (built.ok) {
      lines = uncoveredLines(built.event.lines, done.covered)
      if (!lines.length) return { status: "exists", row: done.latest } as EnqueueResult
      built = { ...built, event: { ...built.event, event_id: nextReturnEventId(base, done.eventIds), lines } }
    } else if (done.latest) return { status: "exists", row: done.latest } as EnqueueResult
    // Every earlier credit note of the order, earlier parts of this return included, counts as the ERP rounds it.
    // Over the posted invoice (even by rounding): kept as a held row a person can see and release, never dropped and never sent on its own.
    // When refunds or a cancellation correction are part of a credit that already fills the invoice, the receipt is recorded without money.
    let over = false
    if (built.ok && !pre) {
      const { posted, credited, refunded, mine } = await returnCredit(c, g.tenantId, order.id, lines!, built.event.event_id)
      over = compareMoney(sumMoney([credited, mine]), posted) > 0
      if (over && compareMoney(refunded, "0.000") > 0 && compareMoney(credited, posted) >= 0) {
        const fresh = uncoveredLines(lines!, done.capped)
        if (fresh.length) await enqueueBuilt(c, g, { ...built, event: { ...built.event, lines: fresh } }, "order.returned", ret.id, actorFrom(order.metadata?.created_by, correlationId ?? ret.id), env, { returnLines: fresh, capped: HELD_CREDIT_EXCEEDS })
        return { status: "skipped", reason: HELD_CREDIT_EXCEEDS } as EnqueueResult
      }
    }
    return enqueueBuilt(c, g, built, "order.returned", ret.id, actorFrom(order.metadata?.created_by, correlationId ?? ret.id), env, { dependsOn: [invoicedEventId(order.id)], preLedger: pre, returnLines: lines, recredits: done.cappedIds, ...(over ? { hold: HELD_CREDIT_EXCEEDS } : {}) })
  })
}

/**
 * A refund is standalone when nothing credits the order's invoice yet: no order.returned / order.cancelled event of the order in the
 * outbox (any status), no received return and no cancelled order in Medusa. Such a refund carries invoice_ref + tax_lines (the ERP
 * issues the money-only credit note); a refund that pays a return's or cancellation's credit note stays the plain five fields.
 */
export async function isStandaloneRefund(c: any, tenantId: string, orderId: string): Promise<boolean> {
  const { rows } = await pg(c).raw(
    `select (exists (select 1 from foulad_erp_outbox o where o.deleted_at is null and o.tenant_id = ? and o.type in ('order.returned', 'order.cancelled') and o.payload->>'order_id' = ?)
          or exists (select 1 from "return" r where r.deleted_at is null and r.order_id = ? and r.status not in ('canceled', 'requested'))
          or exists (select 1 from "order" od where od.id = ? and od.canceled_at is not null)) as credited`, [tenantId, orderId, orderId, orderId])
  return !rows[0]?.credited
}

/**
 * payment.refunded: one event per refund row of the payment (the Medusa event only names the payment). A refund waits for
 * the order's invoice and for any open credit note of the same order (ERP refuses a refund without a credit note balance,
 * so the VAT is reversed first). A refund of an order that has no return or cancellation is refused by ERP with 422 and
 * lands in the dead letter, where a person decides.
 */
export async function emitPaymentRefunded(c: any, paymentId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult[]> {
  if (!erpSyncEnabled(env)) return [{ status: "skipped", reason: "disabled" }]
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [payment] } = await query.graph({ entity: "payment", fields: ["id", "currency_code", "payment_collection_id"], filters: { id: paymentId } })
  if (!payment?.payment_collection_id) return [{ status: "skipped", reason: "payment_not_found" }]
  const orderId = await orderOfPayment(c, payment)
  if (!orderId) return [{ status: "skipped", reason: "no_order" }]
  const order = await orderOf(c, orderId, ["id", "sales_channel_id", "created_at"])
  const g = await gateFor(c, order, env)
  if (!isGate(g)) return [g]
  const biz = await ensureErpBusiness(c, g.tenantId, { booksStartAt: booksStartFor(order.created_at) })
  const pre = placedBeforeBooks(biz, order.created_at)
  // Every refund row of the payment is judged and enqueued under the order's credit lock (order-credit-lock.ts), with the rows and the
  // cumulative cap read INSIDE it: two refunds of one order (any payment) or a refund and a return/cancellation cannot each pass the cap.
  return withOrderCreditLock(c, g.tenantId, orderId, async () => {
    const { rows } = await pg(c).raw(
      `select id, amount::text as amount, created_at, created_by, idempotency_key from refund where payment_id = ? and deleted_at is null and status <> 'failed' and ${notAReversalRefund("refund")} order by created_at asc`, [paymentId])
    const out: EnqueueResult[] = []
    // Standalone = no return, cancellation or reversal credit note exists for the order (then ERP has nothing to pay and needs invoice_ref + tax_lines).
    let standalone: boolean | null = null
    for (const r of rows) {
      // A refund recorded outside Sedra (payments.refund_record_external) is sent only once confirmed, and carries what ERP needs to
      // issue the credit note (invoice_ref, tax_lines, external_refund). Not confirmed yet (or no ledger row): nothing is enqueued;
      // the catch-up sweep retries. Every other refund is built exactly as before.
      const ext = await externalRefundOfMedusaRefund(c, g.tenantId, paymentId, r)
      if (ext && !(ext.found && ext.confirmed)) {
        out.push({ status: "skipped", reason: ext.found ? "external_refund_pending_reconciliation" : "external_refund_record_missing" })
        continue
      }
      if (!ext && !pre && standalone === null) standalone = await isStandaloneRefund(c, g.tenantId, orderId)
      const isStandalone = !ext && !pre && !!standalone
      const lineTaxClass = lineTaxClassEnabled(env)
      const taxOrder = ext || isStandalone ? await orderOf(c, orderId, [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA, ...(lineTaxClass ? LINE_TAX_ORDER_FIELDS_EXTRA : [])]) : null
      // The cap is cumulative over the whole order (every payment, every stored refund row), never just this payment's refunds.
      const priorBefore = taxOrder ? await priorCreditedRefunds(c, g.tenantId, orderId, refundedEventId(r.id)) : undefined
      const original = taxOrder && !pre ? await originalInvoiceOf(c, g.tenantId, taxOrder, refundedEventId(r.id), g.tenant.timezone, lineTaxClass) : undefined
      let built = buildRefundedEvent({ id: r.id, amount: r.amount, created_at: r.created_at }, order.id, payment.currency_code, {
        timeZone: g.tenant.timezone,
        ...(ext && taxOrder ? { external: { order: taxOrder, info: ext.info!, priorRefunded: priorBefore, original } } : isStandalone && taxOrder ? { standalone: { order: taxOrder, priorRefunded: priorBefore, original } } : {}),
      })
      // A plain refund is held to the same invoice-level cap: all ledger-bound refunds of the order never pass its invoice. Beyond it
      // (money returned from a double or over-capture, for example) nothing is sent: a dead letter a person decides on.
      if (built.ok && !ext && !isStandalone && !pre) {
        const invoiced = await invoicedTotalOf(c, g.tenantId, await orderOf(c, orderId, [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA]))
        const total = addMoney(await priorCreditedRefunds(c, g.tenantId, orderId, refundedEventId(r.id)), built.event.amount)
        if (compareMoney(total, invoiced) > 0) built = { ok: false, reason: "invalid_amount" }
      }
      // invoice_ref must name the invoice that was actually posted. An order amended after invoicing no longer matches it: its tax_lines
      // would not reverse that invoice, so the refund is held (a person decides), never sent. Standalone refunds also hold when this
      // cannot be verified; refunds recorded outside Sedra keep their behaviour unless the mismatch is proven.
      let hold: string | undefined
      if (built.ok && taxOrder) {
        const match = await invoiceStillMatches(c, g.tenantId, taxOrder)
        if (match === false) hold = HELD_INVOICE_AMENDED
        else if (match === null && isStandalone) hold = HELD_INVOICE_UNVERIFIED
      }
      // A refund the original invoice cannot place exactly is held with its reason: no event, never a dead letter.
      if (!built.ok && (built.reason === HELD_INVOICE_AMENDED || built.reason === HELD_INVOICE_UNVERIFIED)) hold = built.reason
      // The standalone path is gated OFF (fail-closed) until ERP accepts invoice_ref + tax_lines without external_refund.
      if (!hold && built.ok && isStandalone && !standaloneRefundEnabled(env)) hold = HELD_NOT_DEPLOYED
      // Confirmed external refunds are held while the ERP money-only credit note is faulty (HELD_REFUND_CREDIT_FAULT).
      if (!hold && built.ok && ext) hold = HELD_REFUND_CREDIT_FAULT
      // An earlier unbuildable dead letter is not healed into a pending event while the refund has to be held: it stays as it is, visible.
      if (ext && hold && isUnbuilt(await findByEventId(c, refundedEventId(r.id)))) { out.push({ status: "exists", row: await findByEventId(c, refundedEventId(r.id)) }); continue }
      const held = hold ? { heldRow: hold, heldKeepEvent: hold === HELD_NOT_DEPLOYED || hold === HELD_REFUND_CREDIT_FAULT } : {}
      // A refund held while it was standalone stays as it is once a cancellation or return credit exists (it is no longer standalone, so it is not released as one).
      if (!ext && !isStandalone && !hold) {
        const prior = await findByEventId(c, refundedEventId(r.id))
        if (prior && isReleasableHold(prior)) { out.push({ status: "exists", row: prior }); continue }
      }
      // Money paid back after the books started for an order placed before: the ledger has no invoice for it. ERP posts it as a
      // journal against its Opening Balance Equity account (sedra-erp#51), so it is sent now, with nothing to wait for.
      // Rows recorded as reconciliation_required before that stay as they are (their count remains visible).
      if (pre && inBooks(biz, r.created_at)) {
        out.push(await enqueueBuilt(c, g, built, "payment.refunded", r.id, actorFrom(r.created_by, correlationId ?? r.id), env, held))
        continue
      }
      out.push(await enqueueBuilt(c, g, built, "payment.refunded", r.id, actorFrom(r.created_by, correlationId ?? r.id), env, { dependsOn: [invoicedEventId(order.id)], notBefore: new Date(Date.now() + REFUND_SETTLE_MS), preLedger: pre, ...held }))
    }
    return out
  })
}

/**
 * payment.reversed: one event per reversal of an offline payment (a payment record of kind `reversal`). A reversal cancels the
 * receipt only: no credit note, no VAT change, the order value is unchanged (ERP is asked to reverse the receipt and make the
 * invoice outstanding again). It waits only for the receipt event it reverses (depends_on = [original_event_id]; the invoice precedes the receipt), never for a credit note.
 * Same gates as payment.refunded (SEDRA_ERP_SYNC and a test business); idempotent on the event id of the reversal record.
 * A reservation's reversal is planned with its booking lifecycle (booking-emit.ts), held until ERP confirms the mapping.
 */
export async function emitPaymentReversed(c: any, reversalRecordId: string, correlationId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const { rows } = await pg(c).raw(
    `select r.id, r.tenant_id, r.target_type, r.target_id, r.amount::text as amount, r.currency_code, r.note, r.created_at, r.recorded_by, r.reverses_id, o.id as original_id, o.amount::text as original_amount, o.medusa_payment_id, o.medusa_capture_id
       from foulad_payment_record r join foulad_payment_record o on o.id = r.reverses_id and o.deleted_at is null
      where r.id = ? and r.kind = 'reversal' and r.deleted_at is null limit 1`, [reversalRecordId])
  const rec = rows[0]
  if (!rec) return { status: "skipped", reason: "not_a_reversal" }
  // A booking reversal is a ledger fact too (held until ERP confirms the booking mapping): the booking lifecycle emitter plans it.
  if (rec.target_type === "booking") return (await require("./booking-emit").emitBookingFinancials(c, rec.target_id, correlationId, env))[0] ?? { status: "skipped", reason: "no_order" }
  if (rec.target_type !== "order" || !rec.medusa_payment_id) return { status: "skipped", reason: "no_order" }
  const order = await orderOf(c, rec.target_id, ["id", "sales_channel_id", "created_at"])
  const g = await gateFor(c, order, env)
  if (!isGate(g)) return g
  if (g.tenantId !== rec.tenant_id) return { status: "skipped", reason: "tenant_mismatch" }
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [payment] } = await query.graph({ entity: "payment", fields: PAYMENT_FIELDS, filters: { id: rec.medusa_payment_id } })
  if (!payment) return { status: "skipped", reason: "payment_not_found" }
  const biz = await ensureErpBusiness(c, g.tenantId, { booksStartAt: booksStartFor(order.created_at) })
  const pre = placedBeforeBooks(biz, order.created_at)
  // The receipt being reversed, found exactly as emitPaymentCaptured numbered it (first capture keeps the original id).
  const caps = capturesOf(payment)
  const at = caps.findIndex((x: any) => String(x.id) === String(rec.medusa_capture_id))
  let receipt = capturedEventId(payment.id)
  let advance = false
  if (at >= 0) {
    advance = pre && inBooks(biz, caps[at].created_at)
    receipt = advance ? advanceEventId(payment.id, String(caps[at].id)) : captureEventId(payment.id, String(caps[at].id), at === 0)
    const legacy = at > 0 && !advance ? await findByEventId(c, capturedEventId(payment.id)) : null
    const covered = legacy?.payload?.amount !== undefined ? Number(legacy.payload.amount) : 0
    if (at > 0 && !advance && covered > 0 && covered + 1e-9 >= caps.slice(0, at + 1).reduce((s: number, x: any) => s + Number(x.amount ?? 0), 0)) receipt = capturedEventId(payment.id)
  }
  const built = buildReversedEvent(
    { id: rec.id, amount: rec.amount, created_at: rec.created_at, reason: rec.note },
    { orderId: order.id, paymentRecordId: rec.original_id, originalEventId: receipt, originalAmount: rec.original_amount, currency: rec.currency_code }, { timeZone: g.tenant.timezone })
  const actor = actorFrom(rec.recorded_by, correlationId ?? rec.id)
  // A receipt that was never posted (order placed before the books, money received before them) has nothing to reverse: skipped like its receipt.
  if (pre && !advance) return enqueueBuilt(c, g, built, "payment.reversed", rec.id, actor, env, { preLedger: true })
  return enqueueBuilt(c, g, built, "payment.reversed", rec.id, actor, env, { dependsOn: [receipt] })
}

/**
 * payout.settled: a PSP paid its net into the bank. Core has no settlement source yet (no provider settlement report or
 * webhook is ingested), so nothing calls this; it is the enqueue point for the day that source exists.
 */
export async function emitPayoutSettled(c: any, tenantId: string, s: { provider: string; reference: string; amount: unknown; settled_at: string | Date; gross?: unknown; fee_total?: unknown; adjustment?: unknown }, actor: ErpActor = { type: "system", id: null, correlation_id: null }, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  await ensureErpBusiness(c, tenantId)
  const extended = s.gross !== undefined || s.fee_total !== undefined || s.adjustment !== undefined
  const built = extended ? buildSettledWithDetail(s, { timeZone: gate.tenant.timezone }) : buildSettledEvent(s, { timeZone: gate.tenant.timezone })
  // gross / fee_total / adjustment are an unconfirmed ERP wire (contracts issue 39): validated, never enqueued until ERP accepts them.
  if (extended) return { status: "skipped", reason: built.ok ? HELD_SETTLEMENT_WIRE : "unbuildable" }
  return enqueueBuilt(c, { tenantId, tenant: gate.tenant }, built as any, "payout.settled", `${s.provider}_${s.reference}`, actor, env)
}

/**
 * chargeback.resolved (won | lost | reversed): HELD. ERP has not confirmed the type (contracts issue 39), so nothing is enqueued; the
 * only figures it may ever carry are operator-entered from the provider's dispute file. No caller exists.
 */
export async function emitChargebackResolved(c: any, tenantId: string, _d: Parameters<typeof buildChargebackResolvedEvent>[0], _actor?: ErpActor, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  return { status: "skipped", reason: HELD_SETTLEMENT_WIRE }
}

/** chargeback.opened: a provider took a disputed payment back. Core does not record disputes yet (the CrediMax DISPUTED status is read, never stored): the enqueue point for when it does. */
export async function emitChargebackOpened(c: any, tenantId: string, d: { id: string; order_id: string; provider: string; amount: unknown; fee?: unknown; opened_at: string | Date }, actor: ErpActor = { type: "system", id: null, correlation_id: null }, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult> {
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  const { rows } = await pg(c).raw(`select created_at from "order" where id = ? and deleted_at is null limit 1`, [d.order_id])
  const biz = await ensureErpBusiness(c, tenantId, { booksStartAt: booksStartFor(rows[0]?.created_at) })
  const pre = placedBeforeBooks(biz, rows[0]?.created_at)
  const built = buildChargebackEvent(d, { timeZone: gate.tenant.timezone })
  // An order placed before the books has no invoice in the ledger: ERP posts a chargeback inside the books against Opening Balance
  // Equity (sedra-erp#51), so it is sent without waiting for an invoice. Before the books it is still skipped (pre_ledger).
  if (pre && inBooks(biz, d.opened_at)) return enqueueBuilt(c, { tenantId, tenant: gate.tenant }, built, "chargeback.opened", d.id, actor, env)
  return enqueueBuilt(c, { tenantId, tenant: gate.tenant }, built, "chargeback.opened", d.id, actor, env, { dependsOn: [invoicedEventId(d.order_id)], preLedger: pre })
}

/**
 * Rebuilds a dead letter that holds no ERP event (see outbox.isUnbuilt) from its source: the emitter of its type runs again,
 * and enqueueErpEvent fills the existing row in place when the event can be built now. Master data rows (customers, items,
 * profile) are not rebuilt here: the next master data emit creates their next version. Never throws for a missing source.
 */
export async function rebuildUnbuilt(c: any, row: any, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const src = String(row.source_id)
  switch (row.type) {
    case "order.invoiced": await emitOrderInvoiced(c, src, row.correlation_id, env); return
    case "order.cancelled": await emitOrderCancelled(c, src, row.correlation_id, env); return
    case "payment.captured":
    case "deposit.received": await emitPaymentCaptured(c, src, row.correlation_id, env); return
    case "order.returned": {
      const { rows } = await pg(c).raw(`select order_id from "return" where id = ? and deleted_at is null limit 1`, [src])
      if (rows[0]?.order_id) await emitOrderReturned(c, rows[0].order_id, src, row.correlation_id, env)
      return
    }
    case "payment.refunded": {
      const { rows } = await pg(c).raw(`select payment_id from refund where id = ? and deleted_at is null limit 1`, [src])
      if (rows[0]?.payment_id) await emitPaymentRefunded(c, rows[0].payment_id, row.correlation_id, env)
      return
    }
    case "payment.reversed": await emitPaymentReversed(c, src, row.correlation_id, env); return
    default: return
  }
}

export { localDate }
