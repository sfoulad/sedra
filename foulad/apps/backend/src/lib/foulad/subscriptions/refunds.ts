import crypto from "crypto"
import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../../modules/billing"
import { adminInvoice, invoiceView } from "../billing"
import { fmtMoney } from "../booking/engine"
import { FouladError } from "../errors"
import { PUBLIC_API } from "../gateway-runtime"
import { DECIMALS } from "../gateways/types"
import { assertChargingAllowed } from "./charging-guard"
import { applyResolved, withTenantLock } from "./service"
import { assertTapUsable, createTapRefund, isChargeId, isReversedCharge, reportedFeeRefund, retrieveCharge, retrieveTapRefund, tapRefundState, TapTransportError, verifyCharge } from "./tap-billing"
import type { SubscriptionEvent } from "./types"

/**
 * Refunds and chargebacks of Sedra subscription invoices (platform billing; docs/contracts/subscriptions.md "Refunds and
 * credit notes"). Three sources feed ONE settle path: a platform admin's refund (calls Tap POST /v2/refunds), a refund made
 * in Tap's portal (verified webhook, refund re-read) and a chargeback (a charge Tap reports as reversed). Settling a refund
 * writes, once and idempotently: a credit note (an invoice row of kind `credit_note` with a negative total that references the
 * paid invoice), a reversing ledger entry (kind `refund`, negative), the paid invoice's `refunded_total`, and, when the paid
 * period is ended, the lifecycle `refunded` event (fall back to Start; no data is deleted). Nothing is recorded until the
 * provider's refund is read back and matches the request. Every function ending in "Locked" runs under the business lock.
 */
type C = any
const svc = (c: C) => c.resolve(BILLING_MODULE)
const ACTOR = "system:tap-billing"
const MONEY = /^\d{1,9}(\.\d{1,3})?$/
const WEBHOOK_URL = () => `${PUBLIC_API()}/sedra/billing/webhooks/tap`
const neg = (v: string, cur: string) => (MathBN.eq(v, 0) ? fmtMoney(0, cur) : fmtMoney(MathBN.mult(v, -1), cur))
const subscriptionId = (accountId: string) => `tap:${accountId}`
/** provider_status of a chargeback row whose dispute Tap released in our favour (the funds came back). */
const RELEASED = "DISPUTE_RELEASED"
/** failure_reason values that say our row and Tap's refund disagree (or that settling would over-refund): corrected by a person, never closed as succeeded. */
const NEEDS_CORRECTION = ["amount_mismatch", "charge_mismatch", "currency_mismatch", "revived_refund_over_limit"]

/** True when Tap reports the charge as reversed (tap-billing.ts `TAP_CHARGE_REVERSAL_STATUSES`). */
export const isChargeReversed = isReversedCharge

/**
 * `charge_id` returns an OVERPAYMENT: a captured charge of this invoice that never paid it (a duplicate payment, or a capture on a void invoice).
 * It is always the whole charge, never ends a period and never touches the invoice or its credit notes.
 */
export type RefundInput = { amount?: string; reason: string; end_subscription: boolean; charge_id?: string }

/**
 * Tap's `reason` for a refund row (https://developers.tap.company/reference/create-a-refund allows duplicate, fraudulent, requested_by_customer):
 * `duplicate` when the row returns a second payment of an invoice that is already paid, otherwise `requested_by_customer`.
 */
export const tapReasonOf = (row: { provider_charge_id: string }, inv: { status: string; payment_reference?: string | null }): "duplicate" | "requested_by_customer" =>
  inv.status === "paid" && inv.payment_reference && row.provider_charge_id !== inv.payment_reference ? "duplicate" : "requested_by_customer"

export const refundView = (r: any) => ({
  id: r.id, invoice_id: r.invoice_id, tenant_id: r.tenant_id, status: r.status as "pending" | "succeeded" | "failed", provider: r.provider, provider_refund_id: r.provider_refund_id ?? null,
  provider_status: r.provider_status ?? null, source: r.source, amount: r.amount, currency_code: r.currency_code, reason: r.reason, end_subscription: r.end_subscription === true,
  subscription_ended: r.subscription_ended === true, credit_note_id: r.credit_note_id ?? null, failure_reason: r.failure_reason ?? null, mode: r.mode,
  created_at: r.created_at ?? null, settled_at: r.settled_at ?? null,
})

/** What can still be refunded on a paid invoice: total less the settled refunds and the pending ones (a pending refund holds its amount). */
async function refundable(c: C, inv: any): Promise<string> {
  const rows = await svc(c).listBillingRefunds({ invoice_id: inv.id, status: ["pending", "succeeded"] }, { take: 1000 })
  // Only refunds of the charge that paid this invoice hold its amount. A refunded stray charge (a duplicate payment, a capture on a void
  // invoice) never paid it, and a chargeback that Tap later released (provider_status DISPUTE_RELEASED) is money back in our hands.
  const held = rows
    .filter((r: any) => r.provider_charge_id === inv.payment_reference && r.provider_status !== RELEASED)
    .reduce((s: any, r: any) => MathBN.add(s, r.amount), MathBN.convert(0))
  return fmtMoney(MathBN.sub(inv.total, held), inv.currency_code)
}

const requestHash = (invoiceId: string, i: RefundInput) => crypto.createHash("sha256").update(JSON.stringify(i.charge_id ? [invoiceId, i.amount ?? null, i.reason, i.end_subscription, i.charge_id] : [invoiceId, i.amount ?? null, i.reason, i.end_subscription])).digest("hex")

