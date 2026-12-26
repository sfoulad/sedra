import { AsyncLocalStorage } from "node:async_hooks"
import { ContainerRegistrationKeys, MathBN, Modules } from "@medusajs/framework/utils"
import { capturePaymentWorkflow } from "@medusajs/medusa/core-flows"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { FouladError } from "./errors"
import { withOrderCreditLock } from "./order-credit-lock"
import { inquireProviderCapture, type CaptureInquiry } from "./payment-capture-inquiry"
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
 *  5. No blind retry. An attempt left `in_flight` (crash) or `uncertain` (the provider's answer was lost, timed out or unclear) blocks every later
 *     capture of that payment until it is RECONCILED: first the capture rows (a capture that is already recorded is claimed, not repeated), then
 *     the provider is asked (payment-capture-inquiry.ts). The provider shows the money: the capture is recorded exactly once. The provider shows
 *     no capture: the attempt is `failed` and a retry may capture. The provider cannot be asked: the attempt stays `uncertain`, an audit entry
 *     is written, and the request is refused with 409 `capture_uncertain` (not retryable until a person or the reconciler resolves it).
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
async function readPayment(c: any, paymentId: string): Promise<PaymentRow | null> {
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
 * Resolves one unresolved attempt (in_flight or uncertain). The caller holds the payment capture lock. Order of evidence:
 *   1. a capture row of this payment, created since the attempt began, not claimed by another attempt, for the attempt's amount: claimed;
 *   2. the provider's own answer (payment-capture-inquiry.ts): captured -> the capture is recorded exactly once; not captured -> failed;
 *   3. no answer: stays uncertain, audited, and surfaced.
 */
export async function reconcileCaptureAttempt(c: any, attempt: any, opts: { by?: string } = {}): Promise<"succeeded" | "failed" | "uncertain"> {
  const payment = await readPayment(c, attempt.payment_id)
  const base = { reconcile_count: Number(attempt.reconcile_count ?? 0) + 1, last_reconciled_at: new Date() }
  if (!payment) { await settle(c, attempt, { ...base, state: "failed", finished_at: new Date(), resolution: "payment_not_found" }); return "failed" }
  const caps = await readCaptures(c, payment.id)
  const claimed = new Set((await listAttempts(c, payment.id)).filter((x) => x.capture_id).map((x) => x.capture_id))
  const before = new Set<string>(Array.isArray(attempt.capture_ids_before) ? attempt.capture_ids_before : [])
  const found = caps.find((x) => !before.has(x.id) && !claimed.has(x.id) && MathBN.eq(MathBN.convert(x.amount), MathBN.convert(String(attempt.amount))))
  if (found) {
    await settle(c, attempt, { ...base, state: "succeeded", capture_id: found.id, finished_at: new Date(), resolution: "capture_row_found", last_error: null })
    await audit(c, `capture-recovered:${attempt.id}`, attempt.tenant_id, "recovered", "success", { attempt_id: attempt.id, payment_id: payment.id, capture_id: found.id, resolution: "capture_row_found", by: opts.by ?? "system" })
    return "succeeded"
  }
  const inquiry: CaptureInquiry = await inquireProviderCapture(c, payment)
  if (inquiry.state === "captured") {
    // The provider holds the money and Sedra has no capture: record it, once, under the attempt that is already ours.
    try {
      // The provider already holds the money, so it is NOT asked to capture again: Medusa records the capture row only (`is_captured`).
      await insideGuard.run({ attemptId: attempt.id }, () => recordConfirmedCapture(c, payment, String(attempt.amount), attempt.captured_by))
      const after = await readCaptures(c, payment.id)
      const mine = after.find((x) => !before.has(x.id) && !claimed.has(x.id))
      await settle(c, attempt, { ...base, state: "succeeded", capture_id: mine?.id ?? null, provider_ref: inquiry.provider_ref ?? null, finished_at: new Date(), resolution: "provider_inquiry_captured", last_error: null })
      await audit(c, `capture-recovered:${attempt.id}`, attempt.tenant_id, "recovered", "success", { attempt_id: attempt.id, payment_id: payment.id, capture_id: mine?.id ?? null, resolution: "provider_inquiry_captured", by: opts.by ?? "system" })
      return "succeeded"
    } catch (e: any) {
      await settle(c, attempt, { ...base, state: "uncertain", last_error: String(e?.message ?? e).slice(0, 300) })
      await audit(c, `capture-uncertain:${attempt.id}`, attempt.tenant_id, "uncertain", "failed", { attempt_id: attempt.id, payment_id: payment.id, reason: "provider_captured_but_not_recorded", message: String(e?.message ?? e).slice(0, 200) })
      return "uncertain"
    }
  }
  if (inquiry.state === "not_captured") {
    await settle(c, attempt, { ...base, state: "failed", finished_at: new Date(), resolution: "provider_inquiry_not_captured", provider_ref: inquiry.provider_ref ?? attempt.provider_ref ?? null, last_error: inquiry.detail ?? null })
    return "failed"
  }
  await settle(c, attempt, { ...base, state: "uncertain", last_error: inquiry.detail ?? "provider_unknown" })
  await audit(c, `capture-uncertain:${attempt.id}`, attempt.tenant_id, "uncertain", "failed", { attempt_id: attempt.id, payment_id: payment.id, provider_id: payment.provider_id, amount: attempt.amount, reason: inquiry.detail ?? "provider_unknown" })
  return "uncertain"
}

/** Records a capture the provider has confirmed, without asking the provider again: the capture row, the order transaction (as capture-payment does), and `payment.captured`. */
async function recordConfirmedCapture(c: any, payment: PaymentRow, amount: string, capturedBy: string | null | undefined) {
  const mod: any = c.resolve(Modules.PAYMENT)
  const before = new Set((await readCaptures(c, payment.id)).map((x) => x.id))
  await mod.capturePayment({ payment_id: payment.id, amount: Number(amount), captured_by: capturedBy ?? undefined, is_captured: true })
  const made = (await readCaptures(c, payment.id)).find((x) => !before.has(x.id))
  if (made && payment.order_id) {
    const order: any = c.resolve(Modules.ORDER)
    const existing = await order.listOrderTransactions({ order_id: payment.order_id, reference: "capture", reference_id: made.id }, { take: 1 })
    if (!existing.length) await order.addOrderTransactions([{ order_id: payment.order_id, amount: Number(amount), currency_code: payment.currency_code, reference: "capture", reference_id: made.id }] as any)
  }
  await c.resolve(Modules.EVENT_BUS).emit({ name: "payment.captured", data: { id: payment.id } })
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
  const key = captureAttemptKey({ tenantId, paymentId: first.id, idempotencyKey: req.idempotencyKey, amount: req.amount })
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
  if (same) return replay(c, payment, same)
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
    if (mine) {
      // The capture is recorded; a step after it failed. The money is recorded, the attempt is closed as succeeded, the caller sees the error.
      await settle(c, intent, { state: "succeeded", capture_id: mine.id, finished_at: new Date(), resolution: "post_capture_step_failed", last_error: String(e?.message ?? e).slice(0, 300) }).catch(() => undefined)
      throw e
    }
    if (isLockTimeout(e) || !isDefiniteRefusal(e)) {
      await settle(c, intent, { state: "uncertain", last_error: String(e?.message ?? e).slice(0, 300) }).catch(() => undefined)
      await audit(c, `capture-uncertain:${intent.id}`, tenantId, "uncertain", "failed", { attempt_id: intent.id, payment_id: payment.id, provider_id: payment.provider_id, amount, reason: "provider_answer_lost_or_unclear", message: String(e?.message ?? e).slice(0, 200) })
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
export function installPaymentCaptureGuard(container: any) {
  const mod: any = container.resolve(Modules.PAYMENT)
  if (!mod || typeof mod.capturePayment !== "function" || mod.__sedraCaptureGuard) return
  const original = mod.capturePayment.bind(mod)
  mod.capturePayment = async (data: any, sharedContext?: any) => {
    if (insideGuard.getStore() || data?.is_captured) return original(data, sharedContext)
    const a = ambient.getStore() ?? {}
    const r = await guardedCapture(container, { paymentId: data.payment_id, amount: data.amount ?? null, capturedBy: data.captured_by ?? null, entryPoint: a.entryPoint ?? "module", idempotencyKey: a.idempotencyKey ?? null, tenantId: a.tenantId ?? null }, () => original(data, sharedContext))
    return r.payment
  }
  mod.__sedraCaptureGuard = true
}

/* ------------------------------------------------------------------------------------------------------ the sweep */

export const CAPTURE_RECONCILE_AFTER_MS = 5 * 60_000
export const CAPTURE_RECONCILE_BATCH = 25

/**
 * Bounded recovery sweep: finds attempts that are in_flight or uncertain for longer than `olderThanMs`, takes each payment's lock and reconciles
 * it (capture rows, then provider inquiry). At most `limit` attempts per run, oldest first, each once; never a blind retry: an attempt only
 * becomes a capture when the provider shows the money, and one the provider cannot answer for stays uncertain and audited for a person.
 * Returns counts for the job heartbeat.
 */
export async function reconcileOpenCaptures(c: any, now: Date = new Date(), o: { olderThanMs?: number; limit?: number } = {}) {
  const cutoff = new Date(now.getTime() - (o.olderThanMs ?? CAPTURE_RECONCILE_AFTER_MS))
  const open: any[] = await attempts(c).listPaymentCaptureAttempts({ state: ["in_flight", "uncertain"], started_at: { $lt: cutoff } }, { order: { started_at: "ASC" }, take: o.limit ?? CAPTURE_RECONCILE_BATCH })
  const out = { checked: 0, succeeded: 0, failed: 0, uncertain: 0, busy: 0 }
  for (const a of open) {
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
    }
  }
  return out
}
