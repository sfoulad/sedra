import type { PlanFacts, SubState } from "../types"
import type { LifecycleContext } from "../lifecycle"

export const T0 = new Date("2026-12-10T09:00:00.000Z")
export const iso = (d: Date) => d.toISOString()
export const days = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000)

const plan = (code: string, o: Partial<PlanFacts> = {}): PlanFacts => ({
  code, public: true, contact_sales: false, available_for_new: true, trial_days: 0, grace_days: 7, price: { monthly: 0, yearly: 0 }, ...o,
})

export const PLANS: Record<string, PlanFacts> = {
  start: plan("start"),
  pro: plan("pro", { trial_days: 14, price: { monthly: 9.9, yearly: 99 } }),
  growth: plan("growth", { trial_days: 14, price: { monthly: 24.9, yearly: 249 } }),
  enterprise: plan("enterprise", { contact_sales: true, price: { monthly: null, yearly: null } }),
  hidden: plan("hidden", { public: false, price: { monthly: 5, yearly: 50 } }),
  legacy: plan("legacy", { available_for_new: false, price: { monthly: 4, yearly: 40 } }),
  nograce: plan("nograce", { grace_days: 0, price: { monthly: 3, yearly: 30 } }),
}

export const ctxAt = (now: Date, extra: Partial<LifecycleContext> = {}): LifecycleContext => ({
  now, free_plan_code: "start", plan: (c) => PLANS[c], ...extra,
})

export const free = (o: Partial<SubState> = {}): SubState => ({
  plan_code: "start", cycle: "monthly", status: "complimentary", provider: "sandbox", trial_ends_at: null, current_period_start: null, current_period_end: null,
  grace_ends_at: null, cancel_at_period_end: false, scheduled_plan_code: null, scheduled_cycle: null, trials_used: {}, ...o,
})

/** An active paid subscription whose period started 10 days before T0 and ends 20 days after. */
export const activePro = (o: Partial<SubState> = {}): SubState => free({
  plan_code: "pro", status: "active", provider: "sandbox", current_period_start: days(T0, -10), current_period_end: days(T0, 20), ...o,
})
