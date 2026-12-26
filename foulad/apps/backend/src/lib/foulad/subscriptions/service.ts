import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BILLING_MODULE } from "../../../modules/billing"
import { BUSINESS_MODULE } from "../../../modules/business"
import { TENANT_MODULE } from "../../../modules/tenant"
import { ensureAccount } from "../billing"
import { classOf } from "../entitlement-catalog"
import { parseOffer } from "../commercial-catalogue"
import { FouladError } from "../errors"
import { assignPlan, resolvePlan } from "../plans"
import { getPolicy } from "../onboarding/policy"
import { assertChargingAllowed, isChargingLive } from "./charging-guard"
import { isAllowedReturnUrl, tapUsableNow } from "./tap-billing"
import { availableProviders as providerList } from "./providers"
import { appleProductTable, providerPricing } from "./provider-pricing"
import { advance, applyEvent, cancel, hasPaidAccess, requestChange, normalizeState, type Applied, type LifecycleContext, type Refused } from "./lifecycle"
import { availableProviders, getProvider, SubscriptionEventSchema } from "./providers"
import type { PurchaseInstruction } from "./providers"
import type { Cycle, PlanFacts, ProviderId, SubState, SubscriptionEvent } from "./types"

/**
 * Orchestration of the subscription lifecycle (lifecycle.ts is the pure part). It loads a business's account and plan,
 * runs the lifecycle at an explicit `now`, assigns the plan through plans.ts `assignPlan` (the only entitlement
 * mechanism), writes the account and appends to the event table. One business is processed at a time (advisory
 * lock). The Tap flows (tap-flow.ts) are loaded lazily and run under the same lock. While production charging is off
 * (charging-guard.ts) any path that would take real money is refused; Tap sandbox works end to end and moves no money.
 */
type C = any
const svc = (c: C) => c.resolve(BILLING_MODULE)
const toDate = (v: any): Date | null => (v ? new Date(v) : null)

/* ---------------------------------------------------------------- plan facts and state */

export async function planFacts(c: C, code: string, currency: string): Promise<PlanFacts | undefined> {
  const [plan] = await c.resolve(BUSINESS_MODULE).listPlans({ code, status: "active" }, { take: 1, order: { version: "DESC" } })
  if (!plan) return undefined
  const offer = parseOffer(plan.offer)
  const prices = plan.prices?.[currency.toLowerCase()]
  const num = (v: unknown) => (v === undefined || v === null || !/^\d+(\.\d+)?$/.test(String(v)) ? null : Number(v))
  const contact = offer?.contact_sales === true
  return {
    code: plan.code,
    public: classOf(plan) === "commercial" && offer?.public === true,
    contact_sales: contact,
    available_for_new: offer?.available_for_new !== false,
    trial_days: contact ? 0 : offer?.trial_days ?? 0,
    grace_days: offer?.grace_days ?? 7,
    price: { monthly: num(prices?.monthly), yearly: num(prices?.yearly) },
  }
}

export async function buildContext(c: C, now: Date, currency: string, codes: Array<string | null | undefined>): Promise<LifecycleContext> {
  const policy = await getPolicy(c)
  const free = policy.free_plan_code ?? "start"
  const facts = new Map<string, PlanFacts | undefined>()
  for (const code of new Set([free, ...codes].filter((x): x is string => !!x))) facts.set(code, await planFacts(c, code, currency))
  return { now, free_plan_code: free, plan: (code) => facts.get(code), charging_live: isChargingLive() }
}

const stateOf = (a: any, planCode: string): SubState => ({
  plan_code: planCode, cycle: a.cycle ?? "monthly", status: a.status, provider: a.provider ?? null, trial_ends_at: toDate(a.trial_ends_at),
  current_period_start: toDate(a.current_period_start), current_period_end: toDate(a.current_period_end), grace_ends_at: toDate(a.grace_ends_at),
  cancel_at_period_end: a.cancel_at_period_end === true, scheduled_plan_code: a.scheduled_plan_code ?? null, scheduled_cycle: a.scheduled_cycle ?? null,
  trials_used: (a.trials_used && typeof a.trials_used === "object" ? a.trials_used : {}) as Record<string, string>,
})

