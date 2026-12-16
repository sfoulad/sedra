jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: jest.fn(async (_c: any, sc: string) => (sc === "sc_a" ? "ten_a" : null)) }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { getCapability } from "../capabilities"
import { materializeDue, sweepConditions } from "../capabilities/office"
import { APP_STATES, LEASE_FACTOR, STATUS_OF, lifecycleOf, nextOccurrence, officeState, parseRrule, specialistForCapability, specialistForNotification, validCollaborators } from "../office"
import { runLivingOffice } from "../../../jobs/living-office"
import { recordCommerceEvent } from "../office-commerce"
import { FakeProvider } from "../native-ai/providers/fake"
import { startNativeRun, syncRunApprovals } from "../native-ai/run-assignment"
import { officeActivated } from "../native-ai/control"
import { setControl } from "../native-ai/admin"
import { AI_EXECUTION_MODULE } from "../../../modules/ai-execution"
import { MemoryLedgerStore } from "../native-ai/ledger"
import { assistant, ctxOf, fakeClock, fakeContainer, person, run } from "./business-memory-fakes"

/**
 * Living Office contracts on Core's existing assignment model (docs/living-office-contracts.md): one model, app-facing
 * states exactly as Sedra-Apple confirmed, events only from real records, native work gated to allow-listed internal
 * test businesses.
 */
const MIN = 60_000
// Release switches are on by default (owner directive 2026-12-05); the running build = the one whose checks passed (the kill-switch behaviour has its own describe below).
const FLAGS_ON = { FOULAD_BUILD_SHA: "abc1234" }
Object.assign(process.env, FLAGS_ON)
const ACTIVE = { deployed_sha: "abc1234", core_checks: { passed_at: "2026-11-30T08:00:00Z" }, apple_confirmed_at: "2026-11-30T08:30:00Z", apple_build: "11", owner_approved_by: "user_owner", owner_approved_at: "2026-11-30T09:00:00Z" }
const GATE = { sha: "abc1234", passed: true, checked_at: "2026-12-03T08:00:00Z" }
const OPEN = { enabled: true, allowed_tenants: ["ten_a"], office_activations: { ten_a: ACTIVE }, office_build_gate: GATE, period_credit_usd_e4: 1_000_000 }
const sedraAi = (c: any) => ({ ...ctxOf(c, { ...assistant, id: "apic_sedra", name: "Sedra assistant", memberships: { ten_a: "manager" } }), channel: "sedra_ai" })
const manager = (c: any) => ({ ...ctxOf(c, person), channel: "app" })

function setup(o: { control?: any; clients?: any[]; tenant?: any; approvals?: any[]; provider?: any; query?: any } = {}) {
  const clock = fakeClock()
  const ledger = new MemoryLedgerStore(o.control ?? OPEN)
  const f = fakeContainer({ clock, ledger, clients: o.clients, tenant: o.tenant, approvals: o.approvals, provider: o.provider, query: o.query })
  return { ...f, ledger, clock }
}
let env: string | undefined
beforeEach(() => { env = process.env.SEDRA_NATIVE_AI; process.env.SEDRA_NATIVE_AI = "enabled" })
afterEach(() => { if (env === undefined) delete process.env.SEDRA_NATIVE_AI; else process.env.SEDRA_NATIVE_AI = env })

const assign = (c: any, extra: any = {}) => run("office.assignments.create", manager(c), { specialist: "finance", instruction: "Prepare the weekly cash summary", kind: "report", ...extra }).then((r) => r.assignment)

describe("living office: one model, mapped states", () => {
  it("maps the detailed lifecycle onto the stored status and reads legacy rows compatibly", () => {
    expect(STATUS_OF).toEqual({ queued: "todo", started: "in_progress", in_progress: "in_progress", waiting_approval: "blocked", blocked: "blocked", failed: "blocked", completed: "done", cancelled: "cancelled" })
    expect(lifecycleOf({ status: "done" })).toBe("completed")
    expect(lifecycleOf({ status: "todo", lifecycle: null })).toBe("queued")
    // A legacy status change wins over a stale lifecycle.
    expect(lifecycleOf({ status: "in_progress", lifecycle: "failed" })).toBe("in_progress")
    expect(lifecycleOf({ status: "blocked", lifecycle: "failed" })).toBe("failed")
  })

  it("memory.assignments.save keeps working and exposes the lifecycle additively", async () => {
    const { c } = setup()
    const ai = ctxOf(c, assistant)
    const a = (await run("memory.assignments.save", ai, { title: "Check stock levels", executor: "assistant" })).assignment
    expect(a).toMatchObject({ lifecycle: "queued", execution_mode: "external_assistant", specialist: null })
    const b = (await run("memory.assignments.save", ai, { id: a.id, if_version: a.version, status: "blocked", blocker: "Supplier list missing" })).assignment
    expect(b).toMatchObject({ status: "blocked", lifecycle: "blocked" })
  })

  it("emits only Sedra-Apple's state strings", () => {
    const now = Date.now()
    const base = { status: "in_progress", lifecycle: "in_progress", execution_mode: "sedra_ai", last_report_at: new Date(now), started_at: new Date(now), kind: "report", expected_duration_s: 1800 }
    for (const a of [base, { ...base, last_report_at: new Date(now - 6 * MIN) }, { ...base, last_report_at: new Date(now - 16 * MIN) }, { ...base, started_at: new Date(now - 31 * MIN) }, { status: "cancelled", lifecycle: "cancelled" }]) {
      expect(APP_STATES).toContain(officeState(a, now).state)
    }
  })
})

