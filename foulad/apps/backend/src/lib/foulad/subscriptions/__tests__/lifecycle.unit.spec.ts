import { addCycle, advance, applyEvent, cancel, requestChange, hasPaidAccess, normalizeState } from "../lifecycle"
import type { SubscriptionEvent } from "../types"
import { T0, activePro, ctxAt, days, free, iso } from "./fixtures"

const ev = (type: SubscriptionEvent["type"], o: Partial<SubscriptionEvent> = {}): SubscriptionEvent => ({
  provider: "sandbox", provider_event_id: `e-${type}`, provider_subscription_id: "sub-1", type, occurred_at: iso(T0), ...o,
})
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => { expect(r.ok).toBe(true); return r as any }
const refused = (r: any) => { expect(r.ok).toBe(false); return r.reason as string }

describe("addCycle", () => {
  it("adds a month in UTC and clamps the day", () => {
    expect(iso(addCycle(new Date("2026-01-31T10:00:00Z"), "monthly"))).toBe("2026-02-28T10:00:00.000Z")
    expect(iso(addCycle(new Date("2028-01-31T10:00:00Z"), "monthly"))).toBe("2028-02-29T10:00:00.000Z")
    expect(iso(addCycle(new Date("2026-12-15T00:00:00Z"), "monthly"))).toBe("2027-01-15T00:00:00.000Z")
  })
  it("adds a year and clamps 29 Feb", () => {
    expect(iso(addCycle(new Date("2028-02-29T00:00:00Z"), "yearly"))).toBe("2029-02-28T00:00:00.000Z")
    expect(iso(addCycle(new Date("2026-12-10T09:00:00Z"), "yearly"))).toBe("2027-12-10T09:00:00.000Z")
  })
})