export async function load(c: C, tenantId: string, now: Date, extraCodes: string[] = []) {
  const account = await ensureAccount(c, tenantId)
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const plan = await resolvePlan(c, tenant)
  const planCode = plan?.code ?? account.plan_code
  const ctx = await buildContext(c, now, account.currency_code ?? "bhd", [planCode, account.scheduled_plan_code, ...extraCodes])
  return { account, plan, ctx, state: stateOf(account, planCode) }
}

/** One business at a time: a transaction-scoped advisory lock held while the work runs on the module's own connections. */
export async function withTenantLock<T>(c: C, tenantId: string, fn: () => Promise<T>): Promise<T> {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return pg.transaction(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:subscription:${tenantId}`])
    return fn()
  })
}

/* ---------------------------------------------------------------- event table */

export async function findEvent(c: C, provider: string, id: string) {
  const [row] = await svc(c).listBillingSubscriptionEvents({ provider, provider_event_id: id }, { take: 1 })
  return row ?? null
}

export async function record(c: C, row: { provider: ProviderId; provider_event_id: string; tenant_id: string | null; provider_subscription_id?: string | null; type: string; from?: string | null; to?: string | null; outcome: "applied" | "ignored" | "refused"; result: Record<string, unknown>; payload: unknown; occurred_at: Date }) {
  try {
    return await svc(c).createBillingSubscriptionEvents({
      provider: row.provider, provider_event_id: row.provider_event_id, tenant_id: row.tenant_id, provider_subscription_id: row.provider_subscription_id ?? null, type: row.type,
      from_plan_code: row.from ?? null, to_plan_code: row.to ?? null, outcome: row.outcome, result: row.result, payload: row.payload as any, occurred_at: row.occurred_at,
    })
  } catch (e) {
    // A concurrent writer recorded the same (provider, provider_event_id) first: that row is the answer.
    const existing = await findEvent(c, row.provider, row.provider_event_id)
    if (existing) return existing
    throw e
  }
}

/* ---------------------------------------------------------------- persisting a lifecycle result */

export async function persist(c: C, account: any, before: SubState, out: Applied, now: Date, extra: { provider?: ProviderId | null; provider_subscription_id?: string | null } = {}) {
  const next = out.state
  // Entitlements follow the plan applied through assignPlan; the account's copy is kept in step by the same call.
  if (next.plan_code !== before.plan_code) await assignPlan(c, account.tenant_id, next.plan_code)
  await svc(c).updateBillingAccounts({
    id: account.id,
    plan_code: next.plan_code, cycle: next.cycle, status: next.status,
    provider: extra.provider !== undefined ? extra.provider : next.provider,
    ...(extra.provider_subscription_id !== undefined ? { provider_subscription_id: extra.provider_subscription_id } : {}),
    trial_ends_at: next.trial_ends_at, current_period_start: next.current_period_start, current_period_end: next.current_period_end,
    grace_ends_at: next.grace_ends_at, cancel_at_period_end: next.cancel_at_period_end, scheduled_plan_code: next.scheduled_plan_code, scheduled_cycle: next.scheduled_cycle,
    trials_used: next.trials_used,
    ...(out.activated ? { activated_at: account.activated_at ?? now, cancelled_at: null } : {}),
    ...(out.ended ? { cancelled_at: now } : {}),
  })
}

export const summary = (state: SubState, transitions: Array<{ kind: string }>, extra: Record<string, unknown> = {}) => ({
  status: state.status, plan_code: state.plan_code, cycle: state.cycle, transitions: transitions.map((t) => t.kind), ...extra,
})

const refusal = (r: Refused) => new FouladError(r.reason === "plan_not_found" ? "not_found" : "forbidden", r.message, { reason: r.reason })

/* ---------------------------------------------------------------- time */

/** Time based transitions for one business at `now`. Idempotent: transition ids are derived from the boundary they cross. */
export async function advanceLocked(c: C, tenantId: string, now: Date) {
  const { account, ctx, state } = await load(c, tenantId, now)
  const out = advance(state, ctx)
  if (!out.transitions.length) return { state, transitions: [] as string[] }
  const provider = (account.provider ?? "sandbox") as ProviderId
  await persist(c, account, state, out, now)
  for (const t of out.transitions) {
    await record(c, {
      provider, provider_event_id: `system:${t.kind}:${tenantId}:${t.at}`, tenant_id: tenantId, provider_subscription_id: account.provider_subscription_id ?? null, type: t.kind,
      from: t.from_plan, to: t.to_plan, outcome: "applied", result: summary(out.state, out.transitions), payload: { source: "system", transition: t }, occurred_at: new Date(t.at),
    })
  }
  return { state: out.state, transitions: out.transitions.map((t) => t.kind) }
}

export const advanceTenant = (c: C, tenantId: string, now: Date) => withTenantLock(c, tenantId, () => advanceLocked(c, tenantId, now))

/**
 * The daily job's work, for a given `now`: renewals first (Tap renewals are charged here, tap-flow.ts), then every time
 * based transition. Advances every business that the lifecycle manages (a provider is set) and could have a boundary to
 * cross. Deterministic for a given `now` and safe to run twice: a business is handled under its lock, an invoice is
 * charged at most once per attempt and an attempt only when it is due. Accounts with no provider are legacy,
 * admin-managed accounts and are never touched. A failure on one business is reported and does not stop the others.
 */
export async function advanceSubscriptions(c: C, now: Date) {
  const rows: any[] = await svc(c).listBillingAccounts({ provider: ["sandbox", "apple", "tap", "manual"], status: ["trialing", "active", "past_due"] }, { take: 10000 })
  const reconciled = await require("./tap-flow").reconcileHostedCharges(c, now)
  const refunds = await require("./refunds").reconcilePendingRefunds(c, now)
  const result = { reconciled, refunds, checked: rows.length, advanced: 0, charged: 0, charge_failed: 0, transitions: {} as Record<string, number>, failed: [] as Array<{ tenant_id: string; error: string }> }
  for (const a of rows) {
    const boundary = [a.trial_ends_at, a.current_period_end, a.grace_ends_at].some((d) => d && new Date(d) <= now)
    const tapRetry = a.provider === "tap" && a.status === "past_due"
    if (!boundary && !tapRetry) continue
    try {
      const r = await withTenantLock(c, a.tenant_id, async () => {
        const tap = a.provider === "tap" ? await require("./tap-flow").renewTapAccountLocked(c, a.tenant_id, now) : { charged: false, failed: false }
        const adv = await advanceLocked(c, a.tenant_id, now)
        return { tap, adv }
      })
      if (r.tap.charged) result.charged++
      if (r.tap.failed) result.charge_failed++
      if (r.adv.transitions.length || r.tap.charged) result.advanced++
      for (const k of r.adv.transitions) result.transitions[k] = (result.transitions[k] ?? 0) + 1
    } catch (e: any) {
      result.failed.push({ tenant_id: a.tenant_id, error: String(e?.message ?? e).slice(0, 200) })
    }
  }
  return result
}

/* ---------------------------------------------------------------- provider events */

export type EventResult = { outcome: "applied" | "ignored" | "refused"; reason?: string; tenant_id: string | null; replayed: boolean } & Record<string, unknown>

/**
 * Applies one NORMALIZED provider event. Callers pass only events produced by a provider's `normalizeEvent` (which
 * verifies the signature or hash) or by the app's own sandbox change; the tenant is never taken from a client request.
 * Idempotent: replaying a (provider, provider_event_id) returns the first result and changes nothing.
 *
 * The tenant is resolved from the subscription binding first (the account that already holds this provider
 * subscription id), else from the event's tenant_id (signed by the provider). If both exist and disagree, or the
 * business is bound to a different subscription of that provider, the event is refused.
 */
export async function applySubscriptionEvent(c: C, input: SubscriptionEvent, opts: { now?: Date } = {}): Promise<EventResult> {
  const parsed = SubscriptionEventSchema.safeParse(input)
  if (!parsed.success) throw new FouladError("invalid_input", "Invalid subscription event", { reason: "invalid_event" })
  const ev = parsed.data as SubscriptionEvent
  // Real money is never applied while production charging is off: nothing is changed and nothing is recorded.
  if (ev.live === true) assertChargingAllowed(`A ${ev.provider} live subscription event`)
  // The internal sandbox moves no money and is not a provider once real charging is live.
  if (ev.provider === "sandbox" && isChargingLive()) throw new FouladError("forbidden", "The sandbox provider is not available", { reason: "provider_not_available", provider: "sandbox" })

  const prior = await findEvent(c, ev.provider, ev.provider_event_id)
  if (prior) return { ...(prior.result as any), replayed: true }

  const tenantId = await resolveEventTenant(c, ev)
  if (typeof tenantId !== "string") {
    const result = { outcome: tenantId.outcome, reason: tenantId.reason, tenant_id: null }
    const row = await record(c, { provider: ev.provider, provider_event_id: ev.provider_event_id, tenant_id: null, provider_subscription_id: ev.provider_subscription_id, type: ev.type, to: ev.plan_code ?? null, outcome: tenantId.outcome, result, payload: ev, occurred_at: new Date(ev.occurred_at) })
    return { ...(row.result as any), replayed: false }
  }
  return withTenantLock(c, tenantId, () => applyResolved(c, tenantId, ev, opts.now ?? new Date()))
}

/** The body of applySubscriptionEvent for a business whose lock the caller already holds (the lock is not re-entrant). */
export async function applyResolved(c: C, tenantId: string, ev: SubscriptionEvent, now: Date): Promise<EventResult> {
  if (ev.live === true) assertChargingAllowed(`A ${ev.provider} live subscription event`)
  const again = await findEvent(c, ev.provider, ev.provider_event_id)
  if (again) return { ...(again.result as any), replayed: true }
  const loaded = await load(c, tenantId, now, [ev.plan_code ?? ""])
  // A subscription is bound to its business by the first purchase; another subscription of the same provider cannot take over a paid one.
  const boundElsewhere = loaded.account.provider === ev.provider && loaded.account.provider_subscription_id && loaded.account.provider_subscription_id !== ev.provider_subscription_id
  const paidNow = loaded.state.status === "active" || loaded.state.status === "past_due"
  let out: Applied | Refused
  if (boundElsewhere && paidNow && ev.type !== "purchased") out = { ok: false, reason: "provider_mismatch", message: "This subscription is bound to a different provider subscription" }
  else out = applyEvent(loaded.state, ev, loaded.ctx)

  if (!out.ok) {
    const result = { outcome: "refused", reason: out.reason, tenant_id: tenantId, status: loaded.state.status, plan_code: loaded.state.plan_code }
    const row = await record(c, { provider: ev.provider, provider_event_id: ev.provider_event_id, tenant_id: tenantId, provider_subscription_id: ev.provider_subscription_id, type: ev.type, from: loaded.state.plan_code, to: ev.plan_code ?? null, outcome: "refused", result, payload: ev, occurred_at: new Date(ev.occurred_at) })
    return { ...(row.result as any), replayed: false }
  }
  const changed = out.transitions.length > 0
  if (changed) await persist(c, loaded.account, loaded.state, out, now, { provider: ev.provider, provider_subscription_id: ev.provider_subscription_id })
  else if (loaded.account.provider !== ev.provider && !paidNow) await svc(c).updateBillingAccounts({ id: loaded.account.id, provider: ev.provider, provider_subscription_id: ev.provider_subscription_id })
  const result = { outcome: changed ? "applied" : "ignored", tenant_id: tenantId, from_plan_code: loaded.state.plan_code, to_plan_code: out.state.plan_code, ...summary(out.state, out.transitions) }
  const row = await record(c, { provider: ev.provider, provider_event_id: ev.provider_event_id, tenant_id: tenantId, provider_subscription_id: ev.provider_subscription_id, type: ev.type, from: loaded.state.plan_code, to: out.state.plan_code, outcome: changed ? "applied" : "ignored", result, payload: ev, occurred_at: new Date(ev.occurred_at) })
  // Boundaries already crossed (for example a payment failure with zero grace days) apply at once.
  if (changed) await advanceLocked(c, tenantId, now)
  return { ...(row.result as any), replayed: false }
}

async function resolveEventTenant(c: C, ev: SubscriptionEvent): Promise<string | { outcome: "ignored" | "refused"; reason: string }> {
  const [bound] = await svc(c).listBillingAccounts({ provider: ev.provider, provider_subscription_id: ev.provider_subscription_id }, { take: 1 })
  let named: string | null = null
  if (ev.tenant_id) {
    const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: ev.tenant_id }, { take: 1, select: ["id"] })
    named = t?.id ?? null
  }
  if (bound && named && bound.tenant_id !== named) return { outcome: "refused", reason: "tenant_mismatch" }
  const id = bound?.tenant_id ?? named
  return id ?? { outcome: "ignored", reason: "tenant_not_resolved" }
}

/* ---------------------------------------------------------------- app changes */

export type ChangeInput = { plan_code: string; cycle: Cycle; provider?: ProviderId; payer?: "card" | "benefit"; return_url?: string }
export type ChangeResult = Awaited<ReturnType<typeof subscriptionView>> & {
  change: { action: string; effective: "now" | "period_end" | "requires_purchase" | "none"; instruction?: PurchaseInstruction; replayed?: boolean; invoice_id?: string }
}

const effectiveOf = (action: string) => (action === "scheduled" ? "period_end" : action === "noop" ? "none" : "now")

/**
 * Tap when it is usable, else the internal sandbox provider (only while real charging is off); a business with a paid
 * subscription stays with its provider. Once charging is live the sandbox is never a default.
 */
function defaultProvider(state: SubState, ctx: LifecycleContext): ProviderId {
  if (hasPaidAccess(state, ctx) && state.provider && (state.provider !== "sandbox" || !isChargingLive())) return state.provider
  return tapUsableNow() ? "tap" : "sandbox"
}

/** A client-chosen provider must be available right now: the sandbox disappears when charging goes live. */
function assertProviderSelectable(id: ProviderId) {
  if (isChargingLive() && id === "sandbox") throw new FouladError("forbidden", "The sandbox provider is not available", { reason: "provider_not_available", provider: id })
  // While charging is off the real-money providers are refused by the guard itself (subscription_charging_not_enabled).
  if (isChargingLive() && !providerList().find((p) => p.id === id)?.available) throw new FouladError("forbidden", "This payment provider is not available", { reason: "provider_not_available", provider: id })
}

/**
 * The owner chooses a package.
 *  - A trial starts or a free/scheduled change applies at once, whichever provider (no money moves).
 *  - A purchase goes to the provider. Tap: an invoice is issued and the business gets a hosted payment page (3DS, card
 *    saved), or, for an upgrade with a saved method, the prorated charge is made on it at once. The plan changes when the
 *    charge is read back from Tap as paid. Sandbox provider: applies at once.
 *  - A path that would take real money (Tap live, Apple production, manual) is refused with
 *    `subscription_charging_not_enabled` before anything changes.
 * Serialized per business, so two concurrent changes never produce two invoices or two charges.
 */
export async function changeSubscription(c: C, tenantId: string, input: ChangeInput, opts: { key?: string; now?: Date } = {}): Promise<ChangeResult> {
  const now = opts.now ?? new Date()
  if (input.return_url !== undefined && !isAllowedReturnUrl(input.return_url)) throw new FouladError("invalid_input", "return_url must be a Sedra address", { reason: "invalid_return_url" })
  const appId = opts.key ? `app:${tenantId}:${opts.key}` : null
  return withTenantLock(c, tenantId, async () => {
    if (appId) {
      const prior = await findEvent(c, "sandbox", appId)
      if (prior) return { ...(await subscriptionView(c, tenantId, now)), change: { ...((prior.result as any)?.change ?? { action: "noop", effective: "none" }), replayed: true } }
    }
    await advanceLocked(c, tenantId, now)
    const loaded = await load(c, tenantId, now, [input.plan_code])
    const current = loaded.ctx.plan(loaded.state.plan_code)
    if (current?.contact_sales) throw new FouladError("forbidden", "Your package is arranged with Sedra. Contact us to change it", { reason: "contact_sales_required" })
    const r = requestChange(loaded.state, { plan_code: input.plan_code, cycle: input.cycle }, loaded.ctx)
    if (!r.ok) throw refusal(r)
    const providerId = input.provider ?? defaultProvider(loaded.state, loaded.ctx)
    if (r.action === "pay") assertProviderSelectable(providerId)

    if (r.action === "pay") {
      const direction = r.direction === "upgrade" ? "upgrade" : "new"
      if (providerId === "tap") {
        const done: ChangeResult = await require("./tap-flow").startTapChange(c, loaded, { input, direction, now, key: opts.key }, subscriptionView)
        // An upgrade that was charged and applied is remembered under the request's key, so replaying the request is a no-op.
        if (appId && done.change.action === "upgraded") {
          await record(c, { provider: "sandbox", provider_event_id: appId, tenant_id: tenantId, type: "plan_changed", from: loaded.state.plan_code, to: input.plan_code, outcome: "applied", result: { change: done.change }, payload: { source: "app", ...input, action: "upgraded" }, occurred_at: now })
        }
        return done
      }
      const instruction = await getProvider(providerId).startPurchase({ tenant_id: tenantId }, { code: input.plan_code }, input.cycle, { now, direction, event_id: opts.key ? `${tenantId}:${opts.key}` : undefined, ...(providerId === "apple" ? { products: await appleProductTable(c) } : {}) })
      if (instruction.kind !== "applied") return { ...(await subscriptionView(c, tenantId, now)), change: { action: "purchase_started", effective: "requires_purchase", instruction } }
      const applied = await applyResolved(c, tenantId, instruction.event, now)
      if (applied.outcome === "refused") throw new FouladError("forbidden", "The change was refused", { reason: applied.reason })
      return { ...(await subscriptionView(c, tenantId, now)), change: { action: direction === "upgrade" ? "upgraded" : "subscribed", effective: "now" } }
    }

    const change = { action: r.action, effective: effectiveOf(r.action) as ChangeResult["change"]["effective"] }
    if (r.transitions.length) {
      await persist(c, loaded.account, loaded.state, r, now, { provider: loaded.state.provider ?? "sandbox" })
      await record(c, {
        provider: "sandbox", provider_event_id: appId ?? `app:${tenantId}:${crypto.randomUUID()}`, tenant_id: tenantId, provider_subscription_id: loaded.account.provider_subscription_id ?? null,
        type: r.transitions[0].kind, from: loaded.state.plan_code, to: r.state.plan_code, outcome: "applied", result: { ...summary(r.state, r.transitions), change }, payload: { source: "app", ...input, action: r.action }, occurred_at: now,
      })
    } else if (appId) {
      await record(c, { provider: "sandbox", provider_event_id: appId, tenant_id: tenantId, type: "noop", from: loaded.state.plan_code, to: loaded.state.plan_code, outcome: "ignored", result: { ...summary(loaded.state, []), change }, payload: { source: "app", ...input, action: r.action }, occurred_at: now })
    }
    return { ...(await subscriptionView(c, tenantId, now)), change }
  })
}

/** The owner cancels: access continues to the end of the paid period (or trial), then the business falls back to free. */
export async function cancelSubscription(c: C, tenantId: string, opts: { key?: string; now?: Date } = {}) {
  const now = opts.now ?? new Date()
  const appId = opts.key ? `app:${tenantId}:cancel:${opts.key}` : null
  return withTenantLock(c, tenantId, async () => {
    if (appId && (await findEvent(c, "sandbox", appId))) return { ...(await subscriptionView(c, tenantId, now)), change: { action: "cancel_requested", effective: "period_end", replayed: true } }
    await advanceLocked(c, tenantId, now)
    const loaded = await load(c, tenantId, now)
    const r = cancel(loaded.state, loaded.ctx)
    if (!r.ok) throw new FouladError("conflict", r.message, { reason: r.reason })
    if (r.transitions.length) {
      await persist(c, loaded.account, loaded.state, r, now)
      await record(c, {
        provider: "sandbox", provider_event_id: appId ?? `app:${tenantId}:cancel:${crypto.randomUUID()}`, tenant_id: tenantId, provider_subscription_id: loaded.account.provider_subscription_id ?? null,
        type: "cancel_requested", from: loaded.state.plan_code, to: r.state.plan_code, outcome: "applied", result: summary(r.state, r.transitions), payload: { source: "app", action: "cancel" }, occurred_at: now,
      })
    }
    return { ...(await subscriptionView(c, tenantId, now)), change: { action: "cancel_requested", effective: "period_end" } }
  })
}

/** What a change would do, without doing it (approval preview and dry runs). */
export async function previewChange(c: C, tenantId: string, input: ChangeInput, now = new Date()) {
  const loaded = await load(c, tenantId, now, [input.plan_code])
  const r = requestChange(loaded.state, { plan_code: input.plan_code, cycle: input.cycle }, loaded.ctx)
  if (!r.ok) return { allowed: false, reason: r.reason, message: r.message }
  return { allowed: true, action: r.action, effective: r.action === "pay" ? "requires_purchase" : effectiveOf(r.action), from_plan: loaded.state.plan_code, to_plan: input.plan_code, cycle: input.cycle, provider: input.provider ?? defaultProvider(loaded.state, loaded.ctx), charging_live: isChargingLive() }
}

/** What a person reviews before approving a package change: the change itself and the chosen package's price. */
export async function changeTerms(c: C, tenantId: string, input: ChangeInput, now = new Date()) {
  const preview = await previewChange(c, tenantId, input, now)
  const { ctx } = await load(c, tenantId, now, [input.plan_code])
  return { ...preview, price: ctx.plan(input.plan_code)?.price ?? null }
}

/* ---------------------------------------------------------------- read model */

export async function subscriptionView(c: C, tenantId: string, now = new Date()) {
  const { account, plan, state, ctx } = await load(c, tenantId, now)
  const s = normalizeState(state, ctx)
  const pm = (account.payment_method ?? null) as { kind: string; brand?: string; last4?: string; auto_renew_supported?: boolean } | null
  const [openInvoice] = await svc(c).listBillingInvoices({ tenant_id: tenantId, status: "open", provider: ["tap", "sandbox"] }, { take: 1, order: { created_at: "DESC" } })
  const scheduled = s.scheduled_plan_code
    ? { plan_code: s.scheduled_plan_code, cycle: s.scheduled_cycle ?? s.cycle, effective_at: s.current_period_end ? s.current_period_end.toISOString() : null }
    : null
  return {
    description: "Your Sedra subscription. Sandbox: nothing is charged.",
    plan: plan ? { code: plan.code, version: plan.version, name: plan.name } : { code: s.plan_code, version: null, name: null },
    cycle: s.cycle,
    status: s.status,
    mode: account.mode as "sandbox" | "live",
    trial: { ends_at: s.trial_ends_at ? s.trial_ends_at.toISOString() : null, used: s.trials_used },
    current_period_start: s.current_period_start ? s.current_period_start.toISOString() : null,
    current_period_end: s.current_period_end ? s.current_period_end.toISOString() : null,
    grace_ends_at: s.grace_ends_at ? s.grace_ends_at.toISOString() : null,
    cancel_at_period_end: s.cancel_at_period_end,
    scheduled_change: scheduled,
    provider: s.provider,
    // What is saved for renewals. `auto_renew_supported` is true only for a method known to be reusable for merchant-initiated
    // charges; otherwise a renewal produces an open invoice with a pay link, and `auto_renews` is false.
    payment_method: pm ? { kind: pm.kind, brand: pm.brand ?? null, last4: pm.last4 ?? null, auto_renew_supported: pm.auto_renew_supported === true } : null,
    auto_renews: pm?.auto_renew_supported === true && !s.cancel_at_period_end && hasPaidAccess(s, ctx),
    open_invoice: openInvoice ? { id: openInvoice.id, number: openInvoice.number, kind: openInvoice.kind, total: openInvoice.total, currency_code: openInvoice.currency_code, due_at: openInvoice.due_at, payment_url: openInvoice.payment_url ?? null } : null,
    charging_live: isChargingLive(),
    available_providers: availableProviders(await providerPricing(c, account.currency_code ?? "bhd")),
  }
}