/* ---------------------------------------------------------------- the platform admin's refund */

/**
 * Refunds a paid subscription invoice, fully or partially (platform admin, sandbox Tap only: the live path is refused by the
 * charging guard). Idempotent on `key` (an Idempotency-Key): the same key and request return the stored refund, a different
 * request is refused. The amount can never exceed the paid amount less earlier refunds (`refund_exceeds_paid`).
 */
export async function requestRefund(c: C, invoiceId: string, input: RefundInput, o: { key: string; actor: string; now?: Date }) {
  const now = o.now ?? new Date()
  if (!o.key || o.key.length < 8 || o.key.length > 128) throw new FouladError("idempotency_key_required", "Refunds require an Idempotency-Key (8-128 chars)", { reason: "idempotency_key_required" })
  const first = await adminInvoice(c, invoiceId)
  return withTenantLock(c, first.tenant_id, async () => {
    const hash = requestHash(invoiceId, input)
    const [prior] = await svc(c).listBillingRefunds({ idempotency_key: o.key }, { take: 1 })
    if (prior) {
      if (prior.request_hash !== hash) throw new FouladError("idempotency_conflict", "This Idempotency-Key was already used with a different refund request", { reason: "idempotency_conflict" })
      let row = prior
      if (prior.status === "pending") row = await continueRefundLocked(c, prior, now)
      return await refundResult(c, row, true)
    }
    const inv = await adminInvoice(c, invoiceId)
    // Real money is refused before anything is created. Only Tap invoices can be refunded here.
    if (inv.mode === "live") assertChargingAllowed("Tap live refund")
    if (inv.provider !== "tap") throw new FouladError("conflict", "Only invoices paid through Tap can be refunded here", { reason: "refund_not_supported", provider: inv.provider ?? null })
    if (input.charge_id) return await returnOverpaymentLocked(c, inv, input, o, hash, now)
    if (inv.kind === "credit_note" || inv.status !== "paid" || !inv.payment_reference) throw new FouladError("conflict", `Invoice is ${inv.kind === "credit_note" ? "a credit note" : inv.status}; only a paid invoice can be refunded`, { reason: "invalid_state" })
    assertTapUsable()
    const left = await refundable(c, inv)
    let amount: string
    if (input.amount === undefined) amount = left
    else {
      if (!MONEY.test(input.amount) || (input.amount.split(".")[1]?.length ?? 0) > DECIMALS(inv.currency_code)) throw new FouladError("invalid_input", "amount must be a positive decimal in the invoice currency's precision", { reason: "invalid_amount" })
      amount = fmtMoney(input.amount, inv.currency_code)
    }
    if (!MathBN.gt(amount, 0)) throw new FouladError("conflict", "Nothing is left to refund on this invoice", { reason: "nothing_to_refund", refundable: left })
    if (MathBN.gt(amount, left)) throw exceeded(amount, left)
    const row = await svc(c).createBillingRefunds({
      tenant_id: inv.tenant_id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: inv.mode, source: "admin", provider_charge_id: inv.payment_reference,
      currency_code: inv.currency_code, amount, reason: input.reason, status: "pending", end_subscription: input.end_subscription, idempotency_key: o.key, request_hash: hash, requested_by: o.actor,
    })
    return await refundResult(c, await continueRefundLocked(c, row, now), false)
  })
}

/**
 * An admin returns an overpayment: a captured charge that belongs to this invoice (its metadata names it) but never paid it, because the
 * invoice was already paid by another charge or was void. The charge is re-read from Tap first. The refund is the whole charge, is booked as a
 * ledger overpayment receipt reversed by the refund (net zero), and issues NO credit note: the invoice, its number, amount and VAT stand.
 */
async function returnOverpaymentLocked(c: C, inv: any, input: RefundInput, o: { key: string; actor: string }, hash: string, now: Date) {
  if (inv.kind === "credit_note") throw new FouladError("conflict", "Invoice is a credit note", { reason: "invalid_state" })
  const chargeId = String(input.charge_id)
  if (!isChargeId(chargeId)) throw new FouladError("invalid_input", "Invalid charge id", { reason: "invalid_charge_id" })
  if (input.amount !== undefined || input.end_subscription) throw new FouladError("invalid_input", "Returning an overpayment refunds the whole charge and never ends the subscription", { reason: "charge_return_is_whole" })
  if (chargeId === inv.payment_reference) throw new FouladError("conflict", "This charge paid the invoice; refund the invoice itself", { reason: "charge_pays_invoice" })
  assertTapUsable()
  let charge: any
  try { charge = await retrieveCharge(chargeId) } catch (e) {
    if (e instanceof TapTransportError) throw new FouladError("unavailable", "Tap could not be reached. Try again with the same Idempotency-Key", { reason: "tap_unavailable" })
    throw new FouladError("conflict", "This charge cannot be returned", { reason: "charge_not_refundable" })
  }
  const check = verifyCharge(charge, { id: inv.id, number: inv.number, tenant_id: inv.tenant_id, account_id: inv.account_id, total: inv.total, currency_code: inv.currency_code })
  if (!check.ok) throw new FouladError("conflict", "This charge cannot be returned", { reason: "charge_not_refundable" })
  const held = await svc(c).listBillingRefunds({ provider_charge_id: chargeId, status: ["pending", "succeeded"] }, { take: 50 })
  if (held.some((r: any) => r.provider_status !== RELEASED)) throw new FouladError("conflict", "This charge is already being returned or was returned", { reason: "nothing_to_refund", refundable: fmtMoney(0, inv.currency_code) })
  const row = await svc(c).createBillingRefunds({
    tenant_id: inv.tenant_id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: inv.mode, source: "admin", provider_charge_id: chargeId,
    currency_code: inv.currency_code, amount: fmtMoney(charge.amount, inv.currency_code), reason: input.reason, status: "pending", end_subscription: false, idempotency_key: o.key, request_hash: hash, requested_by: o.actor,
  })
  return await refundResult(c, await continueRefundLocked(c, row, now), false)
}

