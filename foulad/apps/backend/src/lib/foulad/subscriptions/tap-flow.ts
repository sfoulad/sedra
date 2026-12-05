import crypto from "crypto"
import { MathBN } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../../modules/billing"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { BUSINESS_MODULE } from "../../../modules/business"
import { TENANT_MODULE } from "../../../modules/tenant"
import { adminInvoice, createInvoice, issueInvoice, priceOf, recordProviderPayment, voidInvoice } from "../billing"
import { FouladError } from "../errors"
import { PUBLIC_API } from "../gateway-runtime"
import { addCycle, DAY_MS } from "./lifecycle"
import { prorate } from "./proration"
import { getProvider } from "./providers"
import { applyResolved, load, subscriptionView, withTenantLock, type ChangeInput, type ChangeResult } from "./service"
import {
  assertTapUsable, chargeSavedMethod, isChargeId, isNotCapturedCharge, refundCharge, retrieveCharge, savedMethodOf, TAP_BILLING_FEE_RATE, TAP_RETRY_DAYS, TAP_RETRY_TOLERANCE_MS, tapWebhookHashValid, TapTransportError, verifyCharge,
  type TapInvoice, type TapPaymentMethod,
} from "./tap-billing"
import type { Cycle, SubscriptionEvent, SubscriptionEventType } from "./types"

/**
 * Tap as the primary billing provider (platform billing). Sedra drives the recurring charges itself: the first purchase
 * is a customer-initiated hosted charge (3DS, card saved); renewals and upgrade prorations are merchant-initiated
 * charges on the saved method. Every result counts only after the charge is read back from Tap with the invoice's exact
 * amount and currency. All functions with "Locked" in the name run while the caller holds the business lock.
 */
type C = any
const svc = (c: C) => c.resolve(BILLING_MODULE)
const WEBHOOK_URL = () => `${PUBLIC_API()}/sedra/billing/webhooks/tap`
export const DEFAULT_RETURN_URL = "https://sedra.one/app/billing"
const ACTOR = "system:tap-billing"
const ym = (d: Date) => d.toISOString().slice(0, 7)
const subscriptionId = (accountId: string) => `tap:${accountId}`
const HOSTED_STALE_DAYS = 7

const asTapInvoice = (i: any): TapInvoice => ({ id: i.id, number: i.number, tenant_id: i.tenant_id, account_id: i.account_id, total: i.total, currency_code: i.currency_code })
const lineOf = (i: any) => (Array.isArray(i.lines) ? i.lines[0] : null) ?? {}

/** invoice kind -> normalized event type */
const EVENT_OF: Record<string, SubscriptionEventType> = { initial: "purchased", upgrade_new_period: "purchased", proration: "plan_changed", renewal: "renewed" }

async function planRecord(c: C, code: string) {
  const [p] = await c.resolve(BUSINESS_MODULE).listPlans({ code, status: "active" }, { take: 1, order: { version: "DESC" } })
  if (!p) throw new FouladError("not_found", "Plan not found", { reason: "plan_not_found" })
  return p
}

/* ---------------------------------------------------------------- stray captures */

/**
 * Records an alert in the audit log (operations.failed shows `failed` entries) once per charge, so a replayed webhook does
 * not repeat it.
 */
export async function raiseAlert(c: C, key: string, tenantId: string | null, kind: string, detail: Record<string, unknown>) {
  try {
    const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
    const [seen] = await gov.listAuditLogs({ idempotency_key: key }, { take: 1 })
    if (seen) return
    await gov.createAuditLogs({
      actor_type: "system", actor_id: ACTOR, tenant_id: tenantId, capability: `billing.subscription.${kind}`, action_class: "sensitive", status: "failed", channel: "system.tap-billing",
      input_redacted: detail as any, result_summary: null, error: kind, idempotency_key: key, duration_ms: 0,
    })
  } catch (e: any) {
    try { c.resolve("logger")?.error?.(`[sedra] billing alert write failed: ${e?.message ?? e}`) } catch { /* no logger */ }
  }
}

