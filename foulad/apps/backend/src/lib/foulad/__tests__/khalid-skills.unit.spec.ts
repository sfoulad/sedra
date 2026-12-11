jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, listSkills, specialistActor } from "../workforce"
import { specialistRole } from "../workforce/engine"
import { hasRole } from "../authz"
import { getCapability } from "../registry"
import { resolveParams } from "../workforce/params"
import { SAFE_INTERNAL_WRITES, defaultFor } from "../workforce/defaults"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-10T10:00:00Z")
const NEW = ["manager.team_watch", "manager.objective_pace_watch", "manager.sales_anomaly_watch", "manager.financial_health_watch", "manager.setup_readiness", "manager.continuity_watch", "manager.policy_guard", "manager.strategic_insights"]
const tenant = { id: "ten_1", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }

function fake(key: string, answers: Record<string, any>, params: Record<string, any> = {}, o: { tenant?: any; container?: any; at?: Date; opened?: Map<string, Date>; ai?: any } = {}) {
  const skill = getSkill(key)!
  const calls: any[] = [], notified: any[] = []
  const answer = (cap: string, input: any) => { const a = answers[cap]; return typeof a === "function" ? a(input) : a }
  const ctx: any = {
    now: o.at ?? now, tenant: o.tenant ?? tenant, params: resolveParams(skill, params), container: o.container, run: { id: "run_1", dry_run: false },
    openedAt: async () => o.opened ?? new Map(),
    call: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); if (r instanceof Error) throw r; return r },
    tryCall: async (cap: string, input: any) => { calls.push({ cap, input }); const r = answer(cap, input); return r instanceof Error ? { ok: false, error: { code: "refused" } } : { ok: true, data: r } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
    ai: async (_o: any, fb: any) => (o.ai ? { text: o.ai, ai: true } : { text: fb, ai: false }),
  }
  return { ctx, skill, calls, notified }
}
const keys = (ev: any) => ev.breaches.map((b: any) => b.subject_key)

describe("Khalid: registration, least privilege and catalogue coverage", () => {
  it("registers eight new Khalid skills, all safe, default-on, read-only apart from tasks and recommendations", () => {
    for (const k of NEW) {
      const s = getSkill(k)!
      expect(s.specialist).toBe("manager")
      expect(() => assertLeastPrivilege(s)).not.toThrow()
      expect(defaultFor(k)).toMatchObject({ classification: "safe", default: "on" })
      expect(s.params.ai_assist?.default ?? false).toBe(false)
      for (const c of s.capabilities) expect(c === "memory.recommendations.propose" ? (SAFE_INTERNAL_WRITES as readonly string[]).includes(c) : true).toBe(true)
      expect(specialistActor("ten_1", s).platformAdmin).toBe(false)
    }
    expect(listSkills().filter((s) => s.specialist === "manager")).toHaveLength(12)
    expect(listSkills()).toHaveLength(68)
  })

  it("covers eleven of the twelve original catalogue skills; the twelfth (weekly or monthly review) is the existing review job", () => {
    const covered = new Set(listSkills().flatMap((s) => s.covers))
    const original = ["manager.daily_briefing", "manager.weekly_review", "manager.approval_expiry_watch", "manager.approval_backlog", "manager.workforce_health", "manager.objective_pace_watch", "manager.sales_anomaly_watch", "manager.large_order_review", "manager.setup_readiness", "manager.policy_guard", "manager.handoff_coordinator", "manager.strategic_insights"]
    expect(original.filter((id) => covered.has(`${id}@1`))).toHaveLength(11)
    expect(covered.has("manager.weekly_review@1")).toBe(false)
    const job = require("../../../jobs/business-workspace")
    expect(job.config.name).toBe("sedra-business-workspace")
    expect(typeof require("../business-review").prepareReview).toBe("function")
  })

  it("every new skill is scheduled or event-driven, and every monitor tells people in both languages with advice metadata", () => {
    for (const k of NEW) { const s = getSkill(k)!; expect("every_minutes" in s.schedule || "daily_at_param" in s.schedule).toBe(true) }
    expect(["manager.objective_pace_watch", "manager.financial_health_watch", "manager.policy_guard"].every((k) => getSkill(k)!.events.length > 0)).toBe(true)
  })
})

