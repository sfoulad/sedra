import type { Cycle, PlanFacts, SubscriptionEvent, SubState } from "./types"

/**
 * The subscription lifecycle: a PURE state machine (no I/O, no clock, no database). Every function takes the
 * current state, the plan facts and `ctx.now`, and returns the next state plus what happened. The orchestration
 * (service.ts) loads the state, calls these, then writes the account, assigns the plan through plans.ts `assignPlan`
 * and records the event. Entitlements always follow `assignPlan`; nothing here is a second entitlement mechanism.
 *
 * States (BillingAccount.status):
 *  - complimentary: on the free plan (or an admin-granted plan); nothing is owed.
 *  - trialing:      a trial of a paid plan runs until trial_ends_at; no paid period yet.
 *  - active:        a paid period runs until current_period_end.
 *  - past_due:      a payment failed (or the period lapsed without a renewal); the plan stays until grace_ends_at.
 *  - suspended, cancelled: kept for platform administrators and legacy data; the lifecycle never enters them.
 *
 * Fall back to free ("end of the road"): trial end without a paid period, grace end, cancel at period end, expiry and
 * refund all land on the free plan (the onboarding policy's free_plan_code) with status `complimentary`, NOT
 * `suspended`. A business that stops paying keeps a working Start business; nothing is deleted and the dashboard does
 * not show a permanent "subscription issue" for it. Only limits fall to the free plan's, and limits only refuse NEW
 * records (usage-limits.ts), so existing data stays fully usable.
 */

export const DAY_MS = 86_400_000
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS)

/** Adds one billing cycle in UTC, clamping the day (31 Jan + 1 month = 28/29 Feb). */
export function addCycle(d: Date, cycle: Cycle): Date {
  const months = cycle === "yearly" ? 12 : 1
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth() + months
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const out = new Date(d.getTime())
  out.setUTCDate(1)
  out.setUTCFullYear(y, m, Math.min(d.getUTCDate(), lastDay))
  return out
}

export interface LifecycleContext {
  now: Date
  /** The onboarding policy's free_plan_code (default "start"). */
  free_plan_code: string
  plan(code: string): PlanFacts | undefined
  /** Real charging is live: internal sandbox subscriptions end at their period end instead of renewing. */
  charging_live?: boolean
}

export type LifecycleReason =
  | "plan_not_found" | "contact_sales_required" | "plan_not_available" | "nothing_to_cancel"
  | "provider_mismatch" | "invalid_event" | "unknown_plan"

export type TransitionKind =
  | "trial_started" | "trial_expired" | "purchased" | "renewed" | "recovered" | "payment_failed" | "period_lapsed"
  | "grace_expired" | "cancel_requested" | "cancelled_at_period_end" | "resumed" | "plan_upgraded" | "downgrade_scheduled"
  | "scheduled_change_applied" | "switched_to_free" | "expired" | "refunded" | "sandbox_renewed" | "sandbox_ended" | "cycle_changed"

export interface Transition { kind: TransitionKind; from_plan: string; to_plan: string; at: string }

export type Refused = { ok: false; reason: LifecycleReason; message: string }
export interface Applied {
  ok: true
  state: SubState
  transitions: Transition[]
  /** A paid period started (set activated_at). */
  activated: boolean
  /** A paid subscription ended (set cancelled_at). */
  ended: boolean
}
export type Outcome = Applied | Refused

const refuse = (reason: LifecycleReason, message: string): Refused => ({ ok: false, reason, message })
const copy = (s: SubState): SubState => ({ ...s, trials_used: { ...s.trials_used } })

/* ---------------------------------------------------------------- facts */

const onFree = (s: SubState, ctx: LifecycleContext) => s.plan_code === ctx.free_plan_code || !ctx.plan(s.plan_code)

/** Paid access: a paid plan in a paid period (active) or in grace (past_due). */
export const hasPaidAccess = (s: SubState, ctx: LifecycleContext) => (s.status === "active" || s.status === "past_due") && !onFree(s, ctx)