const strayRefundKey = (chargeId: string) => `sub-charge-refunded:${chargeId}`
/** Tap's own wording for a charge that has no refundable amount left. Matched on the error text only; no field is assumed. */
const tapSaysAlreadyRefunded = (e: unknown) => e instanceof FouladError && (e.details as any)?.reason === "tap_declined" && /already[^.]{0,30}refund|fully refunded|refund[^.]{0,30}already/i.test(e.message)

async function strayRefundRecorded(c: C, chargeId: string): Promise<boolean> {
  try { return (await c.resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ idempotency_key: strayRefundKey(chargeId) }, { take: 1 })).length > 0 } catch { return false }
}

/** Records (once per charge) that the stray charge's refund was issued, as a success entry beside the alert. */
async function markStrayRefunded(c: C, tenantId: string, detail: Record<string, unknown>) {
  try {
    if (await strayRefundRecorded(c, String(detail.charge_id))) return
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "system", actor_id: ACTOR, tenant_id: tenantId, capability: "billing.subscription.stray_charge_refunded", action_class: "sensitive", status: "success", channel: "system.tap-billing",
      input_redacted: detail as any, result_summary: null, error: null, idempotency_key: strayRefundKey(String(detail.charge_id)), duration_ms: 0,
    })
  } catch { /* the refund itself is the record in Tap; a missing marker only means the next redelivery asks Tap again */ }
}

/**
 * A captured charge landed on an invoice that cannot take it (already paid by another charge, void, or not open): the
 * business paid for nothing. Raises an alert and refunds the whole charge through the Tap transport (idempotent per charge;
 * the live path is refused by the charging guard, so today this is sandbox only). Never silent.
 */
async function refundStray(c: C, inv: any, charge: any, reason: string): Promise<"issued" | "failed"> {
  const detail = { charge_id: charge.id, invoice_id: inv.id, amount: charge.amount, currency: charge.currency, invoice_status: inv.status, reason }
  await raiseAlert(c, `sub-charge-alert:${charge.id}`, inv.tenant_id, "charge_not_applied", detail)
  // A redelivered webhook finds the refund already issued: success, never a second request and never a false refund_failed.
  if (await strayRefundRecorded(c, charge.id)) return "issued"
  // An admin already returns (or returned) this very charge: never a second Tap refund request for it.
  if ((await svc(c).listBillingRefunds({ provider_charge_id: String(charge.id), source: "admin", status: ["pending", "succeeded"] }, { take: 1 })).length) return "issued"
  try {
    await refundCharge(String(charge.id), Number(charge.amount), String(charge.currency), reason)
    await markStrayRefunded(c, inv.tenant_id, detail)
    return "issued"
  } catch (e) {
    // Tap answering "already refunded" (for example the refund made earlier, before the marker was written) is the same success.
    if (tapSaysAlreadyRefunded(e)) { await markStrayRefunded(c, inv.tenant_id, detail); return "issued" }
    await raiseAlert(c, `sub-charge-refund-failed:${charge.id}`, inv.tenant_id, "refund_failed", detail)
    return "failed"
  }
}

/**
 * Voids an invoice only when no charge for it can still land. The charge is re-read first: captured means settle instead of
 * voiding; a merchant-initiated charge that is still pending means "in flight" and nothing is voided. A customer-initiated
 * hosted page that was never paid may be voided; if it is paid later the capture is refunded (refundStray).
 */
async function safeVoid(c: C, invoice: any, now: Date): Promise<"voided" | "settled" | "in_flight" | "closed"> {
  const fresh = await adminInvoice(c, invoice.id)
  if (fresh.status !== "open" && fresh.status !== "draft") return "closed"
  if (fresh.provider === "tap" && isChargeId(fresh.provider_charge_id)) {
    let charge: any
    try { charge = await retrieveCharge(fresh.provider_charge_id) } catch { return "in_flight" } // cannot tell: do not void
    const check = verifyCharge(charge, asTapInvoice(fresh))
    if (check.ok) { await settleLocked(c, fresh, charge, now); return "settled" }
    if (check.state === "pending" && (fresh.attempts ?? 0) > 0 && !fresh.payment_url) return "in_flight"
  }
  await voidInvoice(c, fresh.id, { checked: true })
  return "voided"
}

