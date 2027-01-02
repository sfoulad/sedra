import { AsyncLocalStorage } from "node:async_hooks"
import { ContainerRegistrationKeys, MathBN, Modules, MedusaError } from "@medusajs/framework/utils"
import { capturePaymentWorkflow } from "@medusajs/medusa/core-flows"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { FouladError } from "./errors"
import { withOrderCreditLock } from "./order-credit-lock"
import { inquireProviderCapture, isGatewayProvider, type CaptureInquiry } from "./payment-capture-inquiry"
import { amountWithin, captureAttemptId, captureAttemptKey, remainingToCapture } from "./payment-capture-key"
import { isLockTimeout, refundLockKey } from "./refund-lock"

/**
 * THE choke point of every payment capture (docs/contracts/payments.md, "Capture"; lock order in docs/contracts/order-credit-lock.md).
 *
 * What it guarantees, for one payment, across processes and entry points:
 *  1. Serialisation. The whole read-check-capture-record runs inside the per-payment advisory lock `sedra:payment-capture:<tenant>:<payment>`
 *     (after the order credit lock of the payment's order, when it has one). The state it checks is re-read from the committed rows inside
 *     the lock, never taken from the caller. A request that cannot get the lock in time is refused with the retryable 409
 *     `refund_in_progress` (nothing was changed).
 *  2. Intent before provider. A `foulad_payment_capture_attempt` row (state in_flight) is committed BEFORE the provider is asked. A crash
 *     between the provider call and the database write therefore leaves a row that proves a capture may have happened.
 *  3. Idempotency. One live attempt per (tenant, payment, attempt key) is enforced by a UNIQUE index; the key is derived by
 *     payment-capture-key.ts. A repeated request returns the first attempt's result (`replayed: true`) and never captures, emits an event or
 *     calls the provider again. Entry points that name no amount capture "the rest": they share the key `full`, so staff, webhook, device,
 *     redirect confirmation and retries of one payment collapse into one capture.
 *  4. Amount. The capture is refused unless it fits what is left of the authorised amount (exact decimals, MathBN): 409 `capture_exceeds_authorized`.
 *  5. No blind retry, and the provider decides. An attempt left `in_flight` (crash) or `uncertain` (the provider's answer was lost, timed out or
 *     unclear) blocks every later capture of that payment until it is RECONCILED. For a gateway provider the provider is asked FIRST
 *     (payment-capture-inquiry.ts), also when a capture row exists: Medusa commits the capture row before it calls the provider, so a row alone
 *     does not show that the provider took the money. The provider shows the money for the attempt's exact amount: the capture is finished
 *     exactly once (a missing row is recorded; an existing row gets its `captured_at`, collection totals, order transaction and
 *     `payment.captured`). The provider gives a definitive negative answer: a row left by the interrupted capture is removed (as Medusa does when
 *     the provider refuses) and the attempt is `failed`, so a retry may capture. Anything else (cannot be asked, still pending, UNKNOWN,
 *     not found, another amount) leaves the attempt `uncertain`, audited and listed for a person, and asked again by the sweep. A provider with
 *     no state outside Sedra (offline, sandbox) is completed only when Medusa's own step demonstrably finished (`captured_at` set or the
 *     collection total includes the row); otherwise the interrupted row is removed and the attempt is `failed`.
 *
 * Lock order (documented in order-credit-lock.md): order credit keys (sorted) -> booking/refund keys -> payment capture key. The capture key is
 * taken last and no code takes an order key while holding it, so no cycle can form. Outbox rows are written after, by the subscriber.
 */
export type CaptureEntryPoint = "offline_record" | "device_dispense" | "booking_deposit" | "admin_route" | "webhook" | "payment_return" | "approval" | "reconciler" | "module"

export type CaptureRequest = {
  paymentId: string
  /** Decimal amount to capture; omitted = all that is left of the authorisation. */
  amount?: number | string | null
  capturedBy?: string | null
  entryPoint: CaptureEntryPoint
  /** The caller's own idempotency key (offline record, approval), or a natural identity such as `vend:<id>`. */
  idempotencyKey?: string | null
  /** When set, the payment must belong to this tenant (tenant isolation); otherwise it is derived from the payment. */
  tenantId?: string | null
}

export type CaptureResult = { payment: any; capture_id: string | null; attempt_id: string | null; replayed: boolean; state: "succeeded" }

/** Ambient request context (set by an entry point; read by the module-level wrapper that guards Medusa's own routes). */
type Ambient = { entryPoint?: CaptureEntryPoint; idempotencyKey?: string | null; tenantId?: string | null }
const ambient = new AsyncLocalStorage<Ambient>()
const insideGuard = new AsyncLocalStorage<{ attemptId: string }>()
export const withCaptureContext = <T>(a: Ambient, fn: () => Promise<T>) => ambient.run(a, fn)
export const insideCaptureGuard = () => !!insideGuard.getStore()