/** The error for an exceeded amount: one place for the error so its details stay uniform. */
function exceeded(requested: string, refundable_: string) {
  return new FouladError("conflict", "A refund cannot exceed the paid amount less earlier refunds", { reason: "refund_exceeds_paid", requested, refundable: refundable_ })
}

/** Tap's wording for a charge with nothing left to refund. Text match only; no Tap field is assumed. */
const looksAlreadyRefunded = (e: unknown) => e instanceof FouladError && /already[^.]{0,30}refund|fully refunded|refund[^.]{0,30}already/i.test(e.message)

/**
 * Calls Tap for a refund that has no provider id yet, then reads it back and settles it. Business lock held.
 * Never creates a second Tap refund: the request carries `reference.idempotent` = this row's id (a retry after a lost answer is
 * answered with the original refund), the row is re-read first (a verified webhook may already have attached the provider id), and
 * a decline marks the row failed only after that re-read and only when the decline cannot mean "already refunded".
 */
async function continueRefundLocked(c: C, row: any, now: Date): Promise<any> {
  const reload = async () => (await svc(c).listBillingRefunds({ id: row.id }, { take: 1 }))[0] ?? row
  try {
    row = await reload()
    if (row.status === "succeeded") return row
    let providerId = row.provider_refund_id as string | null
    if (!providerId) {
      const r = await createTapRefund({ charge_id: row.provider_charge_id, amount: row.amount, currency_code: row.currency_code, reason: row.reason, refund_id: row.id, tenant_id: row.tenant_id, invoice_id: row.invoice_id, webhook_url: WEBHOOK_URL(), tap_reason: tapReasonOf(row, await adminInvoice(c, row.invoice_id)) })
      providerId = r.refund_id
      row = await svc(c).updateBillingRefunds({ id: row.id, provider_refund_id: providerId })
    }
    return await settleRefundLocked(c, row, await retrieveTapRefund(providerId), now)
  } catch (e) {
    if (e instanceof TapTransportError) throw new FouladError("unavailable", "Tap could not be reached. Try again with the same Idempotency-Key", { reason: "tap_unavailable" })
    if (e instanceof FouladError && (e.details as any)?.reason === "tap_declined") {
      // Re-read before deciding: the refund may exist after all (the answer was lost and a webhook attached it).
      const fresh = await reload()
      if (fresh.provider_refund_id || fresh.status === "succeeded") {
        try { return await settleRefundLocked(c, fresh, fresh.provider_refund_id ? await retrieveTapRefund(fresh.provider_refund_id) : null, now) } catch { return fresh }
      }
      // "Already refunded" with no refund id on our row: the refund probably exists at Tap. Keep it pending (its amount stays held) for the
      // verified refund webhook to settle; never mark it failed, which would free the amount for a second refund.
      if (looksAlreadyRefunded(e)) return svc(c).updateBillingRefunds({ id: row.id, failure_reason: "possibly_already_refunded" })
      await svc(c).updateBillingRefunds({ id: row.id, status: "failed", failure_reason: String(e.message).slice(0, 300), settled_at: now })
    }
    throw e
  }
}

async function refundResult(c: C, row: any, replayed: boolean) {
  const fresh = (await svc(c).listBillingRefunds({ id: row.id }, { take: 1 }))[0] ?? row
  const note = fresh.credit_note_id ? (await svc(c).listBillingInvoices({ id: fresh.credit_note_id }, { take: 1 }))[0] : null
  return { refund: refundView(fresh), credit_note: note ? invoiceView(note) : null, replayed }
}

/* ---------------------------------------------------------------- settling */

/**
 * Applies the provider's re-read refund to our refund row (business lock held). Idempotent: a succeeded refund is returned
 * unchanged. A refund whose charge, amount or currency does not match our row stays pending with `failure_reason` for review and is
 * never recorded.
 */
export async function settleRefundLocked(c: C, row: any, tapRefund: any | null, now: Date, o: { provider_status?: string } = {}): Promise<any> {
  if (row.status === "succeeded") return row
  const state = tapRefund ? tapRefundState(tapRefund.status) : "succeeded" // a chargeback has no provider refund object
  if (tapRefund) {
    const bad = String(tapRefund.charge_id ?? "") !== row.provider_charge_id ? "charge_mismatch"
      : String(tapRefund.currency ?? "").toLowerCase() !== row.currency_code.toLowerCase() ? "currency_mismatch"
        : fmtMoney(Number(tapRefund.amount), row.currency_code) !== fmtMoney(row.amount, row.currency_code) ? "amount_mismatch" : null
    if (bad) return svc(c).updateBillingRefunds({ id: row.id, provider_status: String(tapRefund.status ?? ""), failure_reason: bad })
  }
  const providerStatus = tapRefund ? String(tapRefund.status ?? "") : (o.provider_status ?? (row.source === "chargeback" ? "CHARGEBACK" : "STRAY_REFUND"))
  if (state === "failed") return svc(c).updateBillingRefunds({ id: row.id, status: "failed", provider_status: providerStatus, failure_reason: `provider_${providerStatus.toLowerCase()}`, settled_at: now })
  if (state === "pending") return svc(c).updateBillingRefunds({ id: row.id, provider_status: providerStatus })
  return finalizeLocked(c, row, tapRefund, providerStatus, now)
}