/** Has this invoice's last failed attempt already been counted (first_failed_at, next retry time, payment_failed event)? */
function failureAccounted(inv: any): boolean {
  const k = inv.attempts ?? 0
  if (k < 1 || !inv.first_failed_at) return false
  const off = TAP_RETRY_DAYS[k - 1]
  const cur = inv.next_attempt_at ? new Date(inv.next_attempt_at).getTime() : null
  if (off === undefined) return cur === null
  return cur !== null && Math.abs(cur - (new Date(inv.first_failed_at).getTime() + off * DAY_MS)) < 1000
}

/* ---------------------------------------------------------------- settling a charge */

/**
 * Settles one charge against one invoice (business lock held). The charge must have been re-read from Tap. Records the
 * payment with the fee, saves the payment method a card-saving charge leaves, and applies the matching lifecycle event.
 * Replays are no-ops: a paid invoice with the same charge only re-applies its (idempotent) event.
 */
export async function settleLocked(c: C, invoiceRow: any, charge: any, now: Date): Promise<{ result: "paid" | "replayed" | "pending" | "failed" | "invoice_not_open" | "duplicate_payment"; reason?: string; event?: unknown; refund?: "issued" | "failed" }> {
  const check = verifyCharge(charge, asTapInvoice(invoiceRow))
  if (!check.ok) return { result: check.state, reason: check.reason }
  const inv = await adminInvoice(c, invoiceRow.id)
  let replayed = false
  if (inv.status === "paid") {
    if (inv.payment_reference !== charge.id) {
      const refund = await refundStray(c, inv, charge, "duplicate_payment")
      // The duplicate was never booked as received: book its receipt and refund as a net-zero pair, traceable to the charge (refunds.ts).
      if (refund === "issued") await require("./refunds").recordStrayRefundLocked(c, inv.id, charge, now)
      return { result: "duplicate_payment", reason: "invoice_already_paid_by_another_charge", refund }
    }
    replayed = true
  } else if (inv.status !== "open") {
    const refund = await refundStray(c, inv, charge, `invoice_${inv.status}`)
    if (refund === "issued") await require("./refunds").recordStrayRefundLocked(c, inv.id, charge, now)
    return { result: "invoice_not_open", reason: inv.status, refund }
  }
  if (!replayed) await recordProviderPayment(c, inv.id, { method: "tap", reference: String(charge.id), provider: "tap", fee: { amount: null, estimate_rate: TAP_BILLING_FEE_RATE } }, ACTOR)
  await svc(c).updateBillingInvoices({ id: inv.id, provider_charge_id: String(charge.id), next_attempt_at: null })

  const account = (await svc(c).listBillingAccounts({ id: inv.account_id }, { take: 1 }))[0]
  const saved = savedMethodOf(charge)
  if (saved && (saved.kind === "benefit" || charge.customer_initiated !== false || !account.payment_method)) await svc(c).updateBillingAccounts({ id: account.id, payment_method: saved })
  const line = lineOf(inv)
  const type = EVENT_OF[inv.kind ?? "initial"] ?? "purchased"
  const ev: SubscriptionEvent = {
    provider: "tap", provider_event_id: `${charge.id}:CAPTURED`, tenant_id: inv.tenant_id, provider_subscription_id: subscriptionId(account.id), type,
    plan_code: line.plan_code, cycle: line.cycle, ...(type !== "plan_changed" && line.service_end ? { period_end: line.service_end } : {}),
    occurred_at: now.toISOString(), live: assertTapUsable().mode === "live",
  }
  const event = await applyResolved(c, inv.tenant_id, ev, now)
  // Money must never be held against a plan that was not applied (a capture after the grace expired, or a proration on a business
  // that fell to Start): it ends in the paid plan or in a refund. A plan that is the paid one (also when already applied) is fine.
  // Also on a replay (a redelivered webhook), so a refund whose books failed to post is completed; every step is idempotent per charge.
  if ((event as any)?.outcome !== "applied" && (event as any)?.to_plan_code !== line.plan_code) {
    const refund = await refundStray(c, inv, charge, `plan_not_applied_${(event as any)?.to_plan_code ?? "unknown"}`)
    // The refund reverses the books too: credit note, ledger reversal and refunded_total, once per charge (refunds.ts).
    if (refund === "issued") await require("./refunds").recordStrayRefundLocked(c, inv.id, charge, now)
    return { result: replayed ? "replayed" : "paid", reason: "plan_not_applied", event, refund }
  }
  return { result: replayed ? "replayed" : "paid", event }
}