describe("trial start", () => {
  it("starts a trial for a package with trial days, using the offer's days", () => {
    const r = ok(requestChange(free(), { plan_code: "pro", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("trial_started")
    expect(r.state).toMatchObject({ plan_code: "pro", status: "trialing", cycle: "monthly" })
    expect(iso(r.state.trial_ends_at!)).toBe(iso(days(T0, 14)))
    expect(r.state.trials_used).toEqual({ pro: iso(T0) })
    expect(r.activated).toBe(false)
    expect(r.transitions.map((t) => t.kind)).toEqual(["trial_started"])
  })
  it("uses each package's own trial days", () => {
    const ctx = ctxAt(T0, { plan: (c) => (c === "pro" ? { code: "pro", public: true, contact_sales: false, available_for_new: true, trial_days: 30, grace_days: 7, price: { monthly: 9.9, yearly: 99 } } : undefined) })
    const r = ok(requestChange(free(), { plan_code: "pro", cycle: "yearly" }, ctx))
    expect(iso(r.state.trial_ends_at!)).toBe(iso(days(T0, 30)))
    expect(r.state.cycle).toBe("yearly")
  })
  it("never starts a second trial for the same plan code", () => {
    const used = free({ trials_used: { pro: iso(days(T0, -100)) } })
    const r = ok(requestChange(used, { plan_code: "pro", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("pay")
    expect(r.state).toEqual(used)
  })
  it("allows a trial of another plan whose own trial is unused", () => {
    const s = free({ trials_used: { pro: iso(days(T0, -100)) } })
    const r = ok(requestChange(s, { plan_code: "growth", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("trial_started")
    expect(Object.keys(r.state.trials_used).sort()).toEqual(["growth", "pro"])
  })
  it("a package without trial days needs a purchase", () => {
    const ctx = ctxAt(T0, { plan: (c) => (c === "pro" ? { code: "pro", public: true, contact_sales: false, available_for_new: true, trial_days: 0, grace_days: 7, price: { monthly: 9.9, yearly: 99 } } : undefined) })
    const r = ok(requestChange(free(), { plan_code: "pro", cycle: "monthly" }, ctx))
    expect(r).toMatchObject({ action: "pay", direction: "new" })
  })
  it("never starts a trial while a paid period runs", () => {
    const r = ok(requestChange(activePro(), { plan_code: "growth", cycle: "monthly" }, ctxAt(T0)))
    expect(r).toMatchObject({ action: "pay", direction: "upgrade" })
    expect(r.state.trials_used).toEqual({})
  })
  it("a running trial of one plan can switch to another plan's unused trial", () => {
    const t = free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, 5), trials_used: { pro: iso(days(T0, -9)) } })
    const r = ok(requestChange(t, { plan_code: "growth", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("trial_started")
    expect(r.state.plan_code).toBe("growth")
  })
  it("re-choosing the running trial's plan is a no-op; its cycle may change", () => {
    const t = free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, 5), trials_used: { pro: iso(days(T0, -9)) } })
    expect(ok(requestChange(t, { plan_code: "pro", cycle: "monthly" }, ctxAt(T0))).action).toBe("noop")
    const y = ok(requestChange(t, { plan_code: "pro", cycle: "yearly" }, ctxAt(T0)))
    expect(y).toMatchObject({ action: "applied" })
    expect(y.state.cycle).toBe("yearly")
    expect(iso(y.state.trial_ends_at!)).toBe(iso(days(T0, 5)))
  })
})

describe("packages that cannot be self-selected", () => {
  it.each([
    ["enterprise", "contact_sales_required"],
    ["hidden", "plan_not_available"],
    ["legacy", "plan_not_available"],
    ["nope", "plan_not_found"],
  ])("refuses %s", (code, reason) => {
    expect(refused(requestChange(free(), { plan_code: code, cycle: "monthly" }, ctxAt(T0)))).toBe(reason)
  })
  it("refuses a cycle the plan has no price for", () => {
    const ctx = ctxAt(T0, { plan: (c) => (c === "pro" ? { code: "pro", public: true, contact_sales: false, available_for_new: true, trial_days: 14, grace_days: 7, price: { monthly: 9.9, yearly: null } } : undefined) })
    expect(refused(requestChange(free(), { plan_code: "pro", cycle: "yearly" }, ctx))).toBe("plan_not_available")
  })
  it("a business already on a plan that is no longer for new subscriptions keeps it (resume)", () => {
    const s = free({ plan_code: "legacy", status: "active", current_period_end: days(T0, 5), cancel_at_period_end: true })
    expect(ok(requestChange(s, { plan_code: "legacy", cycle: "monthly" }, ctxAt(T0))).action).toBe("resumed")
  })
})

describe("upgrade and downgrade", () => {
  it("an upgrade is a purchase applied at once, not scheduled", () => {
    const r = ok(requestChange(activePro(), { plan_code: "growth", cycle: "monthly" }, ctxAt(T0)))
    expect(r).toMatchObject({ action: "pay", direction: "upgrade" })
    const up = ok(applyEvent(activePro(), ev("plan_changed", { plan_code: "growth", cycle: "monthly" }), ctxAt(T0)))
    expect(up.state).toMatchObject({ plan_code: "growth", status: "active", scheduled_plan_code: null })
    expect(iso(up.state.current_period_end!)).toBe(iso(days(T0, 20)))
    expect(up.transitions.map((t) => t.kind)).toEqual(["plan_upgraded"])
  })
  it("a downgrade is scheduled at period end and the current plan stays", () => {
    const s = activePro({ plan_code: "growth" })
    const r = ok(requestChange(s, { plan_code: "pro", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("scheduled")
    expect(r.state).toMatchObject({ plan_code: "growth", scheduled_plan_code: "pro", scheduled_cycle: "monthly", status: "active" })
    // Nothing changes before the period ends...
    expect(advance(r.state, ctxAt(days(T0, 19))).state.plan_code).toBe("growth")
    // ...and at the period end the scheduled plan applies with a new period.
    const after = advance(r.state, ctxAt(days(T0, 20)))
    expect(after.state).toMatchObject({ plan_code: "pro", scheduled_plan_code: null, status: "active" })
    expect(iso(after.state.current_period_start!)).toBe(iso(days(T0, 20)))
    expect(iso(after.state.current_period_end!)).toBe(iso(addCycle(days(T0, 20), "monthly")))
    expect(after.transitions.map((t) => t.kind)).toEqual(["scheduled_change_applied"])
  })
  it("downgrading to the free plan from a paid period is scheduled, then falls back to free", () => {
    const r = ok(requestChange(activePro(), { plan_code: "start", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("scheduled")
    expect(r.state.scheduled_plan_code).toBe("start")
    const after = advance(r.state, ctxAt(days(T0, 21)))
    expect(after.state).toMatchObject({ plan_code: "start", status: "complimentary", current_period_end: null, scheduled_plan_code: null })
    expect(after.ended).toBe(true)
  })
  it("monthly to yearly on the same plan (cheaper per month) waits for the period end; yearly to monthly too", () => {
    const m = ok(requestChange(activePro(), { plan_code: "pro", cycle: "yearly" }, ctxAt(T0)))
    expect(m).toMatchObject({ action: "scheduled" })
    expect(m.state).toMatchObject({ plan_code: "pro", cycle: "monthly", scheduled_plan_code: "pro", scheduled_cycle: "yearly" })
    const after = advance(m.state, ctxAt(days(T0, 20)))
    expect(after.state).toMatchObject({ plan_code: "pro", cycle: "yearly" })
    expect(iso(after.state.current_period_end!)).toBe(iso(addCycle(days(T0, 20), "yearly")))
  })
  it("choosing the current plan again withdraws a scheduled change or a pending cancel", () => {
    const s = activePro({ scheduled_plan_code: "start", scheduled_cycle: "monthly", cancel_at_period_end: false })
    const r = ok(requestChange(s, { plan_code: "pro", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("resumed")
    expect(r.state.scheduled_plan_code).toBeNull()
    expect(ok(requestChange(r.state, { plan_code: "pro", cycle: "monthly" }, ctxAt(T0))).action).toBe("noop")
  })
  it("a provider plan_changed event schedules a cheaper plan and applies a dearer one at once", () => {
    const down = ok(applyEvent(activePro({ plan_code: "growth" }), ev("plan_changed", { plan_code: "pro", cycle: "monthly" }), ctxAt(T0)))
    expect(down.state).toMatchObject({ plan_code: "growth", scheduled_plan_code: "pro" })
    const same = ok(applyEvent(down.state, ev("plan_changed", { plan_code: "growth", cycle: "monthly" }), ctxAt(T0)))
    expect(same.state.scheduled_plan_code).toBeNull()
    expect(same.transitions.map((t) => t.kind)).toEqual(["resumed"])
  })
  it("free to a paid plan with a trial used is a purchase", () => {
    expect(ok(requestChange(free({ trials_used: { pro: "x" } }), { plan_code: "pro", cycle: "monthly" }, ctxAt(T0))).action).toBe("pay")
  })
})

describe("free plan targets", () => {
  it("is a no-op on the free plan", () => {
    expect(ok(requestChange(free(), { plan_code: "start", cycle: "monthly" }, ctxAt(T0))).action).toBe("noop")
  })
  it("ends a trial at once (nothing was paid) and keeps the trial recorded", () => {
    const t = free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, 5), trials_used: { pro: iso(T0) } })
    const r = ok(requestChange(t, { plan_code: "start", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("switched_to_free")
    expect(r.state).toMatchObject({ plan_code: "start", status: "complimentary", trial_ends_at: null, trials_used: { pro: iso(T0) } })
    expect(r.ended).toBe(false)
  })
  it("switches a past_due business to free at once", () => {
    const s = activePro({ status: "past_due", grace_ends_at: days(T0, 3) })
    const r = ok(requestChange(s, { plan_code: "start", cycle: "monthly" }, ctxAt(T0)))
    expect(r.action).toBe("switched_to_free")
    expect(r.ended).toBe(true)
  })
})

describe("trial end", () => {
  const trial = free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, 14), trials_used: { pro: iso(T0) } })
  it("keeps the trial until its end", () => {
    const r = advance(trial, ctxAt(days(T0, 14.5 - 1)))
    expect(r.state.status).toBe("trialing")
    expect(r.transitions).toEqual([])
  })
  it("with no paid period falls back to the free plan, complimentary, and keeps the trial record", () => {
    const r = advance(trial, ctxAt(days(T0, 14)))
    expect(r.state).toMatchObject({ plan_code: "start", status: "complimentary", trial_ends_at: null, current_period_end: null })
    expect(r.state.trials_used).toEqual({ pro: iso(T0) })
    expect(r.transitions.map((t) => t.kind)).toEqual(["trial_expired"])
    expect(r.ended).toBe(false)
  })
  it("a purchase during the trial converts it: no fallback at the old trial end", () => {
    const bought = ok(applyEvent(trial, ev("purchased", { plan_code: "pro", cycle: "monthly" }), ctxAt(days(T0, 3))))
    expect(bought.state).toMatchObject({ status: "active", trial_ends_at: null, plan_code: "pro" })
    expect(bought.activated).toBe(true)
    expect(advance(bought.state, ctxAt(days(T0, 15))).state.status).toBe("active")
  })
  it("a business cancelling a trial keeps it to its end, then falls back", () => {
    const c = ok(cancel(trial, ctxAt(T0)))
    expect(c.state.cancel_at_period_end).toBe(true)
    expect(c.state.status).toBe("trialing")
    expect(advance(c.state, ctxAt(days(T0, 14))).state.plan_code).toBe("start")
  })
})

describe("payment failure, grace and recovery", () => {
  it("payment_failed moves to past_due with grace_ends_at = now + the offer's grace days", () => {
    const r = ok(applyEvent(activePro(), ev("payment_failed"), ctxAt(T0)))
    expect(r.state.status).toBe("past_due")
    expect(iso(r.state.grace_ends_at!)).toBe(iso(days(T0, 7)))
    expect(r.state.plan_code).toBe("pro") // access continues during grace
  })
  it("uses the plan's own grace days, and zero grace falls back at once on the next advance", () => {
    const s = activePro({ plan_code: "nograce" })
    const r = ok(applyEvent(s, ev("payment_failed"), ctxAt(T0)))
    expect(iso(r.state.grace_ends_at!)).toBe(iso(T0))
    expect(advance(r.state, ctxAt(T0)).state.plan_code).toBe("start")
  })
  it("a second failure does not extend the grace", () => {
    const first = ok(applyEvent(activePro(), ev("payment_failed"), ctxAt(T0)))
    const second = ok(applyEvent(first.state, ev("payment_failed", { provider_event_id: "e2", occurred_at: iso(days(T0, 2)) }), ctxAt(days(T0, 2))))
    expect(iso(second.state.grace_ends_at!)).toBe(iso(days(T0, 7)))
    expect(second.transitions).toEqual([])
  })
  it("recovered returns to active and clears grace", () => {
    const failed = ok(applyEvent(activePro(), ev("payment_failed"), ctxAt(T0))).state
    const r = ok(applyEvent(failed, ev("recovered", { occurred_at: iso(days(T0, 2)) }), ctxAt(days(T0, 2))))
    expect(r.state).toMatchObject({ status: "active", grace_ends_at: null, plan_code: "pro" })
  })
  it("a renewal after a failure also recovers", () => {
    const failed = ok(applyEvent(activePro(), ev("payment_failed"), ctxAt(T0))).state
    const r = ok(applyEvent(failed, ev("renewed", { occurred_at: iso(days(T0, 1)), period_end: iso(days(T0, 40)) }), ctxAt(days(T0, 1))))
    expect(r.state.status).toBe("active")
    expect(r.transitions.map((t) => t.kind)).toEqual(["recovered"])
    expect(iso(r.state.current_period_end!)).toBe(iso(days(T0, 40)))
  })
  it("grace end falls back to the free plan as complimentary (not suspended) and ends the paid subscription", () => {
    const failed = ok(applyEvent(activePro(), ev("payment_failed"), ctxAt(T0))).state
    expect(advance(failed, ctxAt(days(T0, 6.9))).state.status).toBe("past_due")
    const r = advance(failed, ctxAt(days(T0, 7)))
    expect(r.state).toMatchObject({ plan_code: "start", status: "complimentary", grace_ends_at: null, current_period_end: null, cancel_at_period_end: false })
    expect(r.ended).toBe(true)
    expect(r.transitions.map((t) => t.kind)).toEqual(["grace_expired"])
  })
  it("payment_failed on a free business or a trial is ignored", () => {
    expect(ok(applyEvent(free(), ev("payment_failed"), ctxAt(T0))).transitions).toEqual([])
    const t = free({ plan_code: "pro", status: "trialing", trial_ends_at: days(T0, 5) })
    expect(ok(applyEvent(t, ev("payment_failed"), ctxAt(T0))).state).toEqual(t)
  })
  it("recovered when nothing is past due is ignored", () => {
    expect(ok(applyEvent(activePro(), ev("recovered"), ctxAt(T0))).transitions).toEqual([])
  })
})

describe("cancel", () => {
  it("sets cancel_at_period_end and keeps access", () => {
    const r = ok(cancel(activePro(), ctxAt(T0)))
    expect(r.state).toMatchObject({ cancel_at_period_end: true, plan_code: "pro", status: "active" })
    expect(ok(cancel(r.state, ctxAt(T0))).transitions).toEqual([])
  })
  it("at period end falls back to the free plan", () => {
    const c = ok(cancel(activePro(), ctxAt(T0))).state
    expect(advance(c, ctxAt(days(T0, 19))).state.plan_code).toBe("pro")
    const r = advance(c, ctxAt(days(T0, 20)))
    expect(r.state).toMatchObject({ plan_code: "start", status: "complimentary", cancel_at_period_end: false })
    expect(r.ended).toBe(true)
    expect(r.transitions.map((t) => t.kind)).toEqual(["cancelled_at_period_end"])
  })
  it("cancelling a pending downgrade replaces it", () => {
    const s = activePro({ scheduled_plan_code: "start", scheduled_cycle: "monthly" })
    expect(ok(cancel(s, ctxAt(T0))).state.scheduled_plan_code).toBeNull()
  })
  it("there is nothing to cancel on the free plan", () => {
    expect(refused(cancel(free(), ctxAt(T0)))).toBe("nothing_to_cancel")
  })
  it("a provider cancelled event sets the same flag, and renewal turns it off again", () => {
    const c = ok(applyEvent(activePro({ provider: "apple" }), ev("cancelled", { provider: "apple" }), ctxAt(T0)))
    expect(c.state.cancel_at_period_end).toBe(true)
    const r = ok(applyEvent(c.state, ev("renewed", { provider: "apple", occurred_at: iso(days(T0, 20)) }), ctxAt(days(T0, 20))))
    expect(r.state.cancel_at_period_end).toBe(false)
  })
})

describe("period end and renewal", () => {
  it("a sandbox subscription renews itself (no money moves in sandbox)", () => {
    const r = advance(activePro(), ctxAt(days(T0, 20)))
    expect(r.state).toMatchObject({ plan_code: "pro", status: "active" })
    expect(iso(r.state.current_period_end!)).toBe(iso(addCycle(days(T0, 20), "monthly")))
    expect(r.transitions.map((t) => t.kind)).toEqual(["sandbox_renewed"])
  })
  it("once charging is live a sandbox subscription ends at its period end on Start instead of renewing, even with a scheduled change", () => {
    const end = ctxAt(days(T0, 20), { charging_live: true })
    const r = advance(activePro(), end)
    expect(r.state).toMatchObject({ plan_code: "start", status: "complimentary" })
    expect(r.transitions.map((t) => t.kind)).toEqual(["sandbox_ended"])
    expect(r.ended).toBe(true)
    // Before the end nothing changes, and a scheduled change does not keep it alive.
    expect(advance(activePro(), ctxAt(days(T0, 5), { charging_live: true })).transitions).toEqual([])
    expect(advance({ ...activePro(), scheduled_plan_code: "growth", scheduled_cycle: "monthly" }, end).state.plan_code).toBe("start")
    // Another provider's subscription is not a sandbox one.
    expect(advance({ ...activePro(), provider: "tap" }, end).transitions.map((t) => t.kind)).toEqual(["period_lapsed"])
  })
  it("catches up several periods in one call", () => {
    const r = advance(activePro(), ctxAt(days(T0, 100)))
    expect(r.state.current_period_end!.getTime()).toBeGreaterThan(days(T0, 100).getTime())
    expect(r.transitions.length).toBeGreaterThanOrEqual(3)
  })
  it("another provider that did not renew goes past_due with grace from the period end, then falls back", () => {
    const s = activePro({ provider: "apple" })
    const lapsed = advance(s, ctxAt(days(T0, 21)))
    expect(lapsed.state.status).toBe("past_due")
    expect(iso(lapsed.state.grace_ends_at!)).toBe(iso(days(T0, 27)))
    const gone = advance(s, ctxAt(days(T0, 28)))
    expect(gone.state.plan_code).toBe("start")
    expect(gone.transitions.map((t) => t.kind)).toEqual(["period_lapsed", "grace_expired"])
  })
  it("renewed extends the period from the old end and applies a scheduled plan", () => {
    const s = activePro({ provider: "apple", plan_code: "growth", scheduled_plan_code: "pro", scheduled_cycle: "monthly" })
    const r = ok(applyEvent(s, ev("renewed", { provider: "apple", occurred_at: iso(days(T0, 20)) }), ctxAt(days(T0, 20))))
    expect(r.state).toMatchObject({ plan_code: "pro", scheduled_plan_code: null, status: "active" })
    expect(iso(r.state.current_period_start!)).toBe(iso(days(T0, 20)))
    expect(iso(r.state.current_period_end!)).toBe(iso(addCycle(days(T0, 20), "monthly")))
  })
  it("does not touch a free business", () => {
    const r = advance(free(), ctxAt(days(T0, 400)))
    expect(r.state).toEqual(free())
    expect(r.transitions).toEqual([])
  })
})

describe("purchase, expiry and refund events", () => {
  it("purchased starts a paid period and records activation", () => {
    const r = ok(applyEvent(free(), ev("purchased", { provider: "apple", plan_code: "pro", cycle: "yearly", period_end: iso(days(T0, 365)) }), ctxAt(T0)))
    expect(r.state).toMatchObject({ plan_code: "pro", cycle: "yearly", status: "active", provider: "apple", trial_ends_at: null })
    expect(iso(r.state.current_period_end!)).toBe(iso(days(T0, 365)))
    expect(r.activated).toBe(true)
  })
  it("computes the period end when the provider sends none", () => {
    const r = ok(applyEvent(free(), ev("purchased", { plan_code: "pro", cycle: "monthly" }), ctxAt(T0)))
    expect(iso(r.state.current_period_end!)).toBe(iso(addCycle(T0, "monthly")))
  })
  it("refuses a purchase of an unknown plan or of the free plan", () => {
    expect(refused(applyEvent(free(), ev("purchased", { plan_code: "zzz" }), ctxAt(T0)))).toBe("unknown_plan")
    expect(refused(applyEvent(free(), ev("purchased", { plan_code: "start" }), ctxAt(T0)))).toBe("invalid_event")
    expect(refused(applyEvent(free(), ev("purchased"), ctxAt(T0)))).toBe("invalid_event")
  })
  it("a renewal for a business with no paid period acts as a purchase", () => {
    const r = ok(applyEvent(free(), ev("renewed", { plan_code: "pro" }), ctxAt(T0)))
    expect(r.state.status).toBe("active")
    expect(r.transitions.map((t) => t.kind)).toEqual(["purchased"])
  })
  it("expired and refunded fall back to free at once; on a free business they are ignored", () => {
    for (const type of ["expired", "refunded"] as const) {
      const r = ok(applyEvent(activePro(), ev(type), ctxAt(T0)))
      expect(r.state).toMatchObject({ plan_code: "start", status: "complimentary" })
      expect(r.transitions.map((t) => t.kind)).toEqual([type])
      expect(r.ended).toBe(true)
      expect(ok(applyEvent(free(), ev(type), ctxAt(T0))).transitions).toEqual([])
    }
  })
  it("one provider owns a paid subscription: another provider's events are refused", () => {
    expect(refused(applyEvent(activePro({ provider: "apple" }), ev("expired", { provider: "tap" }), ctxAt(T0)))).toBe("provider_mismatch")
    // A free business may be taken over by any provider.
    expect(ok(applyEvent(free({ provider: "apple" }), ev("purchased", { provider: "tap", plan_code: "pro" }), ctxAt(T0))).state.provider).toBe("tap")
  })
  it("a plan_changed event for a business with no paid access changes nothing", () => {
    const r = ok(applyEvent(free(), ev("plan_changed", { plan_code: "pro" }), ctxAt(T0)))
    expect(r.state).toEqual(free())
  })
})

describe("legacy shapes", () => {
  it("a free account reading trialing with no trial is complimentary", () => {
    const legacy = free({ status: "trialing" })
    expect(normalizeState(legacy, ctxAt(T0)).status).toBe("complimentary")
    expect(hasPaidAccess(legacy, ctxAt(T0))).toBe(false)
  })
  it("never mutates its input", () => {
    const s = activePro()
    const snapshot = JSON.stringify(s)
    advance(s, ctxAt(days(T0, 100)))
    applyEvent(s, ev("expired"), ctxAt(T0))
    requestChange(s, { plan_code: "start", cycle: "monthly" }, ctxAt(T0))
    cancel(s, ctxAt(T0))
    expect(JSON.stringify(s)).toBe(snapshot)
  })
})