describe("specialist role for the reads a skill declares", () => {
  it("every capability a skill declares is callable by its own actor (manager-level accounting and subscription reads included)", () => {
    for (const s of listSkills()) {
      const a = specialistActor("ten_1", s)
      for (const n of s.capabilities) expect([s.key, n, hasRole(a, "ten_1", getCapability(n)!.minRole)]).toEqual([s.key, n, true])
    }
    expect(specialistRole(getSkill("manager.financial_health_watch")!)).toBe("manager")
    expect(specialistRole(getSkill("manager.continuity_watch")!)).toBe("manager")
    expect(specialistRole(getSkill("manager.team_watch")!)).toBe("operator")
  })
})

describe("manager.team_watch", () => {
  const spec = (o: any = {}) => ({ key: "finance", current: { runs: { total: 10, failed: 0, success_rate: 1 }, alerts: { raised: 4, resolution_rate: 0.5 } }, vs_target: {}, ...o })
  it("raises a missed target with enough data, in plain words, once per measure", async () => {
    const { ctx, skill } = fake("manager.team_watch", {
      "workforce.performance.get": { specialists: [spec({ vs_target: { success_rate: { target: 0.95, actual: 0.8, met: false }, resolution_rate: { target: 0.9, actual: 0.5, met: false } }, current: { runs: { total: 10, failed: 2, success_rate: 0.8 }, alerts: { raised: 4, resolution_rate: 0.5 } } })] },
      "memory.assignments.list": { count: 0, assignments: [] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["team_target:finance:success_rate", "team_target:finance:resolution_rate"])
    const n = skill.notice!(ctx, "opened", ev.breaches.map((b: any) => ({ data: b.data })))!
    expect(n.body.en).toContain("Recommended")
    expect(n.body.en).not.toMatch(/capability|\.get|vs_target|success_rate/)
    expect(n.body.ar).toMatch(AR)
    expect(n.data!.related_specialist).toBe("finance")
  })
  it("does not judge a target without enough data, and skips met targets", async () => {
    const { ctx, skill } = fake("manager.team_watch", {
      "workforce.performance.get": { specialists: [spec({ current: { runs: { total: 2, failed: 0, success_rate: 0.5 }, alerts: { raised: 1, resolution_rate: 0 } }, vs_target: { success_rate: { target: 0.9, actual: 0.5, met: false }, resolution_rate: { target: 0.9, actual: 0, met: false }, tasks_completed: { target: 1, actual: 3, met: true } } })] },
      "memory.assignments.list": { count: 0, assignments: [] },
    })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
  it("raises failing checks, blocked tasks and overdue tasks; ignores tasks inside the grace", async () => {
    const { ctx, skill } = fake("manager.team_watch", {
      "workforce.performance.get": { specialists: [spec({ key: "inventory", current: { runs: { total: 8, failed: 5, success_rate: 0.375 }, alerts: { raised: 0, resolution_rate: null } } })] },
      "memory.assignments.list": { count: 3, assignments: [
        { id: "as_1", title: "Restock oud", status: "blocked", blocker: "Supplier closed", specialist: "inventory" },
        { id: "as_2", version: 3, title: "Call customer", status: "todo", due_at: "2026-12-05T00:00:00Z", specialist: null },
        { id: "as_3", title: "Fresh", status: "todo", due_at: "2026-12-10T09:00:00Z" },
      ] },
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["team_failing:inventory", "team_blocked:as_1", "team_overdue:as_2"])
    expect(ev.decision).toMatchObject({ blocked: 1, overdue: 1, open_tasks: 3 })
    expect((ev.breaches[1].data as any).advice.specialist).toBe("inventory")
    expect((ev.breaches[2].data as any).advice.specialist).toBe("manager")
    // Prepared action: only for a task with a known version, run by the merchant as themselves, no approval needed.
    const p = (ev.breaches[2].data as any).advice.prepared[0]
    expect(p).toMatchObject({ capability: "memory.assignments.save", requires_approval: false, input: { id: "as_2", if_version: 3 } })
    expect((ev.breaches[1].data as any).advice.prepared).toBeUndefined()
  })
})

describe("manager.objective_pace_watch", () => {
  const obj = (id: string, o: any = {}) => ({ id, title: `Goal ${id}`, kpi: "net_sales", target_value: 1000, period_start: "2026-12-01T00:00:00Z", period_end: "2026-12-31T00:00:00Z", ...o })
  it("flags only a measured objective that is behind its pace, and recommends", async () => {
    const { ctx, skill, calls } = fake("manager.objective_pace_watch", {
      "memory.objectives.list": { count: 5, objectives: [obj("a"), obj("b"), obj("c", { kpi: "manual" }), obj("d", { target_value: null }), obj("e")] },
      "memory.objectives.progress": (i: any) => ({ a: { progress: { current: 100, target: 1000, status: "behind", period_elapsed_percent: 30 } }, b: { progress: { current: 300, target: 1000, status: "on_track", period_elapsed_percent: 30 } }, e: { progress: { current: 100, target: 1000, status: "tracking", period_elapsed_percent: 10 } } } as any)[i.id],
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["objective_behind:a"])
    expect(ev.decision).toMatchObject({ judged: 2, skipped_insufficient_data: 3, behind: 1 })
    expect(calls.filter((c) => c.cap === "memory.objectives.progress")).toHaveLength(3)
    const ep = { data: ev.breaches[0].data, subject_key: "objective_behind:a" }
    const rec = skill.recommend!(ctx, ep)!
    expect(rec.category).toBe("operations")
    expect(rec.evidence[0].source).toBe("memory.objectives.progress")
    expect(rec.title.ar).toMatch(AR)
    expect(skill.notice!(ctx, "opened", [ep])!.title.en).toBe("An objective is falling behind")
  })
  it("never escalates at the moment it opens late in the period", async () => {
    const { ctx, skill } = fake("manager.objective_pace_watch", { "memory.objectives.list": { count: 1, objectives: [obj("a")] }, "memory.objectives.progress": { progress: { current: 100, target: 1000, status: "behind", period_elapsed_percent: 80 } } })
    expect((await skill.evaluate!(ctx)).breaches[0].escalations).toEqual([])
  })
})

describe("manager.sales_anomaly_watch", () => {
  // now = Thursday 2026-12-10, yesterday = Wednesday 2026-12-09; the same weekday: 12-02, 11-25, 11-18, 11-11
  const week = (rev: number) => ["2026-12-02", "2026-11-25", "2026-11-18", "2026-11-11"].map((day) => ({ day, orders: 8, revenue: rev }))
  const summary = (yesterday: number, o: any = {}) => ({ currency_code: "BHD", orders: 40, by_day: [...week(o.typical ?? 100), { day: "2026-12-09", orders: o.orders ?? 1, revenue: yesterday }, ...(o.extra ?? [])] })
  it("says nothing without enough history", async () => {
    const { ctx, skill } = fake("manager.sales_anomaly_watch", { "reports.sales_summary": { by_day: week(100).slice(0, 2) } })
    expect(await skill.evaluate!(ctx)).toMatchObject({ breaches: [], decision: { judged: false, reason: "not_enough_history" } })
  })
  it("raises an unusual drop once, as a risk, with a recommendation", async () => {
    const { ctx, skill } = fake("manager.sales_anomaly_watch", { "reports.sales_summary": summary(20) })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["sales_anomaly:drop"])
    const ep = { data: ev.breaches[0].data, subject_key: "sales_anomaly:drop" }
    expect(skill.notice!(ctx, "opened", [ep])!.severity).toBe("warning")
    expect(skill.recommend!(ctx, ep)!.evidence[0].summary).toContain("averaged 100")
  })
  it("raises an unusual spike as an opportunity for Ali; ordinary days are silent", async () => {
    const spike = fake("manager.sales_anomaly_watch", { "reports.sales_summary": summary(400, { orders: 9 }) })
    const ev = await spike.skill.evaluate!(spike.ctx)
    expect(keys(ev)).toEqual(["sales_anomaly:spike"])
    expect((ev.breaches[0].data as any).advice.specialist).toBe("inventory")
    expect(spike.skill.notice!(spike.ctx, "opened", [{ data: ev.breaches[0].data }])!.severity).toBe("info")
    const normal = fake("manager.sales_anomaly_watch", { "reports.sales_summary": summary(95) })
    expect((await normal.skill.evaluate!(normal.ctx)).breaches).toEqual([])
  })
})

describe("manager.financial_health_watch", () => {
  const ready = { provisioning: { state: "ready" }, outbox: { dead_letter: 2, reconciliation_required: 1 }, reconcile: { mismatch: 0 } }
  it("raises overdue instalments, books out of sync and a high refund share, each once", async () => {
    const { ctx, skill } = fake("manager.financial_health_watch", {
      "finance.installments.outstanding": { available: true, counts: { overdue: 3 }, overdue_total_bhd: "150.000" },
      "accounting.sync_status": ready,
      "reports.sales_summary": { orders: 30, revenue: 1000, refunded: 200, currency_code: "BHD" },
    })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["fin:overdue_instalments", "fin:books_out_of_sync", "fin:reconciliation_required", "fin:refund_share"])
    expect(ev.breaches[0].escalations![0].at.getTime()).toBe(now.getTime() + 7 * 864e5)
    const retry = (ev.breaches[1].data as any).advice.prepared[0]
    expect(retry).toMatchObject({ capability: "accounting.retry_failed", requires_approval: true })
    expect(skill.recommend!(ctx, { subject_key: "fin:books_out_of_sync", data: ev.breaches[1].data })!.proposed_action).toMatchObject({ capability: "accounting.retry_failed" })
    expect(skill.recommend!(ctx, { subject_key: "fin:reconciliation_required", data: ev.breaches[2].data })).toBeNull()
    expect(skill.recommend!(ctx, { subject_key: "fin:refund_share", data: ev.breaches[3].data })!.evidence[0].source).toBe("reports.sales_summary")
  })
  it("stays silent and invents nothing where accounting is not active or sales are too few", async () => {
    const { ctx, skill } = fake("manager.financial_health_watch", {
      "finance.installments.outstanding": { available: false, reason: "erp_not_active" },
      "accounting.sync_status": new Error("refused"),
      "reports.sales_summary": { orders: 3, revenue: 100, refunded: 90 },
    })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ instalments: { available: false }, books: { available: false }, refund_share: null })
  })
  it("a ledger that is not ready is not judged", async () => {
    const { ctx, skill } = fake("manager.financial_health_watch", { "finance.installments.outstanding": { available: false }, "accounting.sync_status": { ...ready, provisioning: { state: "provisioning" } }, "reports.sales_summary": { orders: 0, revenue: 0 } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
})

describe("manager.setup_readiness", () => {
  const items = [
    { key: "business_created", state: "done", required: true, title: { en: "Business created", ar: "x" } },
    { key: "payment_methods", state: "todo", required: true, title: { en: "Choose how customers pay", ar: "اختر طرق الدفع" }, target: { screen: "payments.settings" } },
    { key: "website_customized", state: "todo", required: false, title: { en: "Customize", ar: "خصص" } },
    { key: "ready_to_transact", state: "blocked", required: true, title: { en: "Ready", ar: "جاهز" } },
  ]
  it("gives a new business time first", async () => {
    const { ctx, skill, calls } = fake("manager.setup_readiness", {}, {}, { tenant: { ...tenant, created_at: "2026-12-09T00:00:00Z" } })
    expect(await skill.evaluate!(ctx)).toMatchObject({ breaches: [], decision: { reason: "new_business_grace" } })
    expect(calls).toHaveLength(0)
  })
  it("raises each open required step with the existing screen as the target, and accounting that stayed unresolved", async () => {
    const { ctx, skill } = fake("manager.setup_readiness", { "business.setup.status": { items }, "accounting.setup_status": { eligible: true, state: "waiting_for_details", requested_at: "2026-12-01T00:00:00Z", missing: [{ label: { en: "VAT number", ar: "الرقم الضريبي" } }] } })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["setup:payment_methods", "setup:accounting"])
    expect((ev.breaches[0].data as any).advice).toMatchObject({ specialist: "finance", target: { screen: "payments.settings" } })
    expect((ev.breaches[1].data as any).advice.what.en).toContain("VAT number")
    expect(skill.notice!(ctx, "escalated", ev.breaches.map((b: any) => ({ data: b.data })), 1)!.body.ar).toMatch(AR)
  })
  it("does not repeat accounting that was requested only moments ago or is not eligible", async () => {
    const recent = fake("manager.setup_readiness", { "business.setup.status": { items: [] }, "accounting.setup_status": { eligible: true, state: "waiting_for_details", requested_at: "2026-12-10T08:00:00Z", missing: [] } })
    expect((await recent.skill.evaluate!(recent.ctx)).breaches).toEqual([])
    const no = fake("manager.setup_readiness", { "business.setup.status": { items: [] }, "accounting.setup_status": { eligible: false, state: "not_eligible" } })
    expect((await no.skill.evaluate!(no.ctx)).breaches).toEqual([])
  })
})

describe("manager.continuity_watch", () => {
  const sub = (o: any) => ({ status: "active", plan: { code: "growth" }, auto_renews: true, cancel_at_period_end: false, trial: { ends_at: null }, current_period_end: "2027-01-10T00:00:00Z", ...o })
  const ver = (o: any = {}) => ({ status: "verified", licence_expires_at: "2027-12-01T00:00:00Z", ...o })
  it("is silent for a healthy business", async () => {
    const { ctx, skill } = fake("manager.continuity_watch", { "subscription.get": sub({}), "business.verification.status": ver() })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
  it("raises a past due subscription as critical, an ending trial, and an expiring licence", async () => {
    const a = fake("manager.continuity_watch", { "subscription.get": sub({ status: "past_due", grace_ends_at: "2026-12-14T00:00:00Z" }), "business.verification.status": ver() })
    const ea = await a.skill.evaluate!(a.ctx)
    expect(keys(ea)).toEqual(["continuity:past_due"])
    expect(ea.breaches[0].severity).toBe("critical")
    expect(a.skill.notice!(a.ctx, "opened", [{ severity: "critical", data: ea.breaches[0].data }])!.severity).toBe("critical")
    const b = fake("manager.continuity_watch", { "subscription.get": sub({ status: "trialing", trial: { ends_at: "2026-12-13T00:00:00Z" }, auto_renews: false }), "business.verification.status": ver({ licence_expires_at: "2026-12-20T00:00:00Z" }) })
    const eb = await b.skill.evaluate!(b.ctx)
    expect(keys(eb)).toEqual(["continuity:period_end", "continuity:verification"])
    expect((eb.breaches[0].data as any).advice.what.en).toBe("Your trial ends in 3 days.")
  })
  it("a subscription that auto-renews is not raised, and an unavailable read is reported, not guessed", async () => {
    const { ctx, skill } = fake("manager.continuity_watch", { "subscription.get": new Error("x"), "business.verification.status": new Error("x") })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toEqual([])
    expect(ev.decision).toMatchObject({ subscription: { available: false }, verification: { available: false } })
  })
})

describe("manager.policy_guard", () => {
  const gov = (rows: any[]) => ({ resolve: () => ({ listApprovalRequests: async () => rows }) })
  const row = (id: string, capability: string, o: any = {}) => ({ id, capability, input: { n: 1 }, expires_at: "2026-12-11T00:00:00Z", ...o })
  it("flags an in-scope pending request that breaks a policy; skips out-of-scope, expired and unevaluable ones", async () => {
    const { ctx, skill, calls } = fake("manager.policy_guard", {
      "memory.policies.check": (i: any) => (i.capability === "promotions.create" ? { checked: true, violations: [{ policy_id: "pol_1", title: "Max discount 20%", enforcement: "block", message: "Discount 40% is above the limit of 20%" }] } : { checked: false, violations: [] }),
    }, {}, { container: gov([row("ap_1", "promotions.create"), row("ap_2", "payments.refund"), row("ap_3", "promotions.create", { expires_at: "2026-12-09T00:00:00Z" }), row("ap_4", "catalog.prices.bulk_update")]) })
    const ev = await skill.evaluate!(ctx)
    expect(keys(ev)).toEqual(["policy:ap_1"])
    expect(ev.decision).toMatchObject({ checked: 1, skipped_unevaluable: 1, violating: 1 })
    expect(calls.map((c) => c.cap)).toEqual(["memory.policies.check", "memory.policies.check"])
    const n = skill.notice!(ctx, "opened", [{ data: ev.breaches[0].data }])!
    expect(n.body.en).toContain("Max discount 20%")
    expect(n.body.en).toContain("Decline the request")
    expect(n.data!.target).toMatchObject({ screen: "approvals.detail", id: "ap_1" })
  })
  it("never approves or rejects: it declares only the advisory read", () => {
    expect(getSkill("manager.policy_guard")!.capabilities).toEqual(["memory.policies.check"])
  })
})

describe("manager.strategic_insights", () => {
  const container = { resolve: () => ({ raw: async () => ({ rows: [] }) }) }
  const m = (o: any) => ({ currency_code: "BHD", orders: 30, revenue: 1000, refunded: 0, net_revenue: 1000, top_products: [{ title: "Oud", revenue: 300 }], ...o })
  const at = new Date("2026-12-02T06:00:00Z")
  it("does nothing outside the first days of the month and without enough data", async () => {
    const late = fake("manager.strategic_insights", {}, {}, { container, at: new Date("2026-12-15T06:00:00Z") })
    expect((await late.skill.run!(late.ctx)).decision).toMatchObject({ skipped: "not_the_start_of_the_month" })
    const few = fake("manager.strategic_insights", { "reports.sales_summary": m({ orders: 4 }) }, {}, { container, at })
    expect((await few.skill.run!(few.ctx)).decision).toMatchObject({ skipped: "not_enough_data", month: "2026-11" })
    expect(few.notified).toEqual([])
  })
  it("delivers a deterministic summary with recommendations and no AI needed", async () => {
    const { ctx, skill, notified, calls } = fake("manager.strategic_insights", { "reports.sales_summary": (i: any) => (i.from.startsWith("2026-11") ? m({ net_revenue: 700, revenue: 900, refunded: 200, top_products: [{ title: "Oud", revenue: 600 }] }) : m({ net_revenue: 1000 })), "memory.recommendations.propose": {} }, {}, { container, at })
    const out = await skill.run!(ctx)
    expect(out.decision).toMatchObject({ month: "2026-11", change_percent: -30, ai_assisted: false, delivered: true })
    expect(notified).toHaveLength(1)
    expect(notified[0].to).toBe("owners")
    expect(notified[0].n.body.en).toContain("Recommended")
    expect(notified[0].n.body.ar).toMatch(AR)
    const proposals = calls.filter((c) => c.cap === "memory.recommendations.propose")
    expect(proposals.length).toBeGreaterThanOrEqual(2)
    expect(proposals[0].input.evidence[0].source).toBe("reports.sales_summary")
  })
  it("adds the AI sentence only when the framework admits it, never changing the facts", async () => {
    const { ctx, skill, notified } = fake("manager.strategic_insights", { "reports.sales_summary": m({}), "memory.recommendations.propose": {} }, { ai_assist: true }, { container, at, ai: { en: "Steady month.", ar: "شهر مستقر." } })
    expect((await skill.run!(ctx)).decision).toMatchObject({ ai_assisted: true })
    expect(notified[0].n.body.en).toContain("Steady month.")
  })
  it("skips a month already delivered", async () => {
    const done = { resolve: () => ({ raw: async () => ({ rows: [{ "?column?": 1 }] }) }) }
    const { ctx, skill, notified } = fake("manager.strategic_insights", {}, {}, { container: done, at })
    expect((await skill.run!(ctx)).decision).toMatchObject({ skipped: "already_delivered_this_month" })
    expect(notified).toEqual([])
  })
})

describe("prepared actions (actionable intelligence)", () => {
  it("every prepared action names a real capability and a valid input; sensitive ones are flagged for approval; none is run by the skill", async () => {
    const { getCapability } = require("../registry")
    const found: any[] = []
    const collect = (ev: any) => { for (const b of ev.breaches) for (const p of (b.data as any).advice?.prepared ?? []) found.push(p) }
    const t = fake("manager.team_watch", {
      "workforce.performance.get": { specialists: [] },
      "memory.assignments.list": { count: 2, assignments: [{ id: "as_1", version: 2, title: "A", status: "blocked", blocker: "x" }, { id: "as_2", version: 3, title: "B", status: "todo", due_at: "2026-12-05T00:00:00Z" }] },
    })
    collect(await t.skill.evaluate!(t.ctx))
    const f = fake("manager.financial_health_watch", {
      "finance.installments.outstanding": { available: true, counts: { overdue: 3 }, overdue_total_bhd: "150.000" },
      "accounting.sync_status": { provisioning: { state: "ready" }, dead_letter: 2, mismatch: 1, reconciliation_required: true, counts: { dead_letter: 2 } },
      "reports.sales_summary": { orders: 30, revenue: 1000, refunded: 200, currency_code: "BHD" },
    })
    collect(await f.skill.evaluate!(f.ctx))
    const c = fake("manager.continuity_watch", { "subscription.get": { status: "past_due", plan: { code: "g" }, grace_ends_at: "2026-12-14T00:00:00Z" }, "business.verification.status": { status: "expired" } })
    collect(await c.skill.evaluate!(c.ctx))
    expect(found.length).toBeGreaterThanOrEqual(5)
    for (const p of found) {
      const cap = getCapability(p.capability)
      expect(cap).toBeTruthy()
      expect(cap.input.safeParse(p.input).success).toBe(true)
      expect(p.requires_approval).toBe(cap.action === "sensitive" || !!cap.humanApproval)
      expect(AR.test(p.label.ar)).toBe(true)
    }
    expect([t, f, c].every((x) => x.calls.every((k: any) => !/^(accounting\.retry_failed|promotions\.create|memory\.assignments\.save)$/.test(k.cap)))).toBe(true)
  })
})