/** The admin void: an invoice with a charge is re-read from Tap first, so one with a pending or captured charge is never voided. */
export async function voidInvoiceChecked(c: C, id: string, now = new Date()) {
  const inv = await adminInvoice(c, id)
  return withTenantLock(c, inv.tenant_id, async () => {
    const r = await safeVoid(c, inv, now)
    if (r === "settled") throw new FouladError("conflict", "The payment for this invoice was captured, so it was settled instead of voided", { reason: "invoice_settled" })
    if (r === "in_flight") throw new FouladError("conflict", "A payment for this invoice is still being processed, so it cannot be voided", { reason: "payment_in_progress" })
    if (r === "closed") throw new FouladError("conflict", "Only draft or open invoices can be voided; paid invoices need a credit note", { reason: "invalid_state" })
    return adminInvoice(c, id)
  })
}

/* ---------------------------------------------------------------- first purchase and upgrades */

async function hostedLink(c: C, inv: any, account: any, payer: "card" | "benefit", returnUrl: string) {
  if (inv.payment_url) return { url: inv.payment_url as string, charge_id: inv.provider_charge_id as string }
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(inv.tenant_id)
  const instruction = await getProvider("tap").startPurchase({ tenant_id: inv.tenant_id }, { code: lineOf(inv).plan_code }, lineOf(inv).cycle, {
    invoice: { ...asTapInvoice(inv), payer, return_url: returnUrl, webhook_url: WEBHOOK_URL(), customer: { first_name: tenant.name, email: account.billing_email ?? undefined } },
  })
  if (instruction.kind !== "redirect") throw new FouladError("internal", "Unexpected Tap instruction")
  await svc(c).updateBillingInvoices({ id: inv.id, payment_url: instruction.url, provider_charge_id: instruction.charge_id ?? null })
  return { url: instruction.url, charge_id: instruction.charge_id }
}

/**
 * A purchase through Tap (business lock held). An initial purchase gets a hosted payment page. An upgrade is charged for the
 * rest of the period (prorate.ts) on the saved method at once; without a saved method, or when that charge fails, the
 * business gets the hosted page instead. Nothing changes the plan until the charge is read back from Tap as paid.
 */