/**
 * The payment-level lock IS the canonical per-payment key (`sedra:refund:<payment id>`, refund-lock.ts), the one orders.refund, the Medusa
 * route middleware (order-mutation-lock.ts) and the locked webhook subscriber (payment-webhook-lock.ts) already take after the order key.
 * No second key: a capture, a refund and a webhook of one payment exclude each other, and a call made inside any of those joins the hold.
 */
export const paymentCaptureKey = (paymentId: string) => refundLockKey(paymentId)

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const attempts = (c: any) => c.resolve(MERCHANT_PAYMENTS_MODULE) as any

type PaymentRow = { id: string; provider_id: string; currency_code: string; amount: string; captured_at: Date | null; canceled_at: Date | null; payment_collection_id: string; payment_session_id: string | null; data: any; tenant_id: string | null; order_id: string | null }
type CaptureRow = { id: string; amount: string; created_at: Date; created_by: string | null }

/** Committed state of a payment, its tenant and order (the order is what the credit lock needs). */
export async function readPayment(c: any, paymentId: string): Promise<PaymentRow | null> {
  const { rows } = await pg(c).raw(
    `select p.id, p.provider_id, p.currency_code, p.amount::text as amount, p.captured_at, p.canceled_at, p.payment_collection_id, p.payment_session_id, p.data,
        coalesce(
          (select l.foulad_tenant_id from order_payment_collection opc join "order" o on o.id = opc.order_id
             join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
            where opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null limit 1),
          (select b.tenant_id from foulad_booking b where b.payment_collection_id = p.payment_collection_id and b.deleted_at is null limit 1),
          (select l.foulad_tenant_id from cart_payment_collection cpc join cart ca on ca.id = cpc.cart_id
             join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = ca.sales_channel_id and l.deleted_at is null
            where cpc.payment_collection_id = p.payment_collection_id and cpc.deleted_at is null limit 1)
        ) as tenant_id,
        (select opc.order_id from order_payment_collection opc where opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null limit 1) as order_id
       from payment p where p.id = ? and p.deleted_at is null`, [paymentId])
  return rows[0] ?? null
}

async function readCaptures(c: any, paymentId: string): Promise<CaptureRow[]> {
  const { rows } = await pg(c).raw(`select id, amount::text as amount, created_at, created_by from capture where payment_id = ? and deleted_at is null order by created_at, id`, [paymentId])
  return rows
}

const sumOf = (cs: CaptureRow[]) => cs.reduce((t, x) => MathBN.add(t, MathBN.convert(x.amount)), MathBN.convert(0)).toString()

/** Runs `fn` holding the per-payment capture lock (and the order credit lock of the payment's order first). Joins a hold the chain already has. */
export function withPaymentCaptureLock<T>(c: any, tenantId: string, paymentId: string, orderId: string | null, fn: () => Promise<T>, waitMs?: number): Promise<T> {
  return withOrderCreditLock(c, tenantId, orderId ? [orderId] : [], fn, { extraKeys: [paymentCaptureKey(paymentId)], waitMs })
}

/* ------------------------------------------------------------------------------------------------------------ audit */

