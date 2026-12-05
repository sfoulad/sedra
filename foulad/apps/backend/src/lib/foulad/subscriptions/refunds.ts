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
import { assertTapUsable, createTapRefund, isReversedCharge, reportedFeeRefund, retrieveTapRefund, tapRefundState, TapTransportError } from "./tap-billing"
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

/** True when Tap reports the charge as reversed (tap-billing.ts `TAP_CHARGE_REVERSAL_STATUSES`). */
export const isChargeReversed = isReversedCharge

export type RefundInput = { amount?: string; reason: string; end_subscription: boolean }

export const refundView = (r: any) => ({
  id: r.id, invoice_id: r.invoice_id, tenant_id: r.tenant_id, status: r.status as "pending" | "succeeded" | "failed", provider: r.provider, provider_refund_id: r.provider_refund_id ?? null,
  provider_status: r.provider_status ?? null, source: r.source, amount: r.amount, currency_code: r.currency_code, reason: r.reason, end_subscription: r.end_subscription === true,
  subscription_ended: r.subscription_ended === true, credit_note_id: r.credit_note_id ?? null, failure_reason: r.failure_reason ?? null, mode: r.mode,
  created_at: r.created_at ?? null, settled_at: r.settled_at ?? null,
})

/** What can still be refunded on a paid invoice: total less the settled refunds and the pending ones (a pending refund holds its amount). */
async function refundable(c: C, inv: any): Promise<string> {
  const rows = await svc(c).listBillingRefunds({ invoice_id: inv.id, status: ["pending", "succeeded"] }, { take: 1000 })
  const held = rows.reduce((s: any, r: any) => MathBN.add(s, r.amount), MathBN.convert(0))
  return fmtMoney(MathBN.sub(inv.total, held), inv.currency_code)
}