/** A trial of a paid plan is running. */
export const inTrial = (s: SubState, ctx: LifecycleContext) => s.status === "trialing" && !!s.trial_ends_at && !onFree(s, ctx)

/** Price per month in major units for a cycle, or null when the plan has no price for it. */
export function monthlyEquivalent(plan: PlanFacts, cycle: Cycle): number | null {
  const p = plan.price[cycle]
  if (p === null || p === undefined || !Number.isFinite(p)) return null
  return cycle === "yearly" ? p / 12 : p
}

/**
 * Normalizes legacy shapes: an account created on a free plan before the lifecycle existed can read `trialing` with no
 * trial running (billing.ts ensureAccount). It is free and complimentary.
 */
export function normalizeState(s: SubState, ctx: LifecycleContext): SubState {
  if (s.status === "trialing" && !s.trial_ends_at && onFree(s, ctx)) return { ...copy(s), status: "complimentary" }
  return copy(s)
}

const transition = (kind: TransitionKind, from: SubState, to: SubState, at: Date): Transition => ({ kind, from_plan: from.plan_code, to_plan: to.plan_code, at: at.toISOString() })

function toFree(s: SubState, ctx: LifecycleContext): SubState {
  return {
    ...copy(s), plan_code: ctx.free_plan_code, cycle: "monthly", status: "complimentary", trial_ends_at: null,
    current_period_start: null, current_period_end: null, grace_ends_at: null, cancel_at_period_end: false,
    scheduled_plan_code: null, scheduled_cycle: null,
  }
}

const result = (state: SubState, transitions: Transition[], extra: { activated?: boolean; ended?: boolean } = {}): Applied => ({
  ok: true, state, transitions, activated: extra.activated === true, ended: extra.ended === true,
})

/* ---------------------------------------------------------------- self-service change */

export type ChangeAction =
  /** A trial of the target started now. */
  | "trial_started"
  /** The business moved to the free plan now (nothing was paid for the rest of the period). */
  | "switched_to_free"
  /** A downgrade or cycle change was scheduled for the end of the paid period. */
  | "scheduled"
  /** The change applied now (a cycle change during a trial). */
  | "applied"
  /** The target is the current plan: pending cancel or downgrade cleared. */
  | "resumed"
  /** Nothing to do. */
  | "noop"
  /** The target needs a purchase through a billing provider; the state is unchanged until the provider confirms. */
  | "pay"
export type ChangeOutcome = (Applied & { action: Exclude<ChangeAction, "pay"> }) | (Applied & { action: "pay"; direction: "new" | "upgrade" }) | Refused

/**
 * A business owner picks a package. Refuses contact-sales, unknown, non-public and unpriced packages. A trial starts
 * only for a package whose offer has trial days, never twice for the same plan code, and never while a paid period
 * runs. Moving to a dearer plan is a purchase (`pay`, applied at once when the provider confirms); a cheaper plan or a
 * cycle change is scheduled for the end of the paid period; the free plan ends a trial at once or is scheduled when a
 * paid period runs.
 */