describe("living office: native assignments are gated", () => {
  it("is unavailable unless the environment, the kill switch and the allow-list all allow it", async () => {
    delete process.env.SEDRA_NATIVE_AI
    const s1 = setup()
    await expect(assign(s1.c)).rejects.toMatchObject({ code: "forbidden", details: { reason: "native_ai_unavailable", detail: "disabled_by_environment" } })
    process.env.SEDRA_NATIVE_AI = "enabled"
    await expect(assign(setup({ control: { ...OPEN, enabled: false } }).c)).rejects.toMatchObject({ details: { detail: "disabled" } })
    await expect(assign(setup({ control: { ...OPEN, allowed_tenants: [] } }).c)).rejects.toMatchObject({ details: { detail: "not_allowed" } })
    // A real (non-test) business is served once the build gate passes, with or without a per-business record (no owner approval any more); a closed build gate or the office kill switch stops it.
    await expect(assign(setup({ tenant: { handle: "real-shop" } }).c)).resolves.toBeDefined()
    await expect(assign(setup({ tenant: { handle: "real-shop" }, control: { ...OPEN, office_activations: {} } }).c)).resolves.toBeDefined()
    await expect(assign(setup({ tenant: { handle: "real-shop" }, control: { ...OPEN, office_build_gate: { ...GATE, sha: "other" } } }).c)).rejects.toMatchObject({ details: { reason: "living_office_not_enabled" } })
    await expect(assign(setup({ control: { ...OPEN, office_build_gate: { ...GATE, passed: false } } }).c)).rejects.toMatchObject({ details: { reason: "living_office_not_enabled" } })
    process.env.SEDRA_DISABLE_LIVING_OFFICE = "1"
    try { await expect(assign(setup().c)).rejects.toMatchObject({ details: { reason: "living_office_not_enabled" } }) } finally { delete process.env.SEDRA_DISABLE_LIVING_OFFICE }
    await expect(assign(setup({ control: { ...OPEN, suspended_at: new Date() } }).c)).rejects.toMatchObject({ details: { reason: "ai_budget_suspended" } })
  })

  it("reports assign_work only to managers of allow-listed businesses", async () => {
    const on = setup()
    expect((await run("office.feed", manager(on.c), {})).capabilities.assign_work).toBe(true)
    expect((await run("office.feed", ctxOf(on.c, assistant), {})).capabilities.assign_work).toBe(false)
    const off = setup({ control: { ...OPEN, allowed_tenants: [] } })
    const feed = await run("office.feed", manager(off.c), {})
    expect(feed.capabilities.assign_work).toBe(false)
    expect(feed.ai_execution).toEqual({ available: false, reason: "not_allowed" })
  })

  it("creates a queued sedra_ai assignment with a real feed event, and enforces budget and plan limits", async () => {
    const s = setup()
    const a = await assign(s.c)
    expect(a).toMatchObject({ state: "queued", lifecycle: "queued", status: "todo", specialist: "finance", execution_mode: "sedra_ai", source: "sedra_ai", started_at: null, last_heartbeat_at: null, expected_duration_s: null })
    const feed = await run("office.feed", manager(s.c), {})
    expect(feed.events.map((e: any) => [e.type, e.source, e.specialist])).toEqual([["assignment_queued", "sedra_ai", "finance"]])
    expect(feed.specialists.find((x: any) => x.key === "finance").counts.queued).toBe(1)
    await expect(assign(setup({ control: { ...OPEN, tenant_ceiling_usd_e4: 10 } }).c)).rejects.toMatchObject({ details: { reason: "ai_budget_exhausted" } })
    const full = setup()
    for (let n = 0; n < 20; n++) await assign(full.c)
    await expect(assign(full.c)).rejects.toMatchObject({ details: { reason: "plan_limit_reached" } })
  })

  it("is people-only (assistants plan work with memory.assignments.save)", () => {
    for (const n of ["office.assignments.create", "office.assignments.cancel", "office.assignments.retry", "office.personalisation.set"]) expect(getCapability(n)!.humanOnly).toBe(true) // the last from PR #48
    expect(getCapability("office.assignments.create")!.minRole).toBe("manager")
  })
})