export async function startTapChange(c: C, loaded: Awaited<ReturnType<typeof load>>, p: { input: ChangeInput; direction: "new" | "upgrade"; now: Date; key?: string }, view: typeof subscriptionView): Promise<ChangeResult> {
  assertTapUsable() // live (or no) mode is refused here by the charging guard, before anything is created
  const { account, state } = loaded
  const { input, now } = p
  const tenantId = account.tenant_id
  const plan = await planRecord(c, input.plan_code)
  const currency = account.currency_code
  const newPrice = priceOf(plan, input.cycle, currency)
  if (!newPrice) throw new FouladError("conflict", "This package has no price for that billing cycle", { reason: "plan_not_available" })
  const returnUrl = input.return_url ?? DEFAULT_RETURN_URL

  let kind = "initial"
  let line: { description: string; amount: string } | undefined
  let service = { start: now, end: addCycle(now, input.cycle) }
  // Only an ACTIVE, paid, unexpired period can be prorated. A past_due business has an unpaid period (nothing to credit and
  // nothing paid for): its upgrade is a fresh purchase at the full price of a new period, never a free or discounted one.
  const prorating = p.direction === "upgrade" && state.status === "active" && !!state.current_period_start && !!state.current_period_end && state.current_period_end > now
  if (prorating && state.current_period_start && state.current_period_end) {
    const cur = await planRecord(c, state.plan_code)
    const pr = prorate({ old_price: priceOf(cur, state.cycle, currency) ?? "0", new_price: newPrice, old_cycle: state.cycle, new_cycle: input.cycle, period_start: state.current_period_start, period_end: state.current_period_end, now, currency })
    kind = pr.mode === "same_cycle" ? "proration" : "upgrade_new_period"
    if (pr.mode === "same_cycle") service = { start: now, end: state.current_period_end }
    line = { description: `${plan.name} (${input.cycle}): upgrade from ${cur.name}, ${pr.remaining_days} of ${pr.period_days} days`, amount: pr.amount }
    if (MathBN.eq(pr.amount, 0)) {
      // Nothing to pay (for example the last day of the period): the upgrade applies at once.
      const ev: SubscriptionEvent = { provider: "tap", provider_event_id: `tap-free:${tenantId}:${p.key ?? crypto.randomUUID()}`, tenant_id: tenantId, provider_subscription_id: subscriptionId(account.id), type: EVENT_OF[kind], plan_code: input.plan_code, cycle: input.cycle, ...(kind === "upgrade_new_period" ? { period_end: service.end.toISOString() } : {}), occurred_at: now.toISOString(), live: false }
      await applyResolved(c, tenantId, ev, now)
      return { ...(await view(c, tenantId, now)), change: { action: "upgraded", effective: "now" } }
    }
  }

  // At most one open invoice per account for this purchase: reuse an identical one, void a stale or different one.
  const open = await svc(c).listBillingInvoices({ tenant_id: tenantId, status: ["draft", "open"], kind: ["initial", "proration", "upgrade_new_period", ...(state.status === "past_due" ? ["renewal"] : [])] }, { take: 20, order: { created_at: "DESC" } })
  let inv: any = null
  for (const o of open) {
    const l = lineOf(o)
    const same = o.kind !== "renewal" && l.plan_code === input.plan_code && l.cycle === input.cycle && o.kind === kind && (kind === "initial" || (line && l.amount === line.amount && Math.abs(now.getTime() - new Date(l.service_start ?? o.created_at).getTime()) < 2 * 3_600_000))
    if (same && !inv) { inv = o; continue }
    // Never void an invoice a charge may still land on: re-read it first (a capture settles it instead).
    const r = await safeVoid(c, o, now)
    if (r === "in_flight") throw new FouladError("conflict", "A payment for your subscription is still being processed. Try again shortly", { reason: "payment_in_progress" })
    if (r === "settled") return { ...(await view(c, tenantId, now)), change: { action: "payment_settled", effective: "none", invoice_id: o.id } }
  }
  if (!inv) {
    const n = (await svc(c).listBillingInvoices({ tenant_id: tenantId, kind: ["initial", "proration", "upgrade_new_period"] }, { take: 1000, withDeleted: true })).filter((x: any) => String(x.period).startsWith(ym(now))).length + 1
    const created = await createInvoice(c, tenantId, ym(now), ACTOR, { plan, cycle: input.cycle, service, period_key: `${ym(now)}-${kind === "initial" ? "i" : "p"}${n}`, line, force: true, kind, provider: "tap" })
    inv = (await svc(c).listBillingInvoices({ id: created.invoice.id }, { take: 1 }))[0]
  }
  if (inv.status === "draft") await issueInvoice(c, inv.id)
  inv = await adminInvoice(c, inv.id)

  // An upgrade on a saved card or Apple Pay token is charged now (merchant-initiated).
  const pm = account.payment_method as TapPaymentMethod | null
  const pending = async () => ({ ...(await view(c, tenantId, now)), change: { action: "payment_pending", effective: "requires_purchase" as const, invoice_id: inv.id } })
  if (prorating && pm && pm.auto_renew_supported === true) {
    // A charge for this invoice may already be in flight (a double submit, a slow answer): read it back before charging
    // again. Still pending means no second charge and no hosted link; captured means this upgrade is done.
    if (inv.status === "open" && (inv.attempts ?? 0) > 0 && isChargeId(inv.provider_charge_id) && !inv.payment_url) {
      let prev: any
      try { prev = await retrieveCharge(inv.provider_charge_id) } catch { throw new FouladError("unavailable", "Tap could not be reached. Try again", { reason: "tap_unavailable" }) }
      const ps = await settleLocked(c, inv, prev, now)
      if (ps.result === "paid" || ps.result === "replayed") return { ...(await view(c, tenantId, now)), change: { action: "upgraded", effective: "now", invoice_id: inv.id } }
      if (ps.result === "pending") return pending()
    }
    const attempt = (inv.attempts ?? 0) + 1
    try {
      const ch = await chargeSavedMethod(asTapInvoice(inv), pm, attempt, { webhook_url: WEBHOOK_URL() })
      await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt, provider_charge_id: ch.charge_id })
      const charge = await retrieveCharge(ch.charge_id)
      const s = await settleLocked(c, inv, charge, now)
      if (s.result === "paid" || s.result === "replayed") return { ...(await view(c, tenantId, now)), change: { action: "upgraded", effective: "now", invoice_id: inv.id } }
      if (s.result === "pending") return pending()
      await svc(c).updateBillingInvoices({ id: inv.id, first_failed_at: inv.first_failed_at ?? now })
    } catch (e) {
      if (e instanceof TapTransportError) throw new FouladError("unavailable", "Tap could not be reached. Try again", { reason: "tap_unavailable" })
      if (!(e instanceof FouladError) || (e.details as any)?.reason !== "tap_declined") throw e
    }
    inv = await adminInvoice(c, inv.id)
  }

  const link = await hostedLink(c, inv, account, input.payer ?? "card", returnUrl)
  return { ...(await view(c, tenantId, now)), change: { action: "purchase_started", effective: "requires_purchase", invoice_id: inv.id, instruction: { kind: "redirect", url: link.url, invoice_id: inv.id, charge_id: link.charge_id } } }
}