export function requestChange(state: SubState, target: { plan_code: string; cycle: Cycle }, ctx: LifecycleContext): ChangeOutcome {
  const s = normalizeState(state, ctx)
  const plan = ctx.plan(target.plan_code)
  if (!plan) return refuse("plan_not_found", "Plan not found")
  if (plan.contact_sales) return refuse("contact_sales_required", "This package is arranged with Sedra sales; it cannot be chosen in the app")
  if (!plan.public) return refuse("plan_not_available", "This package is not available")
  const isCurrent = target.plan_code === s.plan_code
  if (!isCurrent && !plan.available_for_new) return refuse("plan_not_available", "This package is not available for new subscriptions")
  const free = target.plan_code === ctx.free_plan_code

  if (free) {
    if (onFree(s, ctx)) return { ...result(s, []), action: "noop" }
    if (hasPaidAccess(s, ctx) && s.status === "active" && s.current_period_end && s.current_period_end > ctx.now) {
      const next = { ...s, scheduled_plan_code: ctx.free_plan_code, scheduled_cycle: "monthly" as Cycle }
      return { ...result(next, [transition("downgrade_scheduled", s, next, ctx.now)]), action: "scheduled" }
    }
    // A trial, a failed payment or a lapsed period: there is no paid time to protect.
    const next = toFree(s, ctx)
    return { ...result(next, [transition("switched_to_free", s, next, ctx.now)], { ended: hasPaidAccess(s, ctx) }), action: "switched_to_free" }
  }

  if (monthlyEquivalent(plan, target.cycle) === null) return refuse("plan_not_available", "This package has no price for that billing cycle")

  if (isCurrent && (hasPaidAccess(s, ctx) || inTrial(s, ctx))) {
    if (target.cycle === s.cycle) {
      if (!s.cancel_at_period_end && !s.scheduled_plan_code) return { ...result(s, []), action: "noop" }
      const next = { ...s, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null }
      return { ...result(next, [transition("resumed", s, next, ctx.now)]), action: "resumed" }
    }
    if (inTrial(s, ctx)) {
      const next = { ...s, cycle: target.cycle }
      return { ...result(next, [transition("cycle_changed", s, next, ctx.now)]), action: "applied" }
    }
    return scheduleChange(s, target, ctx)
  }

  if (!hasPaidAccess(s, ctx)) {
    if (plan.trial_days > 0 && !s.trials_used[target.plan_code]) {
      const next: SubState = {
        ...s, plan_code: target.plan_code, cycle: target.cycle, status: "trialing", trial_ends_at: addDays(ctx.now, plan.trial_days),
        current_period_start: null, current_period_end: null, grace_ends_at: null, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null,
        trials_used: { ...s.trials_used, [target.plan_code]: ctx.now.toISOString() },
      }
      return { ...result(next, [transition("trial_started", s, next, ctx.now)]), action: "trial_started" }
    }
    return { ...result(s, []), action: "pay", direction: "new" }
  }

  // Paid access on another plan.
  const current = ctx.plan(s.plan_code)!
  const cur = monthlyEquivalent(current, s.cycle)
  const nxt = monthlyEquivalent(plan, target.cycle)!
  if (cur === null || nxt > cur) return { ...result(s, []), action: "pay", direction: "upgrade" }
  return scheduleChange(s, target, ctx)
}

function scheduleChange(s: SubState, target: { plan_code: string; cycle: Cycle }, ctx: LifecycleContext): ChangeOutcome {
  if (!s.current_period_end) return { ...result(s, []), action: "pay", direction: "upgrade" }
  const next = { ...s, scheduled_plan_code: target.plan_code, scheduled_cycle: target.cycle }
  return { ...result(next, [transition("downgrade_scheduled", s, next, ctx.now)]), action: "scheduled" }
}

/** The owner cancels: access continues to the end of the paid period (or trial), then the business falls back to free. */
export function cancel(state: SubState, ctx: LifecycleContext): Outcome {
  const s = normalizeState(state, ctx)
  if (!hasPaidAccess(s, ctx) && !inTrial(s, ctx)) return refuse("nothing_to_cancel", "There is no paid subscription or trial to cancel")
  if (s.cancel_at_period_end) return result(s, [])
  const next = { ...s, cancel_at_period_end: true, scheduled_plan_code: null, scheduled_cycle: null }
  return result(next, [transition("cancel_requested", s, next, ctx.now)])
}

/* ---------------------------------------------------------------- provider events */