describe("living office: lifecycle reporting", () => {
  it("runs started -> progress -> waiting_approval -> completed with evidence, as sedra_ai events", async () => {
    const s = setup({ approvals: [{ id: "apr_1", tenant_id: "ten_a", status: "pending" }] })
    const a = await assign(s.c)
    const ai = sedraAi(s.c)
    let r = (await run("office.assignment.report", ai, { id: a.id, event: "started", expected_duration_s: 1200 })).assignment
    expect(r).toMatchObject({ state: "started", status: "in_progress", expected_duration_s: 1200 })
    expect(r.started_at).toBe(r.last_heartbeat_at)
    r = (await run("office.assignment.report", ai, { id: a.id, event: "progress", progress: 40, note: "Pulled November payments" })).assignment
    expect(r).toMatchObject({ state: "in_progress", progress: 40 })
    await expect(run("office.assignment.report", ai, { id: a.id, event: "waiting_approval" })).rejects.toMatchObject({ details: { reason: "approval_required" } })
    await expect(run("office.assignment.report", ai, { id: a.id, event: "waiting_approval", approval_id: "apr_x" })).rejects.toMatchObject({ details: { reason: "unknown_approval" } })
    r = (await run("office.assignment.report", ai, { id: a.id, event: "waiting_approval", approval_id: "apr_1" })).assignment
    expect(r).toMatchObject({ state: "waiting_approval", status: "blocked", blocker: "Waiting for your approval" })
    await expect(run("office.assignment.report", ai, { id: a.id, event: "completed" })).rejects.toMatchObject({ details: { reason: "evidence_required" } })
    r = (await run("office.assignment.report", ai, { id: a.id, event: "completed", note: "Summary saved", refs: [{ type: "memory", id: "mem_1" }] })).assignment
    expect(r).toMatchObject({ state: "completed", status: "done", progress: 100, result_note: "Summary saved" })
    const feed = await run("office.feed", manager(s.c), { cursor: "start" })
    expect(feed.events.map((e: any) => e.type)).toEqual(["assignment_queued", "assignment_started", "assignment_progress", "assignment_waiting_approval", "assignment_completed"])
    expect(new Set(feed.events.map((e: any) => e.source))).toEqual(new Set(["sedra_ai"]))
    expect(feed.events[1]).toMatchObject({ origin: "assistant", actor: { label: "Sedra assistant" } })
  })

  it("lets an external assistant report only its own work, and never Sedra AI work", async () => {
    const s = setup()
    const ai = ctxOf(s.c, assistant)
    const mine = (await run("memory.assignments.save", ai, { title: "Draft product copy", executor: "assistant", assignee: { type: "assistant", id: "apic_1" } })).assignment
    const theirs = (await run("memory.assignments.save", ai, { title: "Other", executor: "assistant", assignee: { type: "assistant", id: "apic_2" } })).assignment
    await run("office.assignment.report", ai, { id: mine.id, event: "started" })
    await expect(run("office.assignment.report", ai, { id: theirs.id, event: "started" })).rejects.toMatchObject({ details: { reason: "not_executor" } })
    const native = await assign(s.c)
    await expect(run("office.assignment.report", ai, { id: native.id, event: "started" })).rejects.toMatchObject({ details: { reason: "not_executor" } })
    const feed = await run("office.feed", manager(s.c), { cursor: "start" })
    expect(feed.events.find((e: any) => e.type === "assignment_started")).toMatchObject({ source: "assistant", origin: "assistant" })
  })

  it("failed is final for the executor: no automatic retry, a person retries with a reason", async () => {
    const s = setup()
    const a = await assign(s.c)
    const ai = sedraAi(s.c)
    await run("office.assignment.report", ai, { id: a.id, event: "started" })
    await expect(run("office.assignment.report", ai, { id: a.id, event: "failed" })).rejects.toMatchObject({ details: { reason: "note_required" } })
    await run("office.assignment.report", ai, { id: a.id, event: "failed", note: "The sales report timed out" })
    await expect(run("office.assignment.report", ai, { id: a.id, event: "started" })).rejects.toMatchObject({ code: "conflict", details: { reason: "retry_requires_person" } })
    expect(() => run("office.assignments.retry", manager(s.c), { id: a.id })).toThrow(/reason/) // reason is required
    const r = (await run("office.assignments.retry", manager(s.c), { id: a.id, reason: "Report service is back" })).assignment
    expect(r).toMatchObject({ state: "queued", retry_count: 1, blocker: null })
    await expect(run("office.assignments.retry", manager(s.c), { id: a.id, reason: "again" })).rejects.toMatchObject({ code: "conflict", details: { reason: "retry_not_allowed", state: "queued" } })
  })

  it("cancel closes it and stops a recurring schedule", async () => {
    const s = setup()
    const t = await assign(s.c, { schedule: { rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0", timezone: "Asia/Bahrain" } })
    expect(t).toMatchObject({ recurring: true, state: "queued" })
    expect(t.next_run_at).toBeTruthy()
    const r = (await run("office.assignments.cancel", manager(s.c), { id: t.id, reason: "No longer needed" })).assignment
    expect(r).toMatchObject({ state: "cancelled", next_run_at: null })
    await expect(run("office.assignments.cancel", manager(s.c), { id: t.id })).rejects.toMatchObject({ code: "conflict" })
  })
})

describe("living office: heartbeat and execution conditions", () => {
  it("heartbeats renew liveness without feed events or version bumps (duplicates are harmless)", async () => {
    const s = setup()
    const a = await assign(s.c)
    const ai = sedraAi(s.c)
    const started = (await run("office.assignment.report", ai, { id: a.id, event: "started" })).assignment
    for (let n = 0; n < 3; n++) {
      const h = (await run("office.assignment.report", ai, { id: a.id, event: "heartbeat" })).assignment
      expect(h).toMatchObject({ version: started.version, state: "started" })
    }
    const feed = await run("office.feed", manager(s.c), { cursor: "start" })
    expect(feed.events.map((e: any) => e.type)).toEqual(["assignment_queued", "assignment_started"])
  })

  it("duplicate completion is refused and recorded once", async () => {
    const s = setup()
    const a = await assign(s.c)
    const ai = sedraAi(s.c)
    await run("office.assignment.report", ai, { id: a.id, event: "started" })
    await run("office.assignment.report", ai, { id: a.id, event: "completed", note: "Done" })
    await expect(run("office.assignment.report", ai, { id: a.id, event: "completed", note: "Done" })).rejects.toMatchObject({ code: "conflict", details: { reason: "invalid_transition" } })
    const feed = await run("office.feed", manager(s.c), { cursor: "start" })
    expect(feed.events.filter((e: any) => e.type === "assignment_completed")).toHaveLength(1)
  })

  it("derives stalled, disconnected and long_running by the documented rules", () => {
    const t0 = Date.UTC(2026, 10, 30, 9)
    const native = { status: "in_progress", lifecycle: "in_progress", execution_mode: "sedra_ai", kind: "report", expected_duration_s: 1800, started_at: new Date(t0), last_report_at: new Date(t0), lease_expires_at: new Date(t0 + LEASE_FACTOR * 5 * MIN) }
    expect(officeState(native, t0 + 4 * MIN).state).toBe("in_progress")
    expect(officeState(native, t0 + 6 * MIN)).toMatchObject({ state: "stalled", state_since: new Date(t0 + 5 * MIN).toISOString() })
    expect(officeState(native, t0 + 16 * MIN).state).toBe("disconnected") // lease lost
    expect(officeState({ ...native, lease_expires_at: new Date(t0 + MIN) }, t0 + 2 * MIN).state).toBe("disconnected") // released on shutdown
    const beating = { ...native, last_report_at: new Date(t0 + 30 * MIN), lease_expires_at: new Date(t0 + 45 * MIN) }
    expect(officeState(beating, t0 + 31 * MIN)).toMatchObject({ state: "long_running", state_since: new Date(t0 + 30 * MIN).toISOString() })
    expect(officeState({ ...beating, expected_duration_s: null }, t0 + 31 * MIN).state).toBe("in_progress") // no expected duration: no long_running
    const external = { ...native, execution_mode: "external_assistant", lease_expires_at: null }
    expect(officeState(external, t0 + 16 * MIN).state).toBe("stalled") // silence without evidence of loss
    expect(officeState(external, t0 + MIN, { connectionLost: true }).state).toBe("disconnected")
    expect(officeState({ ...native, execution_mode: "person" }, t0 + 999 * MIN).state).toBe("in_progress")
    expect(officeState({ ...native, lifecycle: "waiting_approval", status: "blocked" }, t0 + 999 * MIN).state).toBe("waiting_approval")
    expect(officeState(native, t0 + 6 * MIN, { timeoutMs: 10 * MIN }).state).toBe("in_progress") // configurable
  })

  it("interrupted run: lease lost -> stalled then disconnected, recorded once each, never retried automatically", async () => {
    const s = setup()
    const a = await assign(s.c)
    await run("office.assignment.report", sedraAi(s.c), { id: a.id, event: "started" })
    const startedAt = s.clock.now()
    // The worker process stops: no more heartbeats.
    expect(await sweepConditions(s.c, { now: new Date(startedAt + 6 * MIN) })).toEqual({ stalled: 1, disconnected: 0, long_running: 0 })
    expect(await sweepConditions(s.c, { now: new Date(startedAt + 7 * MIN) })).toEqual({ stalled: 0, disconnected: 0, long_running: 0 })
    expect(await sweepConditions(s.c, { now: new Date(startedAt + 16 * MIN) })).toEqual({ stalled: 0, disconnected: 1, long_running: 0 })
    const row = s.db.foulad_business_assignment.find((x) => x.id === a.id)!
    expect(row).toMatchObject({ lifecycle: "started", condition: "disconnected" })
    expect(row.retry_count ?? 0).toBe(0)
    expect(s.db.foulad_business_assignment).toHaveLength(1) // no automatic re-run
    expect(s.ledger.runs).toHaveLength(0)
    const events = (await run("office.feed", manager(s.c), { cursor: "start" })).events
    expect(events.filter((e: any) => ["assignment_stalled", "assignment_disconnected"].includes(e.type)).map((e: any) => [e.type, e.source, e.origin])).toEqual([["assignment_stalled", "sedra_ai", "system"], ["assignment_disconnected", "sedra_ai", "system"]])
    // A person decides to retry.
    s.clock.freeze(startedAt + 17 * MIN)
    expect((await run("office.assignments.retry", manager(s.c), { id: a.id, reason: "Worker restarted" })).assignment).toMatchObject({ state: "queued", retry_count: 1 })
  })

  it("external assistant: revoked connection -> disconnected; the next report resumes", async () => {
    const s = setup({ clients: [{ id: "apic_1", kind: "ai_assistant", status: "revoked" }, { id: "apic_2", kind: "ai_assistant" }] })
    const ai = ctxOf(s.c, assistant)
    const t = (await run("memory.assignments.save", ai, { title: "Tag products", executor: "assistant", assignee: { type: "assistant", id: "apic_1" } })).assignment
    await run("office.assignment.report", ai, { id: t.id, event: "started" })
    expect(await sweepConditions(s.c)).toMatchObject({ disconnected: 1 })
    expect((await run("office.feed", manager(s.c), {})).specialists[0].assistant).toEqual({ connected: true, sedra_ai: true, external: true })
  })
})

describe("living office: feed contract", () => {
  it("pages events with the stable cursor and only includes Living Office streams", async () => {
    const s = setup()
    await run("memory.entries.write", ctxOf(s.c, person), { title: "Opening hours", body: "9-21" }) // a person's memory edit: not an office event
    for (let n = 0; n < 5; n++) await assign(s.c)
    const seen: string[] = []
    let cursor = "start"
    for (;;) {
      const f = await run("office.feed", manager(s.c), { cursor, limit: 2 })
      seen.push(...f.events.map((e: any) => e.id))
      cursor = f.next_cursor
      if (!f.has_more) break
    }
    expect(seen).toHaveLength(5)
    expect(new Set(seen).size).toBe(5)
    expect((await run("office.feed", manager(s.c), { cursor })).events).toEqual([])
  })

  it("carries the assignment fields Sedra-Apple needs", async () => {
    const s = setup()
    const a = await assign(s.c)
    await run("office.assignment.report", sedraAi(s.c), { id: a.id, event: "started" })
    const f = await run("office.feed", manager(s.c), {})
    const v = f.specialists.find((x: any) => x.key === "finance").assignments[0]
    for (const k of ["id", "state", "lifecycle", "specialist", "started_at", "last_heartbeat_at", "expected_duration_s", "updated_at", "source", "retry_count"]) expect(v).toHaveProperty(k)
    expect(f.capabilities.living_office).toBe(true)
    expect(v.expected_duration_s).toBeNull() // only from the executor at start
    expect(f.heartbeat).toEqual({ interval_seconds: 60, timeout_minutes: 5, lease_minutes: 15 })
    expect(f.business_time).toMatchObject({ timezone: "Asia/Bahrain" })
  })

  it("shows the names and looks stored by office.personalisation (PR #48), which is not gated by the Living Office", async () => {
    const s = setup({ control: { ...OPEN, office_build_gate: { ...GATE, passed: false } } })
    // Personalisation is released standalone (not AI, no activation gate): readable even when the office is off (build gate failed).
    expect((await run("office.personalisation.get", manager(s.c), {})).identities).toHaveLength(6)
    const on = setup()
    await on.c.resolve("foulad_business_memory").createWorkspaceSettings({ tenant_id: "ten_a", office: { specialists: { finance: { display_name: "Omar", palette: { shirt: 3 } } }, seasonal_decorations: true, revision: 1 } })
    const f = await run("office.feed", manager(on.c), {})
    expect(f.specialists.find((x: any) => x.key === "finance")).toMatchObject({ name: "Omar", palette: { shirt: 3 }, default_name: { en: "Zain", ar: "زين" }, role: { en: "Finance", ar: "المالية" } })
    expect(f.seasonal_decorations).toBe(true)
  })

  it("ai-usage keeps { period, used, cap, unit, state } with decimal strings and an additive breakdown", async () => {
    const s = setup({ control: { ...OPEN, tenant_ceiling_usd_e4: 100_000 } })
    let u = await run("office.ai_usage", manager(s.c), {})
    expect(u).toMatchObject({ used: "0.00", cap: "10.00", unit: "usd", state: "active" })
    expect(u.period).toMatch(/^\d{4}-\d{2}$/)
    const row = (o: any) => ({ id: `r${s.ledger.runs.length}`, tenant_id: "ten_a", period: u.period, purpose: "office_assignment", assignment_id: null, specialist: "finance", trigger_type: "person", trigger_id: null, provider: "claude", model: "claude-opus-5-5", effort: null, request_id: null, ...o })
    s.ledger.runs.push(row({ status: "succeeded", reserved_usd_e4: 90_000, actual_usd_e4: 84_000 }))
    s.ledger.runs.push(row({ status: "running", reserved_usd_e4: 1_000, actual_usd_e4: null }))
    s.ledger.runs.push(row({ status: "succeeded", provider: "fake", simulated: true, reserved_usd_e4: 50_000, actual_usd_e4: 50_000 }))
    u = await run("office.ai_usage", manager(s.c), {})
    // used = settled actual + open reservations; fake activity is never part of it.
    expect(u).toMatchObject({ used: "8.50", cap: "10.00", state: "warning", breakdown: { actual: "8.40", reserved: "0.10", remaining: "1.50", simulated: { amount: "5.00", runs: 1, fake: true } }, credit_pool: { ceiling_share: 0.8, reserve_share: 0.2, suspended: false }, approval_threshold: "0.25" })
    s.ledger.ctl.suspended_at = new Date()
    expect(await run("office.ai_usage", manager(s.c), {})).toMatchObject({ state: "suspended", reason: "ai_budget_suspended" })
  })
})

describe("living office: schedules", () => {
  it("parses the supported RRULE subset and rejects the rest", () => {
    expect(parseRrule("FREQ=DAILY;BYHOUR=7;BYMINUTE=0")).toMatchObject({ freq: "DAILY", hour: 7, minute: 0, interval: 1 })
    expect(() => parseRrule("FREQ=HOURLY")).toThrow()
    expect(() => parseRrule("FREQ=DAILY;COUNT=3")).toThrow()
    expect(() => parseRrule("FREQ=DAILY;BYDAY=MO")).toThrow()
  })

  it("computes the next 7:00 business-time occurrence (daily, weekly, monthly)", () => {
    const after = new Date("2026-11-30T05:00:00Z") // 08:00 in Bahrain (UTC+3)
    expect(nextOccurrence({ rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0", timezone: "Asia/Bahrain" }, after)!.toISOString()).toBe("2026-12-01T04:00:00.000Z")
    expect(nextOccurrence({ rrule: "FREQ=WEEKLY;BYDAY=TH;BYHOUR=7", timezone: "Asia/Bahrain" }, after)!.toISOString()).toBe("2026-12-03T04:00:00.000Z")
    expect(nextOccurrence({ rrule: "FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=7", timezone: "Asia/Bahrain" }, after)!.toISOString()).toBe("2026-12-01T04:00:00.000Z")
    expect(nextOccurrence({ at: "2026-11-29T00:00:00Z", timezone: "Asia/Bahrain" }, after)).toBeNull()
  })

  it("creates due occurrences once, and skips them with an alert when native AI is unavailable", async () => {
    const s = setup()
    const t = await assign(s.c, { schedule: { rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0", timezone: "Asia/Bahrain" } })
    const due = new Date(new Date(t.next_run_at).getTime() + MIN)
    expect(await materializeDue(s.c, { now: due, available: async () => ({ available: true, reason: null }) })).toEqual({ created: 1, skipped: 0 })
    expect(await materializeDue(s.c, { now: due, available: async () => ({ available: true, reason: null }) })).toEqual({ created: 0, skipped: 0 })
    const occ = s.db.foulad_business_assignment.find((x) => x.recurrence_of === t.id)!
    expect(occ).toMatchObject({ lifecycle: "queued", execution_mode: "sedra_ai", specialist: "finance" })
    const later = new Date(+due + 864e5)
    expect(await materializeDue(s.c, { now: later, available: async () => ({ available: false, reason: "suspended" }) })).toEqual({ created: 0, skipped: 1 })
    const events = (await run("office.feed", manager(s.c), { cursor: "start" })).events
    expect(events.map((e: any) => e.type)).toEqual(["assignment_scheduled", "assignment_queued", "alert_occurrence_skipped"])
    expect(events[2]).toMatchObject({ source: "scheduled_workflow", origin: "system", severity: "warning" })
  })
})

describe("living office: the AI budget only gates sedra_ai work", () => {
  const blocked = [["suspended", { ...OPEN, suspended_at: new Date(), suspended_reason: "credit_ceiling_reached" }], ["exhausted", { ...OPEN, tenant_ceiling_usd_e4: 0 }]] as const

  it.each(blocked)("budget %s: sedra_ai creation and retry are refused with the budget reason", async (_l, control) => {
    const s = setup({ control })
    const reason = _l === "suspended" ? "ai_budget_suspended" : "ai_budget_exhausted"
    await expect(assign(s.c)).rejects.toMatchObject({ details: { reason } })
    expect((await run("office.ai_usage", manager(s.c), {})).state).toBe("suspended")
  })

  it.each(blocked)("budget %s: external assistants keep creating, reporting and completing work normally", async (_l, control) => {
    const s = setup({ control })
    const ai = ctxOf(s.c, assistant)
    const t = (await run("memory.assignments.save", ai, { title: "Update descriptions", executor: "assistant", assignee: { type: "assistant", id: "apic_1" } })).assignment
    await run("office.assignment.report", ai, { id: t.id, event: "started" })
    await run("office.assignment.report", ai, { id: t.id, event: "progress", progress: 50, note: "Half done" })
    const done = (await run("office.assignment.report", ai, { id: t.id, event: "completed", note: "12 descriptions updated" })).assignment
    expect(done).toMatchObject({ state: "completed", source: "assistant" })
    const f = await run("office.feed", manager(s.c), { cursor: "start" })
    expect(f.events.map((e: any) => [e.type, e.source])).toEqual([["assignment_queued", "assistant"], ["assignment_started", "assistant"], ["assignment_progress", "assistant"], ["assignment_completed", "assistant"]])
    expect(f.specialists[0].assistant.external).toBe(true)
  })

  it.each(blocked)("budget %s: deterministic workflow schedules keep running; only sedra_ai occurrences are skipped", async (_l, control) => {
    const s = setup({ control })
    const t0 = new Date("2026-11-30T03:00:00Z")
    const wf = await s.c.resolve("foulad_business_memory").createBusinessAssignments({ tenant_id: "ten_a", title: "Daily briefing pack", executor: "scheduled", execution_mode: null, specialist: "manager", kind: "briefing", status: "todo", lifecycle: "queued", assignee_type: "unassigned", priority: "normal", schedule: { rrule: "FREQ=DAILY;BYHOUR=7", timezone: "Asia/Bahrain" }, next_run_at: t0, source_type: "system", source_actor_id: "sedra", source_label: "Sedra", source_channel: "job" })
    const native = await s.c.resolve("foulad_business_memory").createBusinessAssignments({ tenant_id: "ten_a", title: "AI cash summary", executor: "scheduled", execution_mode: "sedra_ai", specialist: "finance", kind: "report", status: "todo", lifecycle: "queued", assignee_type: "assistant", priority: "normal", schedule: { rrule: "FREQ=DAILY;BYHOUR=7", timezone: "Asia/Bahrain" }, next_run_at: t0, source_type: "person", source_actor_id: "user_1", source_label: null, source_channel: "app" })
    const r = await materializeDue(s.c, { now: new Date(+t0 + MIN) })
    expect(r).toEqual({ created: 1, skipped: 1 })
    const occ = s.db.foulad_business_assignment.filter((x) => x.recurrence_of)
    expect(occ.map((x) => [x.recurrence_of, x.execution_mode])).toEqual([[wf.id, "workflow"]])
    const f = await run("office.feed", manager(s.c), { cursor: "start" })
    expect(f.events.map((e: any) => [e.type, e.source])).toEqual(expect.arrayContaining([["assignment_queued", "scheduled_workflow"], ["alert_occurrence_skipped", "scheduled_workflow"]]))
    expect(native.id).toBeTruthy()
    // The workflow occurrence's lifecycle reports are unaffected by the AI budget.
    expect((await run("office.assignment.report", manager(s.c), { id: occ[0].id, event: "started" })).assignment).toMatchObject({ state: "started", source: "scheduled_workflow" })
  })
})

describe("living office: heartbeat is deterministic and lightweight", () => {
  it("a heartbeat updates liveness only: no event, no version bump, no AI call, no ledger entry", async () => {
    const provider = new FakeProvider([], { simulated: false })
    const s = setup({ provider })
    const a = await assign(s.c)
    const ai = sedraAi(s.c)
    const started = (await run("office.assignment.report", ai, { id: a.id, event: "started" })).assignment
    const eventsBefore = s.db.foulad_business_activity.length
    s.clock.freeze(s.clock.now() + 60_000)
    const h = (await run("office.assignment.report", ai, { id: a.id, event: "heartbeat" })).assignment
    expect(h.version).toBe(started.version)
    expect(new Date(h.last_heartbeat_at).getTime()).toBe(s.clock.now())
    expect(s.db.foulad_business_activity.length).toBe(eventsBefore)
    expect(provider.calls).toHaveLength(0)
    expect(s.ledger.runs).toHaveLength(0)
  })

  it("a scheduled tick with nothing due does no work: bounded reads of running and due rows only, no writes", async () => {
    const s = setup()
    // Idle and finished work only.
    const done = await assign(s.c)
    await run("office.assignment.report", sedraAi(s.c), { id: done.id, event: "started" })
    await run("office.assignment.report", sedraAi(s.c), { id: done.id, event: "completed", note: "ok" })
    await assign(s.c) // queued, not running
    const svc = s.service
    const spies = ["createBusinessAssignments", "updateBusinessAssignments", "createBusinessActivities"].map((m) => jest.spyOn(svc, m))
    const reads = jest.spyOn(svc, "listBusinessAssignments")
    const r1 = await runLivingOffice(s.c)
    const r2 = await runLivingOffice(s.c)
    expect(r1).toEqual({ gate: { passed: true }, businesses: 1, created: 0, skipped: 0, stalled: 0, disconnected: 0, long_running: 0, approvals_cancelled: 0, runs_abandoned: 0 })
    expect(r2).toEqual(r1)
    for (const sp of spies) expect(sp).not.toHaveBeenCalled()
    // Every read is filtered to due, running or waiting rows (indexed columns), never the whole table.
    for (const [filter, opts] of reads.mock.calls as any[]) {
      expect(Object.keys(filter).some((k) => ["next_run_at", "lifecycle"].includes(k))).toBe(true)
      expect(opts.take).toBeLessThanOrEqual(2000)
    }
  })

  it("each state transition emits exactly one event; repeated sweeps emit nothing more", async () => {
    const s = setup()
    const a = await assign(s.c)
    const ai = sedraAi(s.c)
    await run("office.assignment.report", ai, { id: a.id, event: "started", expected_duration_s: 120 })
    const t = s.clock.now()
    for (let n = 0; n < 3; n++) await sweepConditions(s.c, { now: new Date(t + 6 * MIN) }) // stalled, once
    await run("office.assignment.report", ai, { id: a.id, event: "heartbeat" }) // resumes silently
    await run("office.assignment.report", ai, { id: a.id, event: "completed", note: "Done" })
    for (let n = 0; n < 3; n++) await sweepConditions(s.c, { now: new Date(t + 60 * MIN) }) // finished: nothing
    const types = (await run("office.feed", manager(s.c), { cursor: "start" })).events.map((e: any) => e.type)
    expect(types).toEqual(["assignment_queued", "assignment_started", "assignment_stalled", "assignment_completed"])
  })
})

describe("living office: Sedra-Apple's answers (specialists, feed, commerce)", () => {
  it("routes attention, approvals and notifications to the confirmed specialist keys", () => {
    expect(SPECIALIST_KEYS_OF()).toEqual(["manager", "sales", "finance", "inventory", "marketing", "support"]) // from specialist-identity.ts
    const cases: Array<[string, string]> = [["orders.refund", "finance"], ["payments.record", "finance"], ["catalog.products.update", "inventory"], ["inventory.levels.set", "inventory"], ["promotions.create", "marketing"], ["website.publish", "marketing"], ["orders.cancel", "sales"], ["bookings.cancel_request", "sales"], ["customers.update", "support"], ["memory.decisions.decide", "manager"], ["office.ai_run.start", "finance"]]
    for (const [cap, sp] of cases) expect([cap, specialistForCapability(cap)]).toEqual([cap, sp])
    expect(specialistForNotification({ type: "order" })).toBe("sales")
    expect(specialistForNotification({ type: "booking" })).toBe("sales")
    expect(specialistForNotification({ type: "approval", capability: "orders.refund" })).toBe("finance")
    expect(specialistForNotification({ type: "business_review" })).toBe("manager")
    expect(specialistForNotification({ type: "unknown" })).toBeNull()
  })

  it("collaborators: unknown keys are dropped, valid ones kept", async () => {
    expect(validCollaborators(["sales", "ghost", "finance", "sales", 3])).toEqual(["sales", "finance"])
    const s = setup()
    const a = await assign(s.c)
    const r = (await run("office.assignment.report", sedraAi(s.c), { id: a.id, event: "started", collaborators: ["marketing", "orders", "nobody"] })).assignment
    expect(r.collaborators).toEqual(["marketing"])
  })

  it("first load without a cursor: last 24 hours, at most 50, newest first; assignments open plus completed in 24 hours", async () => {
    const s = setup()
    const t0 = s.clock.now()
    s.clock.freeze(t0 - 30 * 3600_000)
    const old = await assign(s.c)
    await run("office.assignment.report", sedraAi(s.c), { id: old.id, event: "started" })
    await run("office.assignment.report", sedraAi(s.c), { id: old.id, event: "completed", note: "Old work" })
    s.clock.freeze(t0)
    const recent = await assign(s.c)
    await run("office.assignment.report", sedraAi(s.c), { id: recent.id, event: "started" })
    await run("office.assignment.report", sedraAi(s.c), { id: recent.id, event: "completed", note: "New work" })
    const open = await assign(s.c)
    for (let n = 0; n < 60; n++) await run("memory.entries.write", ctxOf(s.c, person), { title: `Note ${n}`, body: "x" }) // a person's memory edits: not office events
    const f = await run("office.feed", manager(s.c), {})
    const ats = f.events.map((e: any) => +new Date(e.at))
    expect(ats.every((x: number) => x >= t0 - 24 * 3600_000)).toBe(true)
    expect([...ats].sort((a, b) => b - a)).toEqual(ats) // newest first
    expect(f.events.length).toBeLessThanOrEqual(50)
    const fin = f.specialists.find((x: any) => x.key === "finance").assignments.map((x: any) => x.id)
    expect(fin).toEqual(expect.arrayContaining([recent.id, open.id]))
    expect(fin).not.toContain(old.id)
  })

  it("commerce events: tenant-scoped, from Core's own events only, idempotent, source commerce_event, origin system", async () => {
    const query = { graph: jest.fn(async ({ entity }: any) => ({ data: entity === "order" ? [{ id: "order_1", display_id: 1042, total: 12.5, currency_code: "bhd", sales_channel_id: "sc_a" }] : [{ id: "pay_1", amount: 12.5, currency_code: "bhd", payment_collection: { order: { id: "order_1", display_id: 1042, sales_channel_id: "sc_a" } } }] })) }
    const s = setup({ query })
    expect(await recordCommerceEvent(s.c, "order.placed", { id: "order_1" })).toBe(true)
    expect(await recordCommerceEvent(s.c, "order.placed", { id: "order_1" })).toBe(false) // redelivery
    expect(await recordCommerceEvent(s.c, "order.fulfillment_created", { order_id: "order_1", fulfillment_id: "ful_1" })).toBe(true)
    expect(await recordCommerceEvent(s.c, "payment.captured", { id: "pay_1" })).toBe(true)
    expect(await recordCommerceEvent(s.c, "inventory.low", { id: "x" })).toBe(false) // Core emits no such event
    const events = (await run("office.feed", manager(s.c), { cursor: "start" })).events
    expect(events.map((e: any) => [e.type, e.source, e.origin, e.specialist])).toEqual([
      ["order_placed", "commerce_event", "system", "sales"], ["order_fulfilled", "commerce_event", "system", "sales"], ["payment_received", "commerce_event", "system", "finance"],
    ])
    expect(events[0].data).toEqual({ order_id: "order_1", display_id: 1042, total: "12.5", currency_code: "bhd" })
    // Another business never sees them.
    const other = setup({ query: { graph: async () => ({ data: [{ id: "order_9", display_id: 1, total: 1, currency_code: "bhd", sales_channel_id: "sc_other" }] }) } })
    expect(await recordCommerceEvent(other.c, "order.placed", { id: "order_9" })).toBe(false)
    // They stay out of the Business Partner brief's change log.
    const brief = await run("memory.context", ctxOf(s.c, assistant), { sections: ["changes"] })
    expect(brief.changes.items.every((c: any) => c.entity_type !== "commerce")).toBe(true)
  })
})

describe("living office: activation gate", () => {
  it("the office is available when the release switch is on and the platform gate passes, whatever the business record holds (no per-business approval)", async () => {
    expect(officeActivated({ office_activations: { ten_a: ACTIVE }, office_build_gate: GATE }, "ten_a")).toBe(true)
    expect(officeActivated({ office_activations: {}, office_build_gate: GATE }, "ten_a")).toBe(true)
    for (const k of ["apple_confirmed_at", "owner_approved_at"]) expect(officeActivated({ office_activations: { ten_a: { ...ACTIVE, [k]: null } }, office_build_gate: GATE }, "ten_a")).toBe(true)
    expect(officeActivated({ office_activations: { ten_a: ACTIVE } }, "ten_a")).toBe(false) // no gate: fails closed
    expect(officeActivated({ office_activations: { ten_a: ACTIVE }, office_build_gate: { ...GATE, passed: false } }, "ten_a")).toBe(false)
    expect(officeActivated({ office_activations: { ten_a: ACTIVE }, office_build_gate: GATE }, "ten_a", { FOULAD_BUILD_SHA: "other" })).toBe(false) // gate belongs to another build
    expect(officeActivated({ office_activations: { ten_a: ACTIVE }, office_build_gate: GATE }, "ten_a", { SEDRA_DISABLE_LIVING_OFFICE: "1" })).toBe(false) // kill switch
    const ctl: any[] = []
    const mod = { listAiExecutionControls: async (f: any) => ctl.filter((r: any) => !f?.key || r.key === f.key), createAiExecutionControls: async (d: any) => { const r = { id: "c1", ...d }; ctl.push(r); return r }, updateAiExecutionControls: async (d: any) => Object.assign(ctl[0], d) }
    const tenants = { listTenants: async (f: any) => [{ id: "ten_a", handle: "qa-shop", status: "active" }, { id: "ten_r", handle: "real-shop", status: "active" }, { id: "ten_s", handle: "paused-shop", status: "suspended" }].filter((t) => !f.handle || t.handle === f.handle) }
    const c = { resolve: (k: string) => (k === AI_EXECUTION_MODULE ? mod : k === "foulad_tenant" ? tenants : undefined) }
    process.env.SEDRA_OWNER_ACTOR_IDS = "user_owner"
    await expect(setControl(c, "user_owner", { if_version: 0, activation: { tenant_id: "ten_a", apple_confirmed_build: "11" } })).rejects.toMatchObject({ details: { reason: "core_checks_missing" } })
    ctl.push({ id: "c1", key: "global", version: 1, office_activations: { ten_a: { deployed_sha: "abc1234", core_checks: { passed_at: "2026-11-30T08:00:00Z" } } } })
    ctl.push({ id: "g1", key: "office_build_gate", office_activations: { gate: GATE } })
    await expect(setControl(c, "user_owner", { if_version: 1, activation: { tenant_id: "ten_a", owner_approve: true } })).rejects.toMatchObject({ details: { reason: "apple_confirmation_missing" } })
    await setControl(c, "user_owner", { if_version: 1, activation: { tenant_id: "ten_a", apple_confirmed_build: "11" } })
    const v = await setControl(c, "user_owner", { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })
    expect(v.office_activations.ten_a).toMatchObject({ active: true, apple_build: "11", owner_approved_by: "user_owner" })
    // 2026-12-03: an allow-list of active businesses, by handle (test or real); unknown and suspended ones are refused.
    await expect(setControl(c, "user_owner", { if_version: 3, allowed_tenant_handle: "paused-shop" })).rejects.toMatchObject({ details: { reason: "tenant_not_active" } })
    expect((await setControl(c, "user_owner", { if_version: 3, allowed_tenant_handle: "real-shop" })).allowed_tenants).toEqual(["ten_r"])
    expect((await setControl(c, "user_owner", { if_version: 4, allowed_tenant_handle: "qa-shop" })).allowed_tenants).toEqual(["ten_a"])
    expect((await setControl(c, "user_owner", { if_version: 5, allowed_tenant_handle: null })).allowed_tenants).toEqual([])
  })

  it("serves nothing while the build gate is closed, while assistants' reports keep working; with the gate passing a business with no record is served", async () => {
    expect((await run("office.feed", manager(setup({ control: { ...OPEN, office_activations: {} } }).c), {})).capabilities.living_office).toBe(true)
    const s = setup({ control: { ...OPEN, office_build_gate: { ...GATE, passed: false } } })
    for (const n of ["office.feed", "office.ai_usage"]) await expect(run(n, manager(s.c), {})).rejects.toMatchObject({ details: { reason: "living_office_not_enabled" } })
    const ai = ctxOf(s.c, assistant)
    const t = (await run("memory.assignments.save", ai, { title: "Tag products", executor: "assistant", assignee: { type: "assistant", id: "apic_1" } })).assignment
    expect((await run("office.assignment.report", ai, { id: t.id, event: "started" })).assignment.state).toBe("started")
  })
})

describe("living office: human-approval threshold for Sedra AI runs (owner NA5)", () => {
  const real = (n = 1) => new FakeProvider(Array.from({ length: n }, () => ({ usage: { input_tokens: 100, output_tokens: 200 }, text: "Weekly cash summary saved" })), { simulated: false })
  const approve = (s: any, id: string) => { const a: any = s.approvals.find((x: any) => x.id === id); a.status = "approved"; return a }

  it("under the threshold the run starts at once and is recorded in the ledger", async () => {
    const provider = real()
    const s = setup({ provider })
    const a = await assign(s.c)
    const r = await startNativeRun(s.c, "ten_a", a.id)
    expect(r).toMatchObject({ status: "completed" })
    expect(r.estimate_usd_e4).toBeLessThanOrEqual(2500)
    expect(provider.calls).toHaveLength(1)
    expect(s.ledger.runs).toHaveLength(1)
  })

  it("over the threshold it waits for approval (finance), then starts exactly once after a person approves", async () => {
    const provider = real(2)
    const s = setup({ provider, control: { ...OPEN, approval_threshold_usd_e4: 10 } }) // $0.001
    const a = await assign(s.c)
    const w = await startNativeRun(s.c, "ten_a", a.id)
    expect(w).toMatchObject({ status: "waiting_approval", threshold_usd_e4: 10 })
    if (w.status !== "waiting_approval") throw new Error("expected waiting_approval")
    expect(provider.calls).toHaveLength(0)
    expect(s.ledger.runs).toHaveLength(0)
    const apr: any = s.approvals.find((x: any) => x.id === w.approval_id)
    expect(apr).toMatchObject({ capability: "office.ai_run.start", status: "pending", preview: { specialist: "finance" } })
    expect(specialistForCapability(apr.capability)).toBe("finance")
    const feed = await run("office.feed", manager(s.c), {})
    expect(feed.specialists.find((x: any) => x.key === "finance").assignments[0]).toMatchObject({ state: "waiting_approval" })
    expect(feed.specialists.find((x: any) => x.key === "finance").counts.approvals_pending).toBe(1)
    // Approval executes the capability as the approving person (the pipeline sets ctx.approvedExecution).
    approve(s, w.approval_id)
    expect(apr.input).toEqual({ assignment_id: a.id }) // the approved estimate is in the stored record, not the input
    const ctx = { ...manager(s.c), idempotencyKey: `approval:${w.approval_id}`, approvedExecution: { approvalId: w.approval_id } }
    const r = await run("office.ai_run.start", ctx, apr.input)
    expect(r).toMatchObject({ status: "completed" })
    await expect(run("office.ai_run.start", ctx, apr.input)).rejects.toMatchObject({ code: "conflict" })
    expect(provider.calls).toHaveLength(1)
    expect(s.ledger.runs).toHaveLength(1)
  })

  it("after rejection the assignment is cancelled with no run and no cost", async () => {
    const provider = real()
    const s = setup({ provider, control: { ...OPEN, approval_threshold_usd_e4: 10 } })
    const a = await assign(s.c)
    const w: any = await startNativeRun(s.c, "ten_a", a.id)
    s.approvals.find((x: any) => x.id === w.approval_id)!.status = "rejected"
    expect(await syncRunApprovals(s.c)).toEqual({ cancelled: 1 })
    expect(await syncRunApprovals(s.c)).toEqual({ cancelled: 0 })
    expect(s.db.foulad_business_assignment.find((x) => x.id === a.id)).toMatchObject({ lifecycle: "cancelled", status: "cancelled" })
    expect(provider.calls).toHaveLength(0)
    expect(s.ledger.runs).toHaveLength(0)
  })

  it("changing the threshold takes effect on the next run without a deploy", async () => {
    const provider = real(2)
    const s = setup({ provider, control: { ...OPEN, approval_threshold_usd_e4: 10 } })
    const a1 = await assign(s.c)
    expect((await startNativeRun(s.c, "ten_a", a1.id)).status).toBe("waiting_approval")
    s.ledger.ctl.approval_threshold_usd_e4 = 2500 // owner changes the control row
    const a2 = await assign(s.c)
    expect((await startNativeRun(s.c, "ten_a", a2.id)).status).toBe("completed")
  })

  it("is independent of the credit ceiling and caps: either can stop a run on its own", async () => {
    // Threshold high, business cap too small for this run's worst case (assignment accepted: the cap covers the smallest run):
    // the threshold lets it through, the cap blocks it (no cost). The configured price makes the run's worst case $0.08.
    const p1 = real()
    const s1 = setup({ provider: p1, control: { ...OPEN, approval_threshold_usd_e4: 1_000_000, tenant_ceiling_usd_e4: 600, model_prices: { "fake-model": { input: 2, output: 20, cache_read: 0.2, cache_write: 2.5 } } } })
    const a1 = await assign(s1.c)
    const r = await startNativeRun(s1.c, "ten_a", a1.id)
    expect(r).toMatchObject({ status: "blocked", note: "Not started: ai_budget_exhausted" })
    expect(s1.ledger.runs).toHaveLength(0)
    expect(p1.calls).toHaveLength(0)
    // Threshold low, ceiling generous: the threshold alone makes it wait.
    const s2 = setup({ provider: real(), control: { ...OPEN, approval_threshold_usd_e4: 10, period_credit_usd_e4: 100_000_000, tenant_ceiling_usd_e4: 100_000_000 } })
    const a2 = await assign(s2.c)
    expect((await startNativeRun(s2.c, "ten_a", a2.id)).status).toBe("waiting_approval")
  })
})

function SPECIALIST_KEYS_OF() {
  return require("../office").SPECIALIST_KEYS
}