const requestHash = (invoiceId: string, i: RefundInput) => crypto.createHash("sha256").update(JSON.stringify([invoiceId, i.amount ?? null, i.reason, i.end_subscription])).digest("hex")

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
    if (row.status === "succeeded" && row.credit_note_id) return row
    let providerId = row.provider_refund_id as string | null
    if (!providerId) {
      const r = await createTapRefund({ charge_id: row.provider_charge_id, amount: row.amount, currency_code: row.currency_code, reason: row.reason, refund_id: row.id, tenant_id: row.tenant_id, invoice_id: row.invoice_id, webhook_url: WEBHOOK_URL() })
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
export async function settleRefundLocked(c: C, row: any, tapRefund: any | null, now: Date): Promise<any> {
  if (row.status === "succeeded" && row.credit_note_id) return row
  const state = tapRefund ? tapRefundState(tapRefund.status) : "succeeded" // a chargeback has no provider refund object
  if (tapRefund) {
    const bad = String(tapRefund.charge_id ?? "") !== row.provider_charge_id ? "charge_mismatch"
      : String(tapRefund.currency ?? "").toLowerCase() !== row.currency_code.toLowerCase() ? "currency_mismatch"
        : fmtMoney(Number(tapRefund.amount), row.currency_code) !== fmtMoney(row.amount, row.currency_code) ? "amount_mismatch" : null
    if (bad) return svc(c).updateBillingRefunds({ id: row.id, provider_status: String(tapRefund.status ?? ""), failure_reason: bad })
  }
  const providerStatus = tapRefund ? String(tapRefund.status ?? "") : "REVERSED"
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
  let note: any = (await svc(c).listBillingInvoices({ tenant_id: inv.tenant_id, period: `cn-${row.id}`, status: { $ne: "void" } }, { take: 1 }))[0]
  for (let attempt = 0; !note && attempt < 5; attempt++) {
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
  const [entry] = await svc(c).listBillingLedgerEntries({ invoice_id: inv.id, kind: "refund", reference }, { take: 1 })
  if (!entry) await svc(c).createBillingLedgerEntries({ tenant_id: inv.tenant_id, invoice_id: inv.id, kind: "refund", mode: inv.mode, currency_code: cur, amount: neg(amount, cur), reference, actor: row.requested_by, provider: "tap", ...fees, occurred_at: now })
  const total = fmtMoney(MathBN.add(inv.refunded_total ?? "0", amount), cur)
  await svc(c).updateBillingInvoices({ id: inv.id, refunded_total: total })

  // Does this end the paid period? A refund of the latest paid period's full amount always does (a chargeback is the full
  // amount); a partial refund follows what the admin asked for (end_subscription).
  const [latest] = await svc(c).listBillingInvoices({ tenant_id: inv.tenant_id, status: "paid", kind: { $ne: "credit_note" } }, { take: 1, order: { paid_at: "DESC" } })
  const fullOfLatest = !MathBN.lt(total, inv.total) && latest?.id === inv.id
  // A stray-charge refund (a capture that could not be applied) never ends a period: nothing was granted for it.
  const stray = String(row.idempotency_key ?? "").startsWith("stray:")
  const ends = !stray && (fullOfLatest || (row.source === "admin" && row.end_subscription === true))
  let ended = false
  if (ends) {
    const ev: SubscriptionEvent = { provider: "tap", provider_event_id: `${reference}:REFUNDED`, tenant_id: inv.tenant_id, provider_subscription_id: subscriptionId(inv.account_id), type: "refunded", occurred_at: now.toISOString(), live: inv.mode === "live" }
    const r = await applyResolved(c, inv.tenant_id, ev, now)
    ended = r.outcome === "applied"
  }
  return svc(c).updateBillingRefunds({ id: row.id, status: "succeeded", provider_status: providerStatus, failure_reason: null, credit_note_id: note.id, fee_refunded: feeBack, subscription_ended: ended, settled_at: now })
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
  const [inv] = await svc(c).listBillingInvoices({ payment_reference: String(refund.charge_id ?? ""), provider: "tap", status: "paid" }, { take: 1 })
  if (!inv || inv.kind === "credit_note") return { received: true, result: "ignored", reason: "invoice_not_found" }
  if (refund.metadata?.tenant_id !== undefined && refund.metadata.tenant_id !== inv.tenant_id) throw new FouladError("forbidden", "The refund does not belong to this invoice's business", { reason: "tenant_mismatch" })
  return withTenantLock(c, inv.tenant_id, async () => {
    const byProvider = (await svc(c).listBillingRefunds({ provider: "tap", provider_refund_id: String(refund.id) }, { take: 1 }))[0]
    const ours = !byProvider && typeof refund.reference?.merchant === "string" ? (await svc(c).listBillingRefunds({ id: refund.reference.merchant, invoice_id: inv.id }, { take: 1 }))[0] : null
    const stray = !byProvider && !ours ? (await svc(c).listBillingRefunds({ idempotency_key: `stray:${String(refund.charge_id ?? "")}` }, { take: 1 }))[0] : null
    let row = byProvider ?? ours ?? stray
    if (row && !row.provider_refund_id) row = await svc(c).updateBillingRefunds({ id: row.id, provider_refund_id: String(refund.id) })
    if (row?.status === "succeeded" && row.credit_note_id) return { received: true, result: "replayed", tenant_id: inv.tenant_id, invoice_id: inv.id, refund_id: row.id }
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
  if (row?.status === "succeeded" && row.credit_note_id) return { result: "replayed", refund_id: row.id }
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
  if (inv.status !== "paid" || inv.payment_reference !== String(charge.id)) return { result: "ignored", reason: "invoice_not_paid_by_this_charge" }
  const key = `stray:${charge.id}`
  let row = (await svc(c).listBillingRefunds({ idempotency_key: key }, { take: 1 }))[0]
  if (row?.status === "succeeded" && row.credit_note_id) return { result: "replayed", refund_id: row.id }
  if (!row) {
    const left = await refundable(c, inv)
    if (!MathBN.gt(left, 0)) return { result: "ignored", reason: "nothing_to_refund" }
    row = await svc(c).createBillingRefunds({
      tenant_id: inv.tenant_id, invoice_id: inv.id, account_id: inv.account_id, provider: "tap", mode: inv.mode, source: "provider_refund", provider_refund_id: `stray:${charge.id}`, provider_charge_id: String(charge.id),
      currency_code: inv.currency_code, amount: left, reason: "Charge could not be applied to a plan; refunded in full", status: "pending", end_subscription: false, idempotency_key: key, request_hash: key, requested_by: ACTOR,
    })
  }
  const done = await settleRefundLocked(c, row, null, now)
  return { result: done.status, refund_id: done.id }
}