function purchase(s: SubState, ev: SubscriptionEvent, ctx: LifecycleContext, kind: "purchased" | "renewed"): Outcome {
  const code = ev.plan_code ?? s.plan_code
  const plan = ctx.plan(code)
  if (!plan) return refuse("unknown_plan", `The event names a plan that does not exist: ${code}`)
  if (code === ctx.free_plan_code) return refuse("invalid_event", "A purchase cannot be for the free plan")
  const cycle = ev.cycle ?? s.cycle
  const at = new Date(ev.occurred_at)
  const periodEnd = ev.period_end ? new Date(ev.period_end) : addCycle(at, cycle)
  const next: SubState = {
    ...s, plan_code: code, cycle, status: "active", provider: ev.provider, trial_ends_at: null, current_period_start: at, current_period_end: periodEnd,
    grace_ends_at: null, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null,
  }
  return result(next, [transition(kind, s, next, at)], { activated: true })
}

/** Applies one normalized provider event. Time based changes are `advance`. */
export function applyEvent(state: SubState, ev: SubscriptionEvent, ctx: LifecycleContext): Outcome {
  const s = normalizeState(state, ctx)
  const at = new Date(ev.occurred_at)
  const paid = hasPaidAccess(s, ctx)
  // One provider owns a paid subscription: another provider's event cannot move it.
  if (paid && s.provider && s.provider !== ev.provider) return refuse("provider_mismatch", `This subscription is managed by ${s.provider}`)

  switch (ev.type) {
    case "purchased":
      return purchase(s, ev, ctx, "purchased")

    case "renewed": {
      if (!paid) return purchase(s, ev, ctx, "purchased")
      const code = ev.plan_code ?? s.scheduled_plan_code ?? s.plan_code
      const plan = ctx.plan(code)
      if (!plan) return refuse("unknown_plan", `The event names a plan that does not exist: ${code}`)
      if (code === ctx.free_plan_code) return refuse("invalid_event", "A renewal cannot be for the free plan")
      const cycle = ev.cycle ?? (code === s.scheduled_plan_code ? s.scheduled_cycle : null) ?? s.cycle
      const start = s.current_period_end && s.current_period_end <= at ? s.current_period_end : at
      let end = ev.period_end ? new Date(ev.period_end) : addCycle(start, cycle)
      if (end <= at) end = addCycle(at, cycle)
      const next: SubState = { ...s, plan_code: code, cycle, status: "active", current_period_start: start, current_period_end: end, grace_ends_at: null, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null }
      return result(next, [transition(s.status === "past_due" ? "recovered" : "renewed", s, next, at)])
    }

    case "payment_failed": {
      if (!paid || s.status === "past_due") return result(s, [])
      const plan = ctx.plan(s.plan_code)!
      const next = { ...s, status: "past_due" as const, grace_ends_at: addDays(at, plan.grace_days) }
      return result(next, [transition("payment_failed", s, next, at)])
    }

    case "recovered": {
      if (s.status !== "past_due") return result(s, [])
      const next = { ...s, status: "active" as const, grace_ends_at: null, ...(ev.period_end ? { current_period_end: new Date(ev.period_end) } : {}) }
      return result(next, [transition("recovered", s, next, at)])
    }

    case "cancelled": {
      if (!paid && !inTrial(s, ctx)) return result(s, [])
      if (s.cancel_at_period_end) return result(s, [])
      const next = { ...s, cancel_at_period_end: true, scheduled_plan_code: null, scheduled_cycle: null }
      return result(next, [transition("cancel_requested", s, next, at)])
    }

    case "expired":
    case "refunded": {
      if (onFree(s, ctx)) return result(s, [])
      const next = toFree(s, ctx)
      return result(next, [transition(ev.type, s, next, at)], { ended: paid })
    }

    case "plan_changed": {
      if (!ev.plan_code) return refuse("invalid_event", "A plan change names the plan")
      const plan = ctx.plan(ev.plan_code)
      if (!plan) return refuse("unknown_plan", `The event names a plan that does not exist: ${ev.plan_code}`)
      if (!paid) return result(s, [])
      const cycle = ev.cycle ?? s.cycle
      if (ev.plan_code === s.plan_code && cycle === s.cycle) {
        // The business keeps its plan: a pending cancel or downgrade is withdrawn.
        if (!s.cancel_at_period_end && !s.scheduled_plan_code) return result(s, [])
        const next = { ...s, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null }
        return result(next, [transition("resumed", s, next, at)])
      }
      if (ev.plan_code === ctx.free_plan_code) {
        if (!s.current_period_end) { const f = toFree(s, ctx); return result(f, [transition("switched_to_free", s, f, at)], { ended: true }) }
        const next = { ...s, scheduled_plan_code: ctx.free_plan_code, scheduled_cycle: "monthly" as Cycle }
        return result(next, [transition("downgrade_scheduled", s, next, at)])
      }
      const cur = monthlyEquivalent(ctx.plan(s.plan_code)!, s.cycle)
      const nxt = monthlyEquivalent(plan, cycle)
      if (nxt === null) return refuse("plan_not_available", "The new plan has no price for that billing cycle")
      if (cur === null || nxt > cur || !s.current_period_end) {
        const next = { ...s, plan_code: ev.plan_code, cycle, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null }
        return result(next, [transition("plan_upgraded", s, next, at)])
      }
      const next = { ...s, scheduled_plan_code: ev.plan_code, scheduled_cycle: cycle }
      return result(next, [transition("downgrade_scheduled", s, next, at)])
    }
  }
}