async function audit(c: any, key: string, tenantId: string | null, kind: string, status: "failed" | "success", detail: Record<string, unknown>) {
  try {
    const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
    const [seen] = await gov.listAuditLogs({ idempotency_key: key }, { take: 1 })
    if (seen) return
    await gov.createAuditLogs({
      actor_type: "system", actor_id: "system:payment-capture", tenant_id: tenantId, capability: `payments.capture.${kind}`, action_class: "sensitive", status, channel: "system.payment-capture",
      input_redacted: detail as any, result_summary: null, error: status === "failed" ? kind : null, idempotency_key: key, duration_ms: 0,
    })
  } catch (e: any) {
    try { c.resolve("logger")?.error?.(`[sedra] capture audit write failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

/**
 * One audit row per attempt and reason: a repeated check that finds the same thing adds nothing (the attempt row counts the checks and dates
 * the last one), and any new reason is recorded. Refused requests and people's decisions are audited every time, elsewhere.
 */
const uncertainAuditKey = (attemptId: string, reason: string) => `capture-uncertain:${attemptId}:${reason}`.slice(0, 200)

/* ------------------------------------------------------------------------------------------------------- the state */

const settle = (c: any, a: any, patch: Record<string, unknown>) => attempts(c).updatePaymentCaptureAttempts({ id: a.id, ...patch })
const listAttempts = async (c: any, paymentId: string): Promise<any[]> => (await attempts(c).listPaymentCaptureAttempts({ payment_id: paymentId }, { order: { attempt_no: "ASC" }, take: 1000 }))

/** An error that is a definite "the provider did not take the money" (a refusal before or by the provider), as opposed to a lost or unclear answer. */
export function isDefiniteRefusal(e: any): boolean {
  const t = e?.type ?? e?.cause?.type
  if (e instanceof FouladError) return true
  return t === "invalid_data" || t === "not_allowed" || t === "not_found"
}

const uncertainError = (attemptId: string, why: string) =>
  new FouladError("conflict", "A capture of this payment is being confirmed with the provider. Nothing more is captured until it is resolved", { reason: "capture_uncertain", retryable: false, needs_review: true, attempt_id: attemptId, state: why })

/**
 * Resolves one unresolved attempt (in_flight or uncertain). The caller holds the payment capture lock. See the header, guarantee 5.
 * Never captures through the provider: the provider is only asked (read-only) and a confirmed capture is only recorded.
 */
export async function reconcileCaptureAttempt(c: any, attempt: any, opts: { by?: string; inquiry?: CaptureInquiry } = {}): Promise<"succeeded" | "failed" | "uncertain"> {
  const payment = await readPayment(c, attempt.payment_id)
  const base = { reconcile_count: Number(attempt.reconcile_count ?? 0) + 1, last_reconciled_at: new Date() }
  if (!payment) { await settle(c, attempt, { ...base, state: "failed", finished_at: new Date(), resolution: "payment_not_found" }); return "failed" }
  const caps = await readCaptures(c, payment.id)
  const claimed = new Set((await listAttempts(c, payment.id)).filter((x) => x.capture_id).map((x) => x.capture_id))
  const before = new Set<string>(Array.isArray(attempt.capture_ids_before) ? attempt.capture_ids_before : [])
  const found = caps.find((x) => !before.has(x.id) && !claimed.has(x.id) && MathBN.eq(MathBN.convert(x.amount), MathBN.convert(String(attempt.amount))))
  const by = opts.by ?? "system"
  const succeeded = async (resolution: string, captureId: string | null, providerRef?: string | null) => {
    await settle(c, attempt, { ...base, state: "succeeded", capture_id: captureId, ...(providerRef ? { provider_ref: providerRef } : {}), finished_at: new Date(), resolution, last_error: null })
    await audit(c, `capture-recovered:${attempt.id}`, attempt.tenant_id, "recovered", "success", { attempt_id: attempt.id, payment_id: payment.id, capture_id: captureId, resolution, by })
    return "succeeded" as const
  }
  const failed = async (resolution: string, providerRef?: string | null, detail?: string | null) => {
    await settle(c, attempt, { ...base, state: "failed", finished_at: new Date(), resolution, provider_ref: providerRef ?? attempt.provider_ref ?? null, last_error: detail ?? null })
    return "failed" as const
  }
  const uncertain = async (reason: string, message?: string) => {
    await settle(c, attempt, { ...base, state: "uncertain", last_error: (message ?? reason).slice(0, 300) })
    await audit(c, uncertainAuditKey(attempt.id, reason), attempt.tenant_id, "uncertain", "failed", { attempt_id: attempt.id, payment_id: payment.id, provider_id: payment.provider_id, amount: attempt.amount, reason })
    return "uncertain" as const
  }

  // A provider with no state outside Sedra: a capture row counts only when Medusa's own step after it demonstrably finished.
  if (found && !isGatewayProvider(payment.provider_id)) {
    if (await captureRowRecorded(c, payment, caps, found)) {
      await finishRecordedCapture(c, payment, caps)
      return succeeded("capture_row_found", found.id)
    }
    await removeInterruptedCapture(c, payment, found)
    return failed("interrupted_capture_removed")
  }

  // A gateway provider is asked first, whatever the capture rows say (a provider with no outside state answers from Sedra's own rows: no row, no capture).
  const inquiry: CaptureInquiry = opts.inquiry ?? (await inquireProviderCapture(c, payment))
  if (inquiry.state === "captured") {
    if (inquiry.captured_amount !== undefined && !MathBN.eq(MathBN.convert(inquiry.captured_amount), MathBN.convert(String(attempt.amount)))) return uncertain("amount_differs_from_attempt", `provider took ${inquiry.captured_amount}, attempt ${attempt.amount}`)
    try {
      if (found) {
        await finishRecordedCapture(c, payment, caps)
        return await succeeded("provider_inquiry_captured_row_found", found.id, inquiry.provider_ref)
      }
      // The provider already holds the money, so it is NOT asked to capture again: Medusa records the capture row only (`is_captured`).
      const madeId = await insideGuard.run({ attemptId: attempt.id }, () => recordConfirmedCapture(c, payment, String(attempt.amount), attempt.captured_by, claimed, before))
      return await succeeded("provider_inquiry_captured", madeId, inquiry.provider_ref)
    } catch (e: any) {
      return uncertain("provider_captured_but_not_recorded", String(e?.message ?? e))
    }
  }
  if (inquiry.state === "not_captured") {
    if (found) {
      // A capture that Medusa recorded as finished contradicts a negative answer: a person decides.
      if (await captureRowRecorded(c, payment, caps, found)) return uncertain("provider_answer_contradicts_recorded_capture", inquiry.detail ?? undefined)
      try { await removeInterruptedCapture(c, payment, found) } catch (e: any) { return uncertain("interrupted_capture_not_removed", String(e?.message ?? e)) }
      return failed("provider_inquiry_not_captured_row_removed", inquiry.provider_ref, inquiry.detail)
    }
    return failed("provider_inquiry_not_captured", inquiry.provider_ref, inquiry.detail)
  }
  return uncertain(inquiry.detail ?? "provider_unknown")
}

/** The committed capture row this attempt may have made: not there when it started, claimed by no other attempt, of its exact amount. */
export async function captureRowOfAttempt(c: any, attempt: any): Promise<CaptureRow | null> {
  const caps = await readCaptures(c, attempt.payment_id)
  const claimed = new Set((await listAttempts(c, attempt.payment_id)).filter((x) => x.capture_id).map((x) => x.capture_id))
  const before = new Set<string>(Array.isArray(attempt.capture_ids_before) ? attempt.capture_ids_before : [])
  return caps.find((x) => !before.has(x.id) && !claimed.has(x.id) && MathBN.eq(MathBN.convert(x.amount), MathBN.convert(String(attempt.amount)))) ?? null
}

/**
 * Closes an open attempt as not captured on the decision of two people (payment-capture-resolution.ts): the row an interrupted capture left
 * is removed and the attempt is failed. Nothing is sent to the provider and nothing is retried. The caller holds the payment capture lock.
 */
export async function closeAttemptNotCaptured(c: any, attempt: any, resolution: string) {
  const payment = (await readPayment(c, attempt.payment_id))!
  const found = await captureRowOfAttempt(c, attempt)
  // Last line of defence, whatever the caller checked: a recorded capture is never removed.
  if (found && (await captureRowRecorded(c, payment, await readCaptures(c, payment.id), found))) throw new FouladError("conflict", "Sedra has recorded this capture", { reason: "capture_recorded" })
  if (found) await removeInterruptedCapture(c, payment, found)
  await settle(c, attempt, { state: "failed", finished_at: new Date(), last_reconciled_at: new Date(), resolution })
}

/** Whether Medusa finished recording this row, for a whole or a part capture: the step after it ran, or the order has its transaction. */
async function captureRowRecorded(c: any, payment: PaymentRow, caps: CaptureRow[], row: CaptureRow): Promise<boolean> {
  if (await captureStepFinished(c, payment, caps)) return true
  const { rows } = await pg(c).raw(`select 1 from order_transaction where reference = 'capture' and reference_id = ? and deleted_at is null limit 1`, [row.id])
  return !!rows[0]
}

export async function attemptCaptureRecorded(c: any, attempt: any): Promise<boolean> {
  const payment = await readPayment(c, attempt.payment_id)
  const row = payment ? await captureRowOfAttempt(c, attempt) : null
  return !!row && captureRowRecorded(c, payment!, await readCaptures(c, attempt.payment_id), row)
}

const unresolved = () => new FouladError("conflict", "A capture of this payment is not resolved yet. Resolve it before refunding or cancelling", { reason: "capture_unresolved", retryable: false, needs_review: true })

/** Money does not go back, and an order is not cancelled, while a capture of it is open: what was captured is not known yet. */
export async function assertNoOpenCapture(c: any, of: { paymentId: string } | { orderId: string }) {
  const [where, id] = "paymentId" in of
    ? ["a.payment_id = ?", of.paymentId]
    : ["a.payment_id in (select p.id from payment p join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null where opc.order_id = ?)", of.orderId]
  const { rows } = await pg(c).raw(`select 1 from foulad_payment_capture_attempt a where a.deleted_at is null and a.state in ('in_flight', 'uncertain') and ${where} limit 1`, [id])
  if (rows[0]) throw unresolved()
}

/** Medusa recorded the whole capture: it sets `captured_at` (a full capture) or updates the collection's captured total only after the provider step. */
async function captureStepFinished(c: any, payment: PaymentRow, caps: CaptureRow[]): Promise<boolean> {
  if (payment.captured_at) return true
  const { rows } = await pg(c).raw(`select coalesce(captured_amount, 0)::text as captured from payment_collection where id = ?`, [payment.payment_collection_id])
  return !!rows[0] && MathBN.gte(MathBN.convert(rows[0].captured), MathBN.convert(sumOf(caps)))
}

/** Medusa's own cleanup when the provider step does not finish: the capture row goes, and the collection total is recomputed from the rows that remain. */
async function removeInterruptedCapture(c: any, payment: PaymentRow, row: CaptureRow) {
  const mod: any = c.resolve(Modules.PAYMENT)
  await mod.deleteCaptures({ id: row.id })
  await refreshCollection(c, payment)
}

const refreshCollection = async (c: any, payment: PaymentRow) => { await (c.resolve(Modules.PAYMENT) as any).maybeUpdatePaymentCollection_?.(payment.payment_collection_id, {}) }

/** The order transaction a capture adds (idempotent by the capture id, as capture-payment does). */
async function ensureOrderTransaction(c: any, payment: PaymentRow, captureId: string, amount: string) {
  if (!payment.order_id) return
  const order: any = c.resolve(Modules.ORDER)
  const existing = await order.listOrderTransactions({ order_id: payment.order_id, reference: "capture", reference_id: captureId }, { take: 1 })
  if (!existing.length) await order.addOrderTransactions([{ order_id: payment.order_id, amount: Number(amount), currency_code: payment.currency_code, reference: "capture", reference_id: captureId }] as any)
}

/**
 * Finishes a capture whose row is committed and whose money the provider holds: `captured_at` (when the rows cover the authorised amount), the
 * collection's totals, the order transaction and `payment.captured`. Each step is idempotent, so a repeat after a crash is safe.
 */
async function finishRecordedCapture(c: any, payment: PaymentRow, caps: CaptureRow[]) {
  if (!payment.captured_at && MathBN.gte(MathBN.convert(sumOf(caps)), MathBN.convert(payment.amount))) await pg(c).raw(`update payment set captured_at = now() where id = ? and captured_at is null`, [payment.id])
  await refreshCollection(c, payment)
  for (const x of caps) await ensureOrderTransaction(c, payment, x.id, x.amount)
  await c.resolve(Modules.EVENT_BUS).emit({ name: "payment.captured", data: { id: payment.id } })
}

/** Records a capture the provider has confirmed, without asking the provider again. Returns the id of the capture row it made. */
async function recordConfirmedCapture(c: any, payment: PaymentRow, amount: string, capturedBy: string | null | undefined, claimed: Set<string>, before: Set<string>): Promise<string | null> {
  const mod: any = c.resolve(Modules.PAYMENT)
  const known = new Set((await readCaptures(c, payment.id)).map((x) => x.id))
  await mod.capturePayment({ payment_id: payment.id, amount: Number(amount), captured_by: capturedBy ?? undefined, is_captured: true })
  const made = (await readCaptures(c, payment.id)).find((x) => !known.has(x.id) && !before.has(x.id) && !claimed.has(x.id))
  if (made) await ensureOrderTransaction(c, payment, made.id, amount)
  await c.resolve(Modules.EVENT_BUS).emit({ name: "payment.captured", data: { id: payment.id } })
  return made?.id ?? null
}

async function runWorkflow(c: any, paymentId: string, amount: string | null, capturedBy: string | null | undefined) {
  const { result } = await capturePaymentWorkflow(c).run({ input: { payment_id: paymentId, ...(amount !== null ? { amount: Number(amount) } : {}), captured_by: capturedBy ?? undefined } as any })
  return result as any
}

/* ------------------------------------------------------------------------------------------------------ the guard */

/**
 * Captures a payment through the guard. `run` performs the actual capture when none is recorded yet (default: Medusa's capture workflow, which
 * also records the order transaction and emits `payment.captured`); the module-level wrapper passes the module's own method instead.
 */
export async function guardedCapture(c: any, req: CaptureRequest, run?: (amount: string) => Promise<any>): Promise<CaptureResult> {
  const first = await readPayment(c, req.paymentId)
  if (!first) throw new FouladError("not_found", "Payment not found", { reason: "payment_not_found" })
  if (req.tenantId && first.tenant_id && req.tenantId !== first.tenant_id) throw new FouladError("not_found", "Payment not found", { reason: "payment_not_found" })
  // A provider notification carries the session amount, and a redelivery repeats it: it means "capture what is left of this session", so it is the
  // same request as any other capture of the rest (key `full`) and a redelivery after the capture is a replay, not a refusal.
  if (req.entryPoint === "webhook" && req.amount !== undefined && req.amount !== null && req.amount !== "" && MathBN.eq(MathBN.convert(req.amount as any), MathBN.convert(first.amount))) req = { ...req, amount: null }
  const tenantId = first.tenant_id ?? req.tenantId ?? "unscoped"
  const key = captureAttemptKey({ tenantId, paymentId: first.id, idempotencyKey: req.idempotencyKey, amount: req.amount, authorised: first.amount })
  return withPaymentCaptureLock(c, tenantId, first.id, first.order_id, () => locked(c, req, tenantId, key, run))
}

async function locked(c: any, req: CaptureRequest, tenantId: string, key: string, run?: (amount: string) => Promise<any>): Promise<CaptureResult> {
  // Everything below is re-read from committed rows inside the lock.
  let all = await listAttempts(c, req.paymentId)
  const open = () => all.find((a) => a.state === "in_flight" || a.state === "uncertain")
  const stuck = open()
  if (stuck) {
    const outcome = await reconcileCaptureAttempt(c, stuck, { by: `request:${req.entryPoint}` })
    if (outcome === "uncertain") throw uncertainError(stuck.id, "uncertain")
    all = await listAttempts(c, req.paymentId)
  }
  const payment = (await readPayment(c, req.paymentId))!
  const caps = await readCaptures(c, payment.id)
  const same = all.find((a) => a.attempt_key === key && a.state === "succeeded")
  if (same) {
    // The key names one request: the same key with another amount is a different request and is refused, never answered with the first result.
    if (key !== "full" && req.amount !== undefined && req.amount !== null && req.amount !== "" && !MathBN.eq(MathBN.convert(req.amount as any), MathBN.convert(String(same.amount))))
      throw new FouladError("idempotency_conflict", "This idempotency key was already used for a capture of another amount", { reason: "idempotency_conflict", captured_amount: String(same.amount) })
    return replay(c, payment, same)
  }
  if (payment.canceled_at) throw new FouladError("conflict", "This payment was cancelled", { reason: "payment_canceled" })
  const left = remainingToCapture(payment.amount, sumOf(caps))
  const amount = req.amount === undefined || req.amount === null || req.amount === "" ? left : MathBN.convert(req.amount as any).toString()
  if (!MathBN.gt(MathBN.convert(amount), 0)) {
    // Nothing is left: a request for "the rest" is satisfied by what is there (idempotent); a fixed amount is refused.
    if (key === "full" && caps.length) return replay(c, payment, { capture_id: caps[caps.length - 1].id, id: null })
    throw new FouladError("conflict", "Nothing is left to capture on this payment", { reason: "capture_exceeds_authorized", remaining: left })
  }
  // Already fully captured (a provider that captures at authorize, for example the sandbox) and the request is for exactly what is captured: it is satisfied,
  // as Medusa's own no-op was. No capture, no event. Any other amount is still refused below.
  if (MathBN.eq(left, 0) && caps.length && MathBN.eq(MathBN.convert(amount), MathBN.convert(sumOf(caps)))) return replay(c, payment, { capture_id: caps[caps.length - 1].id, id: null })
  if (!amountWithin(amount, left)) throw new FouladError("conflict", "The capture is more than what is left of the authorised amount", { reason: "capture_exceeds_authorized", remaining: left })
  const attemptNo = all.reduce((m, a) => Math.max(m, Number(a.attempt_no)), 0) + 1
  const id = captureAttemptId(payment.id, attemptNo)
  const intent = await attempts(c).createPaymentCaptureAttempts({
    id, tenant_id: tenantId, payment_id: payment.id, attempt_no: attemptNo, attempt_key: key, entry_point: req.entryPoint, state: "in_flight", amount, currency_code: payment.currency_code,
    provider_id: payment.provider_id, captured_by: req.capturedBy ?? null, capture_ids_before: caps.map((x) => x.id), started_at: new Date(),
  })
  let out: any
  try {
    out = await insideGuard.run({ attemptId: intent.id }, () => (run ? run(amount) : runWorkflow(c, payment.id, req.amount === undefined || req.amount === null || req.amount === "" ? null : amount, req.capturedBy)))
  } catch (e: any) {
    const after = await readCaptures(c, payment.id).catch(() => [] as CaptureRow[])
    const mine = after.find((x) => !caps.some((b) => b.id === x.id))
    // A row alone is not proof: Medusa commits it before it asks the provider. Only a row whose own steps finished (`captured_at` set, or the
    // collection total including it) closes the attempt as captured; any other row leaves the attempt uncertain, for the inquiry to decide.
    if (mine && (await captureStepFinished(c, payment, after).catch(() => false))) {
      // The capture is recorded; a step after it failed. The money is recorded, the attempt is closed as succeeded, the caller sees the error.
      await settle(c, intent, { state: "succeeded", capture_id: mine.id, finished_at: new Date(), resolution: "post_capture_step_failed", last_error: String(e?.message ?? e).slice(0, 300) }).catch(() => undefined)
      throw e
    }
    if (mine) {
      await settle(c, intent, { state: "uncertain", last_error: String(e?.message ?? e).slice(0, 300) }).catch(() => undefined)
      await audit(c, uncertainAuditKey(intent.id, "capture_row_without_finished_step"), tenantId, "uncertain", "failed", { attempt_id: intent.id, payment_id: payment.id, provider_id: payment.provider_id, amount, reason: "capture_row_without_finished_step", message: String(e?.message ?? e).slice(0, 200) })
      throw uncertainError(intent.id, "uncertain")
    }
    if (isLockTimeout(e) || !isDefiniteRefusal(e)) {
      await settle(c, intent, { state: "uncertain", last_error: String(e?.message ?? e).slice(0, 300) }).catch(() => undefined)
      await audit(c, uncertainAuditKey(intent.id, "provider_answer_lost_or_unclear"), tenantId, "uncertain", "failed", { attempt_id: intent.id, payment_id: payment.id, provider_id: payment.provider_id, amount, reason: "provider_answer_lost_or_unclear", message: String(e?.message ?? e).slice(0, 200) })
      throw uncertainError(intent.id, "uncertain")
    }
    await settle(c, intent, { state: "failed", finished_at: new Date(), last_error: String(e?.message ?? e).slice(0, 300), resolution: "refused" }).catch(() => undefined)
    throw e
  }
  const done = await readCaptures(c, payment.id)
  const created = done.find((x) => !caps.some((b) => b.id === x.id))
  // If this write fails (or the process dies here) the attempt stays in_flight with the capture recorded: the next request or the reconciler claims it.
  await settle(c, intent, { state: "succeeded", capture_id: created?.id ?? null, finished_at: new Date(), resolution: "captured" })
  return { payment: out, capture_id: created?.id ?? null, attempt_id: intent.id, replayed: false, state: "succeeded" }
}

async function replay(c: any, payment: PaymentRow, a: { id: string | null; capture_id: string | null }): Promise<CaptureResult> {
  const p = await c.resolve(Modules.PAYMENT).retrievePayment(payment.id, { relations: ["captures"] })
  return { payment: p, capture_id: a.capture_id ?? null, attempt_id: a.id, replayed: true, state: "succeeded" }
}

/** Entry point API: capture with the caller's context (entry point, key) merged over the ambient one. */
export function capturePaymentGuarded(c: any, req: CaptureRequest, run?: (amount: string) => Promise<any>): Promise<CaptureResult> {
  const a = ambient.getStore() ?? {}
  return guardedCapture(c, { ...req, idempotencyKey: req.idempotencyKey ?? a.idempotencyKey ?? null, tenantId: req.tenantId ?? a.tenantId ?? null }, run)
}

/**
 * Guards Medusa's own capture paths (the admin capture route, the payment webhook, process-payment) by wrapping the payment module's
 * `capturePayment` on the application's instance (installed once per process by the `*` API middleware: Medusa's capture routes and the payment webhook are HTTP). A call made by the guard itself passes straight through; an automatic capture at
 * authorisation (`is_captured`) passes through too: its payment row is created in the same transaction, so no other request can see it, and
 * the UNIQUE index IDX_payment_payment_session_id_unique allows one payment per session.
 */
export function asMedusaError(e: FouladError) {
  const details = e.details as { reason?: string } | undefined
  return Object.assign(new MedusaError(e.code === "invalid_input" ? MedusaError.Types.INVALID_DATA : MedusaError.Types.NOT_ALLOWED, e.message, details?.reason), { details })
}

export function installPaymentCaptureGuard(container: any) {
  const mod: any = container.resolve(Modules.PAYMENT)
  if (!mod || typeof mod.capturePayment !== "function" || mod.__sedraCaptureGuard) return
  const original = mod.capturePayment.bind(mod)
  mod.capturePayment = async (data: any, sharedContext?: any) => {
    if (insideGuard.getStore() || data?.is_captured) return original(data, sharedContext)
    const a = ambient.getStore() ?? {}
    try {
      const r = await guardedCapture(container, { paymentId: data.payment_id, amount: data.amount ?? null, capturedBy: data.captured_by ?? null, entryPoint: a.entryPoint ?? "module", idempotencyKey: a.idempotencyKey ?? null, tenantId: a.tenantId ?? null }, () => original(data, sharedContext))
      return r.payment
    } catch (e) {
      // Medusa's own route knows only its own errors: without this a refusal of the guard reaches the admin caller as an unexplained 500.
      throw a.entryPoint === "admin_route" && e instanceof FouladError ? asMedusaError(e) : e
    }
  }
  // Every refund, whichever route or workflow asks for it, goes through this module method.
  if (typeof mod.refundPayment === "function") {
    const refund = mod.refundPayment.bind(mod)
    mod.refundPayment = async (data: any, sharedContext?: any) => {
      if (!insideGuard.getStore()) await assertNoOpenCapture(container, { paymentId: data.payment_id })
      return refund(data, sharedContext)
    }
  }
  mod.__sedraCaptureGuard = true
}

/* ------------------------------------------------------------------------------------------------------ the sweep */

export const CAPTURE_RECONCILE_AFTER_MS = 5 * 60_000
export const CAPTURE_RECONCILE_BATCH = 25
/** An attempt the provider could not answer for is asked again no sooner than this. */
export const CAPTURE_RECONCILE_COOLDOWN_MS = 5 * 60_000

const switchedOn = (v: string | undefined) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim())

/**
 * The recovery sweep is OFF unless SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED is set, and SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP (the emergency kill
 * switch) always wins. Both are honoured in production. Off does not weaken the guard: an open attempt still blocks every new capture of its
 * payment until a request asks the provider or people resolve it (payment-capture-resolution.ts).
 */
export const captureSweepEnabled = (env: Record<string, string | undefined> = process.env) =>
  switchedOn(env.SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED) && !switchedOn(env.SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP)

/**
 * Bounded recovery sweep: finds attempts that are in_flight or uncertain for longer than `olderThanMs`, takes each payment's lock and reconciles
 * it (provider inquiry first for a gateway provider, then the capture rows; see reconcileCaptureAttempt). At most `limit` attempts per run, in
 * one queue ordered by how long each has waited (since its last check, or since it started when never checked), each only after its cooldown:
 * neither attempts the provider cannot answer for nor a stream of new ones can starve the rest. `halted` is asked before every attempt, so a
 * kill switch stops a run part way. Never a blind retry: an attempt only becomes a capture when the provider shows the money, and one the
 * provider cannot answer for stays uncertain and audited for a person. Returns counts for the job heartbeat.
 */
export async function reconcileOpenCaptures(c: any, now: Date = new Date(), o: { olderThanMs?: number; limit?: number; cooldownMs?: number; halted?: () => boolean } = {}) {
  const cutoff = new Date(now.getTime() - (o.olderThanMs ?? CAPTURE_RECONCILE_AFTER_MS))
  const cooled = new Date(now.getTime() - (o.cooldownMs ?? CAPTURE_RECONCILE_COOLDOWN_MS))
  const limit = o.limit ?? CAPTURE_RECONCILE_BATCH
  const { rows: open } = await pg(c).raw(
    `select id, payment_id, tenant_id from foulad_payment_capture_attempt
      where deleted_at is null and state in ('in_flight', 'uncertain') and started_at < ? and (last_reconciled_at is null or last_reconciled_at < ?)
      order by coalesce(last_reconciled_at, started_at), id limit ?`, [cutoff, cooled, limit])
  const out = { checked: 0, succeeded: 0, failed: 0, uncertain: 0, busy: 0 }
  for (const a of open) {
    if (o.halted?.()) break
    out.checked++
    try {
      const p = await readPayment(c, a.payment_id)
      const tenant = p?.tenant_id ?? a.tenant_id
      const r = await withPaymentCaptureLock(c, tenant, a.payment_id, p?.order_id ?? null, async () => {
        const [fresh] = await attempts(c).listPaymentCaptureAttempts({ id: a.id }, { take: 1 })
        if (!fresh || !["in_flight", "uncertain"].includes(fresh.state)) return null
        return reconcileCaptureAttempt(c, fresh, { by: "system:capture-reconciler" })
      })
      if (r) out[r]++
    } catch (e: any) {
      if (e?.details?.reason === "refund_in_progress") out.busy++
      else out.uncertain++
      // A row that is busy or throws still goes to the back of the line.
      await attempts(c).updatePaymentCaptureAttempts({ id: a.id, last_reconciled_at: new Date() }).catch(() => undefined)
    }
  }
  return out
}

/**
 * The attempts a person has to look at: in_flight or uncertain, oldest first. Read-only, scoped to one business (the reconciliation report
 * shows it as `open_captures`). Nothing here resolves an attempt: that is the sweep, or an owner decision (docs/payments.md).
 */
export async function listOpenCaptureAttempts(c: any, tenantId: string, limit = 50) {
  let rows: any[]
  try { rows = await attempts(c).listPaymentCaptureAttempts({ tenant_id: tenantId, state: ["in_flight", "uncertain"] }, { order: { started_at: "ASC" }, take: limit }) } catch { return [] }
  return rows.map((a) => ({ attempt_id: a.id, payment_id: a.payment_id, state: a.state, entry_point: a.entry_point, amount: a.amount, currency_code: a.currency_code, provider_id: a.provider_id, started_at: a.started_at, last_reconciled_at: a.last_reconciled_at ?? null, reconcile_count: Number(a.reconcile_count ?? 0), reason: a.last_error ?? null }))
}