/** One global sequence (sandbox and live prefixes alike): the highest issued number plus one, soft-deleted rows included. A concurrent writer that takes the same number is caught by the retry in finalizeLocked. */
async function nextCreditNoteNumber(c: C, mode: string) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select coalesce(max((substring(number from '([0-9]+)$'))::int), 0) as n from foulad_billing_invoice where kind = 'credit_note'`)
  const n = Number(rows?.[0]?.n ?? 0) + 1
  return `SDR-${mode === "sandbox" ? "T" : ""}CN-${String(n).padStart(5, "0")}`
}

async function finalizeLocked(c: C, row: any, tapRefund: any | null, providerStatus: string, now: Date) {
  const inv = await adminInvoice(c, row.invoice_id)
  const amount = fmtMoney(row.amount, inv.currency_code)
  const cur = inv.currency_code
  // Credit note: tax in proportion to the credited invoice, negative amounts, numbered in one sequence.
  const tax = MathBN.eq(inv.total, 0) ? fmtMoney(0, cur) : fmtMoney(MathBN.div(MathBN.mult(inv.tax, amount), inv.total), cur)
  const subtotal = fmtMoney(MathBN.sub(amount, tax), cur)
  const line = (Array.isArray(inv.lines) ? inv.lines[0] : null) ?? {}
  const lines = [{ description: `Credit note for ${inv.number}: ${row.reason}`.slice(0, 300), plan_code: line.plan_code ?? null, plan_version: line.plan_version ?? null, cycle: line.cycle ?? null, quantity: 1, unit_amount: neg(subtotal, cur), amount: neg(subtotal, cur) }]
  // A charge that never paid this invoice (a duplicate payment, a capture on a void or not-open invoice) gets NO credit note: the invoice still
  // stands, paid by its own charge, so returning the overpayment must not reduce the sale or its VAT. The ledger pair and this refund row are the record.
  const unbooked = row.provider_charge_id !== inv.payment_reference
  let note: any = unbooked ? null : (await svc(c).listBillingInvoices({ tenant_id: inv.tenant_id, period: `cn-${row.id}`, status: { $ne: "void" } }, { take: 1 }))[0]
  for (let attempt = 0; !unbooked && !note && attempt < 5; attempt++) {
    try {
      note = await svc(c).createBillingInvoices({
        tenant_id: inv.tenant_id, account_id: inv.account_id, number: await nextCreditNoteNumber(c, inv.mode), period: `cn-${row.id}`, status: "paid", mode: inv.mode, currency_code: cur, lines,
        subtotal: neg(subtotal, cur), tax: neg(tax, cur), total: neg(amount, cur), issued_at: now, due_at: now, paid_at: now, payment_method: "tap", payment_reference: row.provider_refund_id ?? row.id,
        provider: "tap", kind: "credit_note", credit_for_invoice_id: inv.id, created_by: row.requested_by,
      })
    } catch (e) {
      if (attempt === 4) throw e // a concurrent credit note took the number: try the next one
    }
  }
  // The reversing ledger entry (append-only). The fee is adjusted only when Tap reported a fee refund.
  const feeBack = tapRefund ? reportedFeeRefund(tapRefund) : null
  const fees = feeBack && MathBN.lte(feeBack, amount)
    ? { fee_source: "provider", fee_rate: null, fee_amount: neg(feeBack, cur), net_amount: neg(fmtMoney(MathBN.sub(amount, feeBack), cur), cur) }
    : {}
  const reference = row.provider_refund_id ?? row.id
  // A charge that never paid this invoice (a duplicate payment, a capture on a void or not-open invoice) is an OVERPAYMENT: money received that
  // is not revenue. Its refund therefore books the receipt first (ledger `overpayment`, +amount, reference = the charge), so the receipt and the
  // reversing entry net to zero and both stay traceable to the charge. The invoice's own payment and refunded_total are untouched.
  if (unbooked) {
    const [rec] = await svc(c).listBillingLedgerEntries({ invoice_id: inv.id, kind: ["overpayment", "adjustment"], reference: row.provider_charge_id }, { take: 1 }) // `adjustment` is how an earlier build booked it
    if (!rec) await svc(c).createBillingLedgerEntries({ tenant_id: inv.tenant_id, invoice_id: inv.id, kind: "overpayment", mode: inv.mode, currency_code: cur, amount, reference: row.provider_charge_id, actor: ACTOR, provider: "tap", occurred_at: now })
  }
  const [entry] = await svc(c).listBillingLedgerEntries({ invoice_id: inv.id, kind: "refund", reference }, { take: 1 })
  if (!entry) await svc(c).createBillingLedgerEntries({ tenant_id: inv.tenant_id, invoice_id: inv.id, kind: "refund", mode: inv.mode, currency_code: cur, amount: neg(amount, cur), reference, actor: row.requested_by, provider: "tap", ...fees, occurred_at: now })
  const total = unbooked ? fmtMoney(inv.refunded_total ?? "0", cur) : fmtMoney(MathBN.add(inv.refunded_total ?? "0", amount), cur)
  if (!unbooked) await svc(c).updateBillingInvoices({ id: inv.id, refunded_total: total })

  // Does this end the paid period? A refund of the latest paid period's full amount always does (a chargeback is the full
  // amount); a partial refund follows what the admin asked for (end_subscription).
  const [latest] = await svc(c).listBillingInvoices({ tenant_id: inv.tenant_id, status: "paid", kind: { $ne: "credit_note" } }, { take: 1, order: { paid_at: "DESC" } })
  const fullOfLatest = !MathBN.lt(total, inv.total) && latest?.id === inv.id
  // A stray-charge refund (a capture that could not be applied) never ends a period: nothing was granted for it.
  const stray = String(row.idempotency_key ?? "").startsWith("stray:")
  const ends = !stray && !unbooked && (fullOfLatest || (row.source === "admin" && row.end_subscription === true))
  let ended = false
  if (ends) {
    const ev: SubscriptionEvent = { provider: "tap", provider_event_id: `${reference}:REFUNDED`, tenant_id: inv.tenant_id, provider_subscription_id: subscriptionId(inv.account_id), type: "refunded", occurred_at: now.toISOString(), live: inv.mode === "live" }
    const r = await applyResolved(c, inv.tenant_id, ev, now)
    ended = r.outcome === "applied"
  }
  return svc(c).updateBillingRefunds({ id: row.id, status: "succeeded", provider_status: providerStatus, failure_reason: null, credit_note_id: note?.id ?? null, fee_refunded: feeBack, subscription_ended: ended, settled_at: now })
}

/* ---------------------------------------------------------------- Tap notifications */

/**
 * A verified Tap refund notification (the hashstring was checked by the webhook handler). The refund is READ BACK from Tap; our
 * paid invoice is found through the refund's charge, and the refund's own metadata must agree with it. A refund we asked for
 * is matched by its id; one made in Tap's portal becomes a `provider_refund` row. Replays are no-ops.
 */
export async function handleTapRefundWebhook(c: C, refundId: string, now: Date) {
  const cfg = assertTapUsable()
  const refund = await retrieveTapRefund(refundId)
  if (refund.live_mode !== undefined && (refund.live_mode === true) !== (cfg.mode === "live")) throw new FouladError("forbidden", "Refund mode does not match the billing mode", { reason: "mode_mismatch" })
  let [inv] = await svc(c).listBillingInvoices({ payment_reference: String(refund.charge_id ?? ""), provider: "tap", status: "paid" }, { take: 1 })
  // A refunded stray charge (duplicate payment, capture on a void invoice) never paid an invoice: find its books through its refund row.
  if (!inv) {
    const [sr] = await svc(c).listBillingRefunds({ idempotency_key: `stray:${String(refund.charge_id ?? "")}` }, { take: 1 })
    if (sr) inv = (await svc(c).listBillingInvoices({ id: sr.invoice_id }, { take: 1 }))[0]
  }
  // An admin-returned overpayment (refund row on the charge that never paid the invoice): found through the refund's own id or its provider id.
  if (!inv) {
    const mine = [refund.reference?.merchant, refund.metadata?.refund_id].find((v) => typeof v === "string" && v.startsWith("bref_"))
    const [orow] = mine ? await svc(c).listBillingRefunds({ id: mine, provider_charge_id: String(refund.charge_id ?? "") }, { take: 1 }) : await svc(c).listBillingRefunds({ provider: "tap", provider_refund_id: String(refund.id) }, { take: 1 })
    if (orow) inv = (await svc(c).listBillingInvoices({ id: orow.invoice_id }, { take: 1 }))[0]
  }
  if (!inv || inv.kind === "credit_note") return { received: true, result: "ignored", reason: "invoice_not_found" }
  if (refund.metadata?.tenant_id !== undefined && refund.metadata.tenant_id !== inv.tenant_id) throw new FouladError("forbidden", "The refund does not belong to this invoice's business", { reason: "tenant_mismatch" })
  return withTenantLock(c, inv.tenant_id, async () => {
    const byProvider = (await svc(c).listBillingRefunds({ provider: "tap", provider_refund_id: String(refund.id) }, { take: 1 }))[0]
    // Our own refund is found by the id we sent as reference.merchant, or by the same id we put in metadata.refund_id.
    const ownId = [refund.reference?.merchant, refund.metadata?.refund_id].find((v) => typeof v === "string" && v.startsWith("bref_"))
    const ours = !byProvider && ownId ? (await svc(c).listBillingRefunds({ id: ownId, invoice_id: inv.id }, { take: 1 }))[0] : null
    const stray = !byProvider && !ours ? (await svc(c).listBillingRefunds({ idempotency_key: `stray:${String(refund.charge_id ?? "")}` }, { take: 1 }))[0] : null
    let row = byProvider ?? ours ?? stray
    // Tap created a SECOND refund object for a refund row we already hold: the idempotent reference was not honoured and money went back twice.
    // Never swallowed as a replay: an alert records it for a person.
    if (!byProvider && ours?.provider_refund_id && ours.provider_refund_id !== String(refund.id) && !String(ours.provider_refund_id).startsWith("stray:") && !String(ours.provider_refund_id).startsWith("reversal:")) {
      await require("./tap-flow").raiseAlert(c, `sub-tap-second-refund:${refund.id}`, inv.tenant_id, "tap_second_refund", { refund_id: ours.id, ours: ours.provider_refund_id, tap_refund: String(refund.id), charge_id: String(refund.charge_id ?? "") })
      return { received: true, result: "needs_review", reason: "tap_created_second_refund", tenant_id: inv.tenant_id, invoice_id: inv.id, refund_id: ours.id }
    }
    if (row && !row.provider_refund_id) row = await svc(c).updateBillingRefunds({ id: row.id, provider_refund_id: String(refund.id) })
    if (row?.status === "succeeded") return { received: true, result: "replayed", tenant_id: inv.tenant_id, invoice_id: inv.id, refund_id: row.id }
    // A refund that was failed (by hand or by a decline) and now arrives from Tap as done is never settled blindly: the invoice may have been
    // refunded again meanwhile. Over the limit it goes back to review; within it, it is settled and an alert records the revival.
    if (row?.status === "failed" && tapRefundState(refund.status) === "succeeded") {
      const alert = require("./tap-flow").raiseAlert
      const detail = { refund_id: row.id, provider_refund_id: String(refund.id), invoice_id: inv.id, amount: row.amount, failure_reason: row.failure_reason ?? null }
      if (MathBN.gt(row.amount, await refundable(c, await adminInvoice(c, inv.id)))) {
        await alert(c, `sub-refund-revived-over:${row.id}`, inv.tenant_id, "revived_refund_over_limit", detail)
        const held = await svc(c).updateBillingRefunds({ id: row.id, status: "pending", failure_reason: "revived_refund_over_limit", provider_status: String(refund.status ?? ""), settled_at: null })
        return { received: true, result: "needs_review", reason: "revived_refund_over_limit", tenant_id: inv.tenant_id, invoice_id: inv.id, refund_id: held.id }
      }
      await alert(c, `sub-refund-revived:${row.id}`, inv.tenant_id, "failed_refund_revived", detail)
    }
    if (!row && inv.payment_reference !== String(refund.charge_id ?? "")) return { received: true, result: "ignored", reason: "invoice_not_found" }
    if (!row) {
      const fresh = await adminInvoice(c, inv.id)
      const amount = fmtMoney(Number(refund.amount), fresh.currency_code)
      if (!MathBN.gt(amount, 0) || MathBN.gt(amount, await refundable(c, fresh))) return { received: true, result: "refused", reason: "refund_exceeds_paid", tenant_id: inv.tenant_id, invoice_id: inv.id }
      row = await svc(c).createBillingRefunds({
        tenant_id: inv.tenant_id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: inv.mode, source: "provider_refund", provider_refund_id: String(refund.id), provider_charge_id: inv.payment_reference,
        currency_code: inv.currency_code, amount, reason: String(refund.reason ?? "Refund made in the Tap dashboard").slice(0, 300), status: "pending", end_subscription: false,
        idempotency_key: `provider:${refund.id}`, request_hash: `provider:${refund.id}`, requested_by: ACTOR,
      })
    }
    const done = await settleRefundLocked(c, row, refund, now)
    return { received: true, result: done.status, tenant_id: inv.tenant_id, invoice_id: inv.id, refund_id: done.id, ...(done.failure_reason ? { reason: done.failure_reason } : {}) }
  })
}

/**
 * Tap reports the charge of a paid invoice as reversed (a chargeback): the whole remaining amount is taken back. Records a
 * `chargeback` refund (no call to Tap: the money is already gone), its credit note and ledger reversal, and ends the paid period
 * when it is the latest one. Idempotent per charge. The caller holds the business lock and has verified the webhook.
 */
export async function reverseChargedInvoiceLocked(c: C, invoiceId: string, charge: any, now: Date) {
  const inv = await adminInvoice(c, invoiceId)
  if (inv.status !== "paid" || inv.payment_reference !== String(charge.id)) return { result: "ignored", reason: "invoice_not_paid_by_this_charge" }
  const key = `chargeback:${charge.id}`
  let row = (await svc(c).listBillingRefunds({ idempotency_key: key }, { take: 1 }))[0]
  if (row?.status === "succeeded") return { result: "replayed", refund_id: row.id }
  if (!row) {
    const left = await refundable(c, inv)
    if (!MathBN.gt(left, 0)) return { result: "ignored", reason: "nothing_to_refund" }
    row = await svc(c).createBillingRefunds({
      tenant_id: inv.tenant_id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: inv.mode, source: "chargeback", provider_refund_id: `reversal:${charge.id}`, provider_charge_id: String(charge.id),
      currency_code: inv.currency_code, amount: left, reason: "Charge reversed by Tap (chargeback)", status: "pending", end_subscription: true, idempotency_key: key, request_hash: key, requested_by: ACTOR,
    })
  }
  const done = await settleRefundLocked(c, row, null, now)
  return { result: done.status, refund_id: done.id }
}

/**
 * A captured charge that could not be applied (no plan granted) was refunded through the stray-refund path: post the books for it,
 * once per charge and idempotently, through the same settle path as every refund: a `provider_refund` row keyed `stray:<charge>`,
 * the credit note, the reversing ledger entry and the invoice's `refunded_total`. It never ends a paid period. The caller holds
 * the business lock; the invoice must have been recorded as paid by this charge. Tap's own refund notification for it finds
 * this row (by that key) and is a replay.
 */
export async function recordStrayRefundLocked(c: C, invoiceId: string, charge: any, now: Date) {
  const inv = await adminInvoice(c, invoiceId)
  const booked = inv.status === "paid" && inv.payment_reference === String(charge.id)
  const key = `stray:${charge.id}`
  let row = (await svc(c).listBillingRefunds({ idempotency_key: key }, { take: 1 }))[0]
  // Tap's own refund notification may have arrived first and created a `provider_refund` row for this charge: adopt it, never book twice.
  if (!row) row = (await svc(c).listBillingRefunds({ provider_charge_id: String(charge.id), source: "provider_refund", status: ["pending", "succeeded"] }, { take: 1 }))[0]
  if (row?.status === "succeeded") return { result: "replayed", refund_id: row.id }
  // An admin already returns this charge (admin overpayment return): it settles through its own Tap read-back, never from the books side here.
  if (!row) {
    const admin = (await svc(c).listBillingRefunds({ provider_charge_id: String(charge.id), source: "admin", status: ["pending", "succeeded"] }, { take: 1 }))[0]
    if (admin) return { result: admin.status === "succeeded" ? "replayed" : "pending", refund_id: admin.id }
  }
  if (!row) {
    // A booked charge refunds what the invoice still holds; an unbooked one refunds exactly the charge (it never touched the invoice's balance).
    const left = booked ? await refundable(c, inv) : fmtMoney(charge.amount, inv.currency_code)
    if (!MathBN.gt(left, 0)) return { result: "ignored", reason: "nothing_to_refund" }
    row = await svc(c).createBillingRefunds({
      tenant_id: inv.tenant_id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: inv.mode, source: "provider_refund", provider_refund_id: `stray:${charge.id}`, provider_charge_id: String(charge.id),
      currency_code: inv.currency_code, amount: left, reason: booked ? "Charge could not be applied to a plan; refunded in full" : `Charge refunded in full: ${inv.status === "paid" ? "duplicate payment" : `invoice ${inv.status}`}`, status: "pending", end_subscription: false, idempotency_key: key, request_hash: key, requested_by: ACTOR,
    })
  }
  const done = await settleRefundLocked(c, row, null, now)
  return { result: done.status, refund_id: done.id }
}

/* ---------------------------------------------------------------- the daily sweep */

/**
 * The daily job's refund step: every refund still `pending` is driven to its end, under the business lock, one by one.
 *  - no provider id yet (a timeout or a lost answer): the SAME request is sent again with `reference.idempotent` = our refund id, so
 *    Tap answers with the original refund instead of creating another; a decline that can mean "already refunded" keeps it pending;
 *  - a provider id: the refund is read back and settled when Tap says it is done;
 *  - a stray or chargeback row (no Tap refund object): settled from the books side.
 * Settling is idempotent, so this and the verified webhook can run at the same time and still book once. One failing row never
 * stops the others; the next run tries again.
 */
export async function reconcilePendingRefunds(c: C, now: Date, onlyTenantId?: string): Promise<{ checked: number; settled: number; pending: number; failed: number; unavailable: number }> {
  const out = { checked: 0, settled: 0, pending: 0, failed: 0, unavailable: 0 }
  try { assertTapUsable() } catch { return out }
  // Rows with no failure_reason first: refunds parked in review (they keep being declined) can never crowd out the ones that can still finish.
  const base = { provider: "tap", status: "pending", ...(onlyTenantId ? { tenant_id: onlyTenantId } : {}) }
  const fresh = await svc(c).listBillingRefunds({ ...base, failure_reason: null }, { take: 500, order: { created_at: "ASC" } })
  const parked = fresh.length < 500 ? await svc(c).listBillingRefunds({ ...base, failure_reason: { $ne: null } }, { take: 500 - fresh.length, order: { created_at: "ASC" } }) : []
  const rows = [...fresh, ...parked]
  for (const r of rows) {
    out.checked++
    try {
      const done = await withTenantLock(c, r.tenant_id, async () => {
        const row = (await svc(c).listBillingRefunds({ id: r.id }, { take: 1 }))[0]
        if (!row || row.status !== "pending") return row
        if (row.source === "chargeback" || String(row.idempotency_key).startsWith("stray:")) return settleRefundLocked(c, row, null, now)
        return continueRefundLocked(c, row, now)
      })
      if (done?.status === "succeeded") out.settled++
      else if (done?.status === "failed") out.failed++
      else out.pending++
    } catch (e) {
      if (e instanceof FouladError && (e.details as any)?.reason === "tap_unavailable") out.unavailable++
      else out.failed++
    }
  }
  return out
}

/* ---------------------------------------------------------------- the platform admin's view and review */

/** Platform admin read: refunds across businesses. `needs_review` = still pending with a failure_reason (for example possibly_already_refunded). */
export async function listRefunds(c: C, f: { status?: string; needs_review?: boolean; tenant_id?: string; invoice_id?: string; limit: number }) {
  const rows = await svc(c).listBillingRefunds({
    ...(f.needs_review ? { status: "pending" } : f.status ? { status: f.status } : {}), ...(f.tenant_id ? { tenant_id: f.tenant_id } : {}), ...(f.invoice_id ? { invoice_id: f.invoice_id } : {}),
  }, { take: 500, order: { created_at: "DESC" } })
  const shown = (f.needs_review ? rows.filter((r: any) => !!r.failure_reason) : rows).slice(0, f.limit)
  return shown.map((r: any) => ({ ...refundView(r), needs_review: r.status === "pending" && !!r.failure_reason }))
}

/**
 * A platform admin closes a refund that is stuck in review after checking it in Tap's portal. `succeeded` posts the books through
 * the one settle path (credit note, ledger reversal, refunded_total, period end); `failed` releases the held amount. Only a pending
 * row that carries a failure_reason can be closed; the same outcome again is a replay and a different one is refused. No call to Tap.
 */
export async function closeRefund(c: C, refundId: string, input: { outcome: "succeeded" | "failed"; note: string }, o: { actor: string; now?: Date }) {
  const now = o.now ?? new Date()
  const first = (await svc(c).listBillingRefunds({ id: refundId }, { take: 1 }))[0]
  if (!first) throw new FouladError("not_found", "Refund not found", { reason: "refund_not_found" })
  return withTenantLock(c, first.tenant_id, async () => {
    const row = (await svc(c).listBillingRefunds({ id: refundId }, { take: 1 }))[0]
    if (row.status !== "pending") {
      if (row.status === input.outcome && String(row.provider_status ?? row.failure_reason ?? "").includes("manual_close")) return { ...(await refundResult(c, row, true)), closed: false }
      throw new FouladError("conflict", `The refund is ${row.status}`, { reason: "refund_not_pending", status: row.status })
    }
    if (!row.failure_reason) throw new FouladError("conflict", "Only a refund flagged for review can be closed by hand", { reason: "refund_not_in_review" })
    if (input.outcome === "succeeded" && NEEDS_CORRECTION.includes(row.failure_reason)) throw new FouladError("conflict", "This refund does not match Tap's refund and must be corrected, not closed as succeeded", { reason: "needs_correction", failure_reason: row.failure_reason })
    const note = input.note.trim().slice(0, 200)
    if (input.outcome === "succeeded") await settleRefundLocked(c, row, null, now, { provider_status: `manual_close: ${note}`.slice(0, 250) })
    else await svc(c).updateBillingRefunds({ id: row.id, status: "failed", provider_status: "manual_close", failure_reason: `manual_close: ${note}`.slice(0, 300), settled_at: now })
    return { ...(await refundResult(c, row, false)), closed: true }
  })
}

/* ---------------------------------------------------------------- chargebacks, as Tap reports them */

/**
 * A platform admin records the outcome of a dispute that Tap reported in its payout file or dispute download (Tap sends no
 * dispute webhook and has no dispute charge status: see tap-billing.ts TAP_CHARGE_REVERSAL_STATUSES). `lost`: the charge was charged
 * back, so the whole remaining amount is reversed once (reverseChargedInvoiceLocked). `won`: Tap released the dispute (the payout
 * file's Dispute_Release sheet), so the funds are back: a ledger adjustment returns the amount, the credit note is voided and
 * refunded_total is recomputed. A released chargeback does not reinstate the plan; an admin does that on purpose.
 */
export async function recordChargeback(c: C, chargeId: string, outcome: "lost" | "won", o: { actor: string; now?: Date }) {
  const now = o.now ?? new Date()
  const [inv] = await svc(c).listBillingInvoices({ payment_reference: chargeId, provider: "tap", status: "paid" }, { take: 1 })
  if (!inv || inv.kind === "credit_note") throw new FouladError("not_found", "No paid subscription invoice for this charge", { reason: "charge_not_found" })
  return withTenantLock(c, inv.tenant_id, async () => {
    if (outcome === "lost") return { tenant_id: inv.tenant_id, invoice_id: inv.id, ...(await reverseChargedInvoiceLocked(c, inv.id, { id: chargeId }, now)) }
    const row = (await svc(c).listBillingRefunds({ idempotency_key: `chargeback:${chargeId}` }, { take: 1 }))[0]
    if (!row || row.status !== "succeeded") throw new FouladError("conflict", "No recorded chargeback for this charge", { reason: "chargeback_not_recorded" })
    const fresh = await adminInvoice(c, inv.id)
    const replayed = row.provider_status === RELEASED
    if (!replayed) await svc(c).updateBillingRefunds({ id: row.id, provider_status: RELEASED })
    const ref = `dispute_release:${chargeId}`
    const [back] = await svc(c).listBillingLedgerEntries({ invoice_id: inv.id, kind: "adjustment", reference: ref }, { take: 1 })
    if (!back) await svc(c).createBillingLedgerEntries({ tenant_id: inv.tenant_id, invoice_id: inv.id, kind: "adjustment", mode: inv.mode, currency_code: fresh.currency_code, amount: fmtMoney(row.amount, fresh.currency_code), reference: ref, actor: o.actor, provider: "tap", occurred_at: now })
    if (row.credit_note_id) await svc(c).updateBillingInvoices({ id: row.credit_note_id, status: "void", voided_at: now })
    const kept = (await svc(c).listBillingRefunds({ invoice_id: inv.id, status: "succeeded" }, { take: 1000 })).filter((r: any) => r.provider_charge_id === fresh.payment_reference && r.provider_status !== RELEASED)
    await svc(c).updateBillingInvoices({ id: inv.id, refunded_total: fmtMoney(kept.reduce((a: any, r: any) => MathBN.add(a, r.amount), MathBN.convert(0)), fresh.currency_code) })
    return { tenant_id: inv.tenant_id, invoice_id: inv.id, result: "released", refund_id: row.id, replayed }
  })
}