/* ---------------------------------------------------------------- time */

/**
 * Time based transitions at `ctx.now`; deterministic, so the daily job and a test give the same answer.
 *  - trial over with no paid period -> free plan;
 *  - grace over -> free plan;
 *  - paid period over: cancel_at_period_end -> free plan; a scheduled plan -> that plan; a sandbox subscription renews
 *    (no money moves in sandbox); any other provider that has not renewed -> past_due with grace from the period end.
 * Cascades (a long outage can cross several boundaries) are resolved in one call.
 */
export function advance(state: SubState, ctx: LifecycleContext): Applied {
  let s = normalizeState(state, ctx)
  const transitions: Transition[] = []
  let ended = false
  for (let i = 0; i < 60; i++) {
    const step = (kind: TransitionKind, next: SubState, at: Date, e = false) => { transitions.push(transition(kind, s, next, at)); s = next; ended = ended || e }
    if (inTrial(s, ctx) && s.trial_ends_at! <= ctx.now) { step("trial_expired", toFree(s, ctx), s.trial_ends_at!); continue }
    if (s.status === "past_due" && s.grace_ends_at && s.grace_ends_at <= ctx.now && !onFree(s, ctx)) { step("grace_expired", toFree(s, ctx), s.grace_ends_at, true); continue }
    if (s.status === "active" && !onFree(s, ctx) && s.current_period_end && s.current_period_end <= ctx.now) {
      const end = s.current_period_end
      if (s.cancel_at_period_end) { step("cancelled_at_period_end", toFree(s, ctx), end, true); continue }
      // Once real charging is live a sandbox subscription never renews (and a scheduled change is moot): it ends here, on Start.
      if (s.provider === "sandbox" && ctx.charging_live) { step("sandbox_ended", toFree(s, ctx), end, true); continue }
      if (s.scheduled_plan_code) {
        const code = s.scheduled_plan_code
        if (code === ctx.free_plan_code || !ctx.plan(code)) { step("scheduled_change_applied", toFree(s, ctx), end, true); continue }
        const cycle = s.scheduled_cycle ?? s.cycle
        step("scheduled_change_applied", { ...s, plan_code: code, cycle, current_period_start: end, current_period_end: addCycle(end, cycle), scheduled_plan_code: null, scheduled_cycle: null }, end)
        continue
      }
      if (s.provider === "sandbox") { step("sandbox_renewed", { ...s, current_period_start: end, current_period_end: addCycle(end, s.cycle) }, end); continue }
      step("period_lapsed", { ...s, status: "past_due", grace_ends_at: addDays(end, ctx.plan(s.plan_code)!.grace_days) }, end)
      continue
    }
    break
  }
  return result(s, transitions, { ended })
}