/* ---------------------------------------------------------------- renewals */

/**
 * One business's renewal step at `now` (business lock held): the renewal invoice for the period that just ended, then the
 * charge on the saved method; failures are retried on TAP_RETRY_DAYS after the first failure, inside the grace window.
 * A BENEFIT payer, or a business with no saved method, gets an open invoice with a pay link instead of a charge.
 * Safe to run any number of times: an attempt happens only when it is due and is claimed on the invoice.
 */
export async function renewTapAccountLocked(c: C, tenantId: string, now: Date): Promise<{ charged: boolean; failed: boolean }> {
  const none = { charged: false, failed: false }
  let cfg: ReturnType<typeof assertTapUsable>
  try { cfg = assertTapUsable() } catch { return none } // not configured, or live while charging is off: nothing is charged; the lifecycle lapses the period
  void cfg
  const loaded = await load(c, tenantId, now)
  const { account, state, ctx } = loaded
  if (state.provider !== "tap") return none
  const pm = account.payment_method as TapPaymentMethod | null

  let inv: any = null
  if (state.status === "active") {
    const end = state.current_period_end
    if (!end || end > now || state.cancel_at_period_end) return none
    const targetCode = state.scheduled_plan_code ?? state.plan_code
    if (targetCode === ctx.free_plan_code) return none
    const cycle = (state.scheduled_cycle ?? state.cycle) as Cycle
    const plan = await planRecord(c, targetCode)
    // "-r" keeps renewal invoices in their own period namespace, away from legacy calendar-month invoices (period "YYYY-MM").
    const created = await createInvoice(c, tenantId, ym(end), ACTOR, { plan, cycle, service: { start: end, end: addCycle(end, cycle) }, period_key: `${ym(end)}-r`, force: true, kind: "renewal", provider: "tap" })
    inv = (await svc(c).listBillingInvoices({ id: created.invoice.id }, { take: 1 }))[0]
    if (inv.status === "draft") await issueInvoice(c, inv.id)
    inv = await adminInvoice(c, inv.id)
  } else if (state.status === "past_due") {
    if (state.grace_ends_at && state.grace_ends_at <= now) return none
    ;[inv] = await svc(c).listBillingInvoices({ tenant_id: tenantId, kind: "renewal", status: "open" }, { take: 1, order: { created_at: "DESC" } })
    if (!inv) return none
  } else return none

  // A paid invoice whose lifecycle event was never applied (a crash between the two): apply it now.
  if (inv.status === "paid") {
    const r = await settleLocked(c, inv, await retrieveCharge(inv.payment_reference), now)
    return { charged: r.result === "paid" || r.result === "replayed", failed: false }
  }
  if (inv.status !== "open") return none

  // Only a method known to be reusable for merchant-initiated charges is charged automatically; anything else (BENEFIT, an
  // Apple Pay token Tap has not confirmed, no saved method) gets an open invoice with a customer-initiated pay link.
  if (!pm || pm.auto_renew_supported !== true) {
    await hostedLink(c, inv, account, pm?.kind === "benefit" ? "benefit" : "card", DEFAULT_RETURN_URL)
    return none
  }
  // A charge from an earlier attempt may still be in flight, or may have succeeded without us hearing: read it back BEFORE
  // anything else. Captured settles the invoice; still pending means no new attempt at all (never a second charge while one
  // is pending); failed and not yet counted is counted now (the retry waits for its day).
  if ((inv.attempts ?? 0) > 0 && isChargeId(inv.provider_charge_id)) {
    let prev: any
    try { prev = await retrieveCharge(inv.provider_charge_id) } catch { return none } // cannot tell: do not charge again
    const s = await settleLocked(c, inv, prev, now)
    if (s.result === "paid" || s.result === "replayed") return { charged: true, failed: false }
    if (s.result === "pending") return none
    if (!failureAccounted(inv)) return recordFailure(c, tenantId, state.status, account, inv, inv.attempts, now)
  }

  // Retries run on their days (a small tolerance so a slightly early daily job still picks one up).
  if (inv.next_attempt_at && new Date(inv.next_attempt_at).getTime() > now.getTime() + TAP_RETRY_TOLERANCE_MS) return none
  if ((inv.attempts ?? 0) > 0 && !inv.next_attempt_at) return none // every retry has been used

  const attempt = (inv.attempts ?? 0) + 1
  let outcome: "paid" | "pending" | "failed" = "failed"
  try {
    const ch = await chargeSavedMethod(asTapInvoice(inv), pm, attempt, { webhook_url: WEBHOOK_URL() })
    await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt, provider_charge_id: ch.charge_id })
    const s = await settleLocked(c, inv, await retrieveCharge(ch.charge_id), now)
    outcome = s.result === "paid" || s.result === "replayed" ? "paid" : s.result === "pending" ? "pending" : "failed"
  } catch (e) {
    // The answer is unknown (transport error): nothing is recorded, so the next run makes the same attempt again with the
    // same idempotency reference and Tap never charges twice.
    if (e instanceof TapTransportError) return none
    if (!(e instanceof FouladError) || (e.details as any)?.reason !== "tap_declined") throw e
    await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt })
  }
  if (outcome === "paid") return { charged: true, failed: false }
  if (outcome === "pending") return none // in flight: the next run re-reads this charge and never charges again meanwhile
  return recordFailure(c, tenantId, state.status, account, { ...inv, attempts: attempt }, attempt, now)
}

