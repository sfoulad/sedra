import crypto from "crypto"
import { MathBN } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../../modules/billing"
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
  assertTapUsable, chargeSavedMethod, retrieveCharge, savedMethodOf, TAP_BILLING_FEE_RATE, TAP_RETRY_DAYS, TAP_RETRY_TOLERANCE_MS, tapWebhookHashValid, TapTransportError, verifyCharge,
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

/* ---------------------------------------------------------------- settling a charge */

/**
 * Settles one charge against one invoice (business lock held). The charge must have been re-read from Tap. Records the
 * payment with the fee, saves the payment method a card-saving charge leaves, and applies the matching lifecycle event.
 * Replays are no-ops: a paid invoice with the same charge only re-applies its (idempotent) event.
 */
export async function settleLocked(c: C, invoiceRow: any, charge: any, now: Date): Promise<{ result: "paid" | "replayed" | "pending" | "failed" | "invoice_not_open" | "duplicate_payment"; reason?: string; event?: unknown }> {
  const check = verifyCharge(charge, asTapInvoice(invoiceRow))
  if (!check.ok) return { result: check.state, reason: check.reason }
  const inv = await adminInvoice(c, invoiceRow.id)
  let replayed = false
  if (inv.status === "paid") {
    if (inv.payment_reference !== charge.id) return { result: "duplicate_payment", reason: "invoice_already_paid_by_another_charge" }
    replayed = true
  } else if (inv.status !== "open") return { result: "invoice_not_open", reason: inv.status }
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
  return { result: replayed ? "replayed" : "paid", event }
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
  if (p.direction === "upgrade" && state.current_period_start && state.current_period_end) {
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
  const open = await svc(c).listBillingInvoices({ tenant_id: tenantId, status: ["draft", "open"], kind: ["initial", "proration", "upgrade_new_period"] }, { take: 20, order: { created_at: "DESC" } })
  let inv: any = null
  for (const o of open) {
    const l = lineOf(o)
    const same = l.plan_code === input.plan_code && l.cycle === input.cycle && o.kind === kind && (kind === "initial" || (line && l.amount === line.amount && now.getTime() - new Date(o.created_at).getTime() < 2 * 3_600_000))
    if (same && !inv) inv = o
    else await voidInvoice(c, o.id)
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
  if (p.direction === "upgrade" && pm && pm.auto_renew_supported === true) {
    const attempt = (inv.attempts ?? 0) + 1
    try {
      const ch = await chargeSavedMethod(asTapInvoice(inv), pm, attempt, { webhook_url: WEBHOOK_URL() })
      await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt, provider_charge_id: ch.charge_id })
      const charge = await retrieveCharge(ch.charge_id)
      const s = await settleLocked(c, inv, charge, now)
      if (s.result === "paid" || s.result === "replayed") return { ...(await view(c, tenantId, now)), change: { action: "upgraded", effective: "now", invoice_id: inv.id } }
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
    const created = await createInvoice(c, tenantId, ym(end), ACTOR, { plan, cycle, service: { start: end, end: addCycle(end, cycle) }, force: true, kind: "renewal", provider: "tap" })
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
  if (inv.next_attempt_at && new Date(inv.next_attempt_at).getTime() > now.getTime() + TAP_RETRY_TOLERANCE_MS) return none
  if ((inv.attempts ?? 0) > 0 && !inv.next_attempt_at) return none // every retry has been used

  // The previous attempt's charge may have succeeded without us hearing: read it back before charging again.
  if (inv.provider_charge_id && (inv.attempts ?? 0) > 0) {
    const prev = await retrieveCharge(inv.provider_charge_id)
    const s = await settleLocked(c, inv, prev, now)
    if (s.result === "paid" || s.result === "replayed") return { charged: true, failed: false }
  }

  const attempt = (inv.attempts ?? 0) + 1
  let outcome: "paid" | "pending" | "failed" = "failed"
  try {
    const ch = await chargeSavedMethod(asTapInvoice(inv), pm, attempt, { webhook_url: WEBHOOK_URL() })
    await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt, provider_charge_id: ch.charge_id })
    const s = await settleLocked(c, inv, await retrieveCharge(ch.charge_id), now)
    outcome = s.result === "paid" || s.result === "replayed" ? "paid" : s.result === "pending" ? "pending" : "failed"
  } catch (e) {
    if (e instanceof TapTransportError) {
      // The answer is unknown: try the same attempt again later (same idempotency reference, so Tap never charges twice).
      await svc(c).updateBillingInvoices({ id: inv.id, next_attempt_at: new Date(now.getTime() + 3_600_000) })
      return none
    }
    if (!(e instanceof FouladError) || (e.details as any)?.reason !== "tap_declined") throw e
    await svc(c).updateBillingInvoices({ id: inv.id, attempts: attempt })
  }
  if (outcome === "paid") return { charged: true, failed: false }
  if (outcome === "pending") { await svc(c).updateBillingInvoices({ id: inv.id, next_attempt_at: new Date(now.getTime() + 3_600_000) }); return none }

  const firstFailed = inv.first_failed_at ? new Date(inv.first_failed_at) : now
  const offset = TAP_RETRY_DAYS[attempt - 1]
  await svc(c).updateBillingInvoices({ id: inv.id, first_failed_at: firstFailed, next_attempt_at: offset === undefined ? null : new Date(firstFailed.getTime() + offset * DAY_MS) })
  if (state.status === "active") {
    await applyResolved(c, tenantId, { provider: "tap", provider_event_id: `tap-fail:${inv.id}:${attempt}`, tenant_id: tenantId, provider_subscription_id: subscriptionId(account.id), type: "payment_failed", occurred_at: now.toISOString(), live: false }, now)
  }
  return { charged: false, failed: true }
}

/**
 * Hosted payments whose webhook may have been lost: reads each pending hosted charge back from Tap and settles it when
 * captured; voids unpaid purchase invoices older than a week so their period is free again.
 */
export async function reconcileHostedCharges(c: C, now: Date): Promise<{ settled: number; voided: number }> {
  try { assertTapUsable() } catch { return { settled: 0, voided: 0 } }
  const open = await svc(c).listBillingInvoices({ provider: "tap", status: "open", kind: ["initial", "proration", "upgrade_new_period"] }, { take: 500 })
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
        if (now.getTime() - new Date(fresh.created_at).getTime() > HOSTED_STALE_DAYS * DAY_MS) { await voidInvoice(c, fresh.id); out.voided++ }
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
  if (body.object === "refund" || String(body.id).startsWith("re_")) return { received: true, result: "ignored", reason: "refund" }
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
    const r = await settleLocked(c, await adminInvoice(c, row.id), charge, now)
    return { received: true, ...r, tenant_id: row.tenant_id, invoice_id: row.id }
  })
}