/** Counts a failed attempt: first failure time, the next retry day, and (from active) the payment_failed event. */
async function recordFailure(c: C, tenantId: string, status: string, account: any, inv: any, attempt: number, now: Date): Promise<{ charged: boolean; failed: boolean }> {
  const firstFailed = inv.first_failed_at ? new Date(inv.first_failed_at) : now
  const offset = TAP_RETRY_DAYS[attempt - 1]
  await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt, first_failed_at: firstFailed, next_attempt_at: offset === undefined ? null : new Date(firstFailed.getTime() + offset * DAY_MS) })
  if (status === "active") {
    await applyResolved(c, tenantId, { provider: "tap", provider_event_id: `tap-fail:${inv.id}:${attempt}`, tenant_id: tenantId, provider_subscription_id: subscriptionId(account.id), type: "payment_failed", occurred_at: now.toISOString(), live: false }, now)
  }
  return { charged: false, failed: true }
}

/**
 * Hosted payments whose webhook may have been lost: reads each pending hosted charge back from Tap and settles it when
 * captured; voids unpaid purchase invoices older than a week so their period is free again.
 */
export async function reconcileHostedCharges(c: C, now: Date, onlyTenantId?: string): Promise<{ settled: number; voided: number }> {
  try { assertTapUsable() } catch { return { settled: 0, voided: 0 } }
  const open = await svc(c).listBillingInvoices({ provider: "tap", status: "open", kind: ["initial", "proration", "upgrade_new_period"], ...(onlyTenantId ? { tenant_id: onlyTenantId } : {}) }, { take: 500 })
  const out = { settled: 0, voided: 0 }
  for (const inv of open) {
    try {
      await withTenantLock(c, inv.tenant_id, async () => {
        const fresh = await adminInvoice(c, inv.id)
        if (fresh.status !== "open") return
        if (fresh.provider_charge_id) {
          const s = await settleLocked(c, fresh, await retrieveCharge(fresh.provider_charge_id), now)
          if (s.result === "paid") { out.settled++; return }
        }
        if (now.getTime() - new Date(fresh.created_at).getTime() > HOSTED_STALE_DAYS * DAY_MS && (await safeVoid(c, fresh, now)) === "voided") out.voided++
      })
    } catch { /* one invoice never stops the others; the next run tries again */ }
  }
  return out
}

/* ---------------------------------------------------------------- webhook */

/**
 * POST /sedra/billing/webhooks/tap. The hashstring is verified with the platform key; then the charge is READ BACK from Tap
 * (the body is never trusted for what was paid). The business comes from OUR stored invoice found through the re-read
 * charge's metadata, and the payload's, the charge's and the invoice's tenant and account must all agree.
 */
export async function handleTapWebhook(c: C, headers: Record<string, any>, body: any, now = new Date()) {
  const cfg = assertTapUsable()
  if (!tapWebhookHashValid(body, headers?.hashstring, cfg.secret_key)) throw new FouladError("unauthenticated", "Tap hashstring does not match", { reason: "invalid_signature" })
  // Refund notifications are re-read from Tap and reconciled to the refund record (refunds.ts).
  if (body.object === "refund" || String(body.id).startsWith("re_")) return require("./refunds").handleTapRefundWebhook(c, String(body.id), now)
  if (!isChargeId(body.id)) throw new FouladError("invalid_input", "Invalid charge id", { reason: "invalid_charge_id" })
  const charge = await retrieveCharge(String(body.id))
  if ((charge.live_mode === true) !== (cfg.mode === "live")) throw new FouladError("forbidden", "Charge mode does not match the billing mode", { reason: "mode_mismatch" })
  const invoiceId = charge.metadata?.invoice_id
  const [row] = typeof invoiceId === "string" ? await svc(c).listBillingInvoices({ id: invoiceId, provider: "tap" }, { take: 1 }) : []
  if (!row) return { received: true, result: "ignored", reason: "invoice_not_found" }
  const claimed = body.metadata?.tenant_id
  if ((claimed !== undefined && claimed !== row.tenant_id) || charge.metadata?.tenant_id !== row.tenant_id || charge.metadata?.billing_account_id !== row.account_id) {
    throw new FouladError("forbidden", "The charge does not belong to this invoice's business", { reason: "tenant_mismatch" })
  }
  return withTenantLock(c, row.tenant_id, async () => {
    // A charge Tap reports as reversed (a chargeback) takes the money back: reversal, credit note, and the paid period ends (refunds.ts).
    const refunds = require("./refunds")
    // Tap documents no chargeback status for a charge (tap-billing.ts TAP_CHARGE_REVERSAL_STATUSES is empty): a paid charge that now
    // reads as not captured is flagged for a person to check in Tap, never booked automatically.
    if (isNotCapturedCharge(charge) && row.status === "paid" && row.payment_reference === String(charge.id)) {
      await raiseAlert(c, `sub-charge-status-changed:${charge.id}:${String(charge.status).toUpperCase()}`, row.tenant_id, "paid_charge_not_captured", { charge_id: charge.id, invoice_id: row.id, status: charge.status })
      return { received: true, result: "needs_review", reason: "paid_charge_not_captured", tenant_id: row.tenant_id, invoice_id: row.id }
    }
    if (refunds.isChargeReversed(charge)) return { received: true, ...(await refunds.reverseChargedInvoiceLocked(c, row.id, charge, now)), tenant_id: row.tenant_id, invoice_id: row.id }
    const r = await settleLocked(c, await adminInvoice(c, row.id), charge, now)
    return { received: true, ...r, tenant_id: row.tenant_id, invoice_id: row.id }
  })
}
