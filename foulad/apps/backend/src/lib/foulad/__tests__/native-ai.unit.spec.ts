import { CLOSED, MAX_ALLOWED_TENANTS, admit, effectiveCap, shouldSuspend, warningLevel, type Control } from "../native-ai/control"
import { executeNative, type RunRequest } from "../native-ai/execute"
import { MemoryLedgerStore, PgLedgerStore } from "../native-ai/ledger"
import { costOf, worstCase } from "../native-ai/pricing"
import { FakeProvider } from "../native-ai/providers/fake"
import { ClaudeProvider, fromClaudeResponse, liveCallBlocked, toClaudeRequest } from "../native-ai/providers/claude"

/**
 * Native AI execution with the fake provider only (owner rule: credits are for product intelligence; tests never
 * call a model). Amounts in usd_e4 (10000 = $1.00).
 */
const ENV = { SEDRA_NATIVE_AI: "enabled", FOULAD_BUILD_SHA: "abc1234" }
const TEST_BIZ = { id: "ten_a", is_test_business: true }
const ACTIVE = { deployed_sha: "abc1234", core_checks: { passed_at: "2026-11-30T08:00:00Z" }, apple_confirmed_at: "2026-11-30T08:30:00Z", apple_build: "11", owner_approved_by: "user_owner", owner_approved_at: "2026-11-30T09:00:00Z" }
const GATE = { sha: "abc1234", passed: true, checked_at: "2026-12-03T08:00:00Z" }
const OPEN: Partial<Control> = { enabled: true, allowed_tenants: ["ten_a"], office_activations: { ten_a: ACTIVE }, office_build_gate: GATE, period_credit_usd_e4: 100_000, tenant_ceiling_usd_e4: 100_000, run_ceiling_usd_e4: 5_000 }
/** A fake that stands in for a real provider (still no network call), to exercise the real-spend ceilings. */
const RealLike = (script: any = []) => new FakeProvider(script, { simulated: false })
const NOW = new Date("2026-11-30T09:00:00Z")
const req = (o: Partial<RunRequest> = {}): RunRequest => ({
  purpose: "office_assignment", route: "default", effort: "medium", system: "You are Sedra's finance specialist.", tools: [], messages: [{ role: "user", text: "Summarise this week's payments." }],
  max_output_tokens: 1000, trigger: { type: "person", id: "user_1" }, assignment_id: "asg_1", specialist: "finance", ...o,
})
const run = (store: any, provider: any, o: Partial<RunRequest> = {}, tenant = TEST_BIZ) => executeNative({ store, provider, tenant, now: NOW, env: ENV }, req(o))
const usage = (input: number, output: number) => ({ usage: { input_tokens: input, output_tokens: output } })

describe("native AI: budget rules (owner parameters)", () => {
  it("execution may use at most 80% of the verified credits; the 20% reserve is never configurable away", () => {
    expect(effectiveCap({ ...CLOSED, period_credit_usd_e4: 100_000 })).toBe(80_000)
    expect(effectiveCap({ ...CLOSED, period_credit_usd_e4: 100_000, safety_margin_usd_e4: 5_000 })).toBe(80_000) // too small: ignored
    expect(effectiveCap({ ...CLOSED, period_credit_usd_e4: 100_000, safety_margin_usd_e4: 30_000 })).toBe(70_000)
    expect(effectiveCap({ ...CLOSED, period_credit_usd_e4: 100_000, platform_ceiling_usd_e4: 50_000 })).toBe(50_000)
    expect(effectiveCap({ ...CLOSED, period_credit_usd_e4: null })).toBeNull() // never assumed
  })

  it("closed by default: environment, runtime switch, allow-list, an open office (build gate, no kill switch) and verified credits are all required", () => {
    const t = { platform_committed_usd_e4: 0, tenant_committed_usd_e4: 0 }
    expect(admit(CLOSED, TEST_BIZ, t, 1, {})).toEqual({ ok: false, reason: "disabled_by_environment" })
    expect(admit(CLOSED, TEST_BIZ, t, 1, ENV)).toEqual({ ok: false, reason: "disabled" })
    expect(admit({ ...CLOSED, ...OPEN, allowed_tenants: [] }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: false, reason: "not_allowed" })
    // 2026-12-03: an explicit allow-list of businesses (up to MAX_ALLOWED_TENANTS); a longer list is misconfigured and allows nobody.
    expect(admit({ ...CLOSED, ...OPEN, allowed_tenants: ["ten_a", "ten_b"] }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: true })
    expect(admit({ ...CLOSED, ...OPEN, allowed_tenants: Array.from({ length: MAX_ALLOWED_TENANTS + 1 }, (_, n) => (n ? `ten_${n}` : "ten_a")) }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: false, reason: "not_allowed" })
    expect(admit({ ...CLOSED, ...OPEN, office_activations: {} }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: true }) // no per-business approval any more
    expect(admit({ ...CLOSED, ...OPEN, office_build_gate: null }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: false, reason: "not_activated" }) // build gate closed
    expect(admit({ ...CLOSED, ...OPEN, office_build_gate: { ...OPEN.office_build_gate, passed: false } as any }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: false, reason: "not_activated" })
    expect(admit({ ...CLOSED, ...OPEN }, TEST_BIZ, t, 1, { ...ENV, SEDRA_DISABLE_LIVING_OFFICE: "1" })).toEqual({ ok: false, reason: "not_activated" }) // office kill switch
    expect(admit({ ...CLOSED, ...OPEN, period_credit_usd_e4: null }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: false, reason: "credits_unverified" })
    expect(admit({ ...CLOSED, ...OPEN }, TEST_BIZ, t, 1, ENV)).toEqual({ ok: true })
  })

  it("per-run, per-business and platform ceilings; one shared pool across specialists", () => {
    const c = { ...CLOSED, ...OPEN, tenant_ceiling_usd_e4: 10_000 } as Control
    expect(admit(c, TEST_BIZ, { platform_committed_usd_e4: 0, tenant_committed_usd_e4: 0 }, 6_000, ENV)).toMatchObject({ reason: "run_ceiling" })
    expect(admit(c, TEST_BIZ, { platform_committed_usd_e4: 9_000, tenant_committed_usd_e4: 9_000 }, 2_000, ENV)).toMatchObject({ reason: "ai_budget_exhausted" })
    expect(admit(c, TEST_BIZ, { platform_committed_usd_e4: 79_000, tenant_committed_usd_e4: 0 }, 2_000, ENV)).toEqual({ ok: false, reason: "platform_ceiling", suspend: "credit_safety_margin" })
  })

  it("warns at 50%, 75% and 90% of the ceiling and suspends at the ceiling (or when one more run would not fit)", () => {
    const c = { ...CLOSED, ...OPEN } as Control
    expect([39_999, 40_000, 60_000, 72_000].map((x) => warningLevel(c, x))).toEqual([null, 50, 75, 90])
    expect(shouldSuspend(c, 74_000)).toBeNull()
    expect(shouldSuspend(c, 75_001)).toBe("credit_safety_margin") // headroom below one maximum run
    expect(shouldSuspend(c, 80_000)).toBe("credit_ceiling_reached")
  })

  it("actual cost comes from the usage fields times the configured per-model prices", () => {
    const u = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 500_000, cache_creation_input_tokens: 0 }
    expect(costOf("claude-opus-5-5", u)).toBe(40_000 + 20_000 + 1_000) // $4 + $2 + $0.10 (cache reads $0.20 per MTok)
    expect(costOf("claude-opus-5-5", u, { "claude-opus-5-5": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } })).toBe(50_000 + 25_000 + 2_500)
    expect(() => costOf("unknown-model", u)).toThrow()
    expect(worstCase("claude-haiku-5-5", 1000, 1000)).toBeGreaterThan(costOf("claude-haiku-5-5", { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }) - 1)
  })
})

describe("native AI: execution with the fake provider", () => {
  it("records each run in the ledger by business, specialist, assignment and model, settled from usage", async () => {
    const store = new MemoryLedgerStore(OPEN)
    const out = await run(store, RealLike([usage(2000, 500)]))
    expect(out).toMatchObject({ status: "completed", fallback: false })
    expect(store.runs[0]).toMatchObject({ tenant_id: "ten_a", specialist: "finance", assignment_id: "asg_1", model: "fake-model", status: "succeeded", input_tokens: 2000, output_tokens: 500, actual_usd_e4: costOf("fake-model", { input_tokens: 2000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }) })
    expect(store.runs[0].reserved_usd_e4).toBeGreaterThanOrEqual(store.runs[0].actual_usd_e4!)
  })

  it("refusal is a normal, charged outcome; never retried", async () => {
    const store = new MemoryLedgerStore(OPEN)
    const p = RealLike([{ status: "refused", stop_reason: "refusal", text: null, ...usage(100, 5) }])
    expect(await run(store, p)).toMatchObject({ status: "refused" })
    expect(p.calls).toHaveLength(1)
    expect(store.runs[0].status).toBe("refused")
  })

  it("credit exhaustion: the 80% ceiling suspends execution mid-sequence before the 20% reserve is touched", async () => {
    const store = new MemoryLedgerStore(OPEN)
    // Each run costs about $0.40 actual, within its worst-case reservation (output bounded by max_output_tokens).
    const p = RealLike(() => usage(1_000, 40_000))
    const big = { messages: [{ role: "user" as const, text: "x".repeat(8000) }], max_output_tokens: 40_000 }
    const outcomes: string[] = []
    for (let n = 0; n < 60; n++) outcomes.push((await run(store, p, big)).status)
    const committed = (await store.totals("2026-11", "ten_a")).platform_committed_usd_e4
    expect(committed).toBeLessThanOrEqual(80_000) // never into the reserve
    expect(store.ctl.suspended_at).toBeTruthy()
    expect(["credit_safety_margin", "credit_ceiling_reached"]).toContain(store.ctl.suspended_reason)
    const firstStop = outcomes.findIndex((s) => s !== "completed")
    expect(firstStop).toBeGreaterThan(0)
    expect(outcomes.slice(firstStop).every((s) => s === "unavailable" || s === "denied")).toBe(true)
    expect(p.calls.length).toBe(firstStop) // no provider call after suspension
    expect(store.warnings.map((w) => w.level)).toEqual(expect.arrayContaining([50, 75, 90]))
    expect(new Set(store.warnings.map((w) => w.level)).size).toBe(store.warnings.length) // each warning once
  })

  it("a run whose worst case would cross the ceiling is denied and suspends execution", async () => {
    const store = new MemoryLedgerStore({ ...OPEN, period_credit_usd_e4: 10_000, run_ceiling_usd_e4: 9_000 }) // cap 8000
    store.runs.push({ id: "x", tenant_id: "ten_a", period: "2026-11", purpose: "office_assignment", assignment_id: null, specialist: null, trigger_type: "person", trigger_id: null, provider: "fake", model: "fake-model", effort: null, status: "succeeded", reserved_usd_e4: 7_900, actual_usd_e4: 7_900, request_id: null })
    expect(await run(store, RealLike())).toMatchObject({ status: "denied", reason: "platform_ceiling", fallback: true })
    expect(store.ctl.suspended_reason).toBe("credit_safety_margin")
  })

  it("execution timeout: the call is aborted, charged its full reservation, and not retried", async () => {
    const store = new MemoryLedgerStore(OPEN)
    const p = RealLike([{ delayMs: 1_000, ...usage(10, 10) }])
    const out = await run(store, p, { timeout_ms: 20 })
    expect(out).toMatchObject({ status: "failed", error: "timeout", fallback: true })
    expect(store.runs[0]).toMatchObject({ status: "failed", error: "timeout" })
    expect(store.runs[0].actual_usd_e4).toBe(store.runs[0].reserved_usd_e4)
    expect(p.calls).toHaveLength(1)
  })

  it("interrupted run: a process that stops mid-run leaves a reservation that keeps counting until it is closed as abandoned", async () => {
    const store = new MemoryLedgerStore(OPEN)
    const { run: r } = await store.reserve({ tenant_id: "ten_a", period: "2026-11", purpose: "office_assignment", assignment_id: "asg_1", specialist: "finance", trigger_type: "person", trigger_id: null, provider: "fake", model: "fake-model", effort: null, reserved_usd_e4: 3_000, request_id: null }, () => ({ ok: true }))
    await store.markRunning(r!.id)
    // ... the process stops here: no settlement.
    expect((await store.totals("2026-11", "ten_a")).platform_committed_usd_e4).toBe(3_000)
    expect(await store.abandonStale(Date.now() + 60_000, 30_000)).toEqual([r!.id])
    expect(store.runs[0]).toMatchObject({ status: "abandoned", actual_usd_e4: 3_000, error: "process_stopped" })
    expect(await store.abandonStale(Date.now() + 60_000, 30_000)).toEqual([]) // idempotent
    expect(store.runs).toHaveLength(1) // nothing re-run
  })

  it("duplicate provider responses and settlements are idempotent: a run is settled once", async () => {
    const store = new MemoryLedgerStore(OPEN)
    await run(store, RealLike([usage(100, 100)]))
    const id = store.runs[0].id
    const before = { ...store.runs[0] }
    await expect(store.settle(id, { status: "succeeded", actual_usd_e4: 1 })).rejects.toMatchObject({ code: "already_settled" })
    expect(store.runs[0]).toEqual(before)
  })

  it("concurrent reservations against the shared pool cannot overspend (faithful fake, interleaved)", async () => {
    const store = new MemoryLedgerStore({ ...OPEN, period_credit_usd_e4: 25_000, run_ceiling_usd_e4: 5_000, tenant_ceiling_usd_e4: 1_000_000 }) // cap 20000
    const p = RealLike(() => ({ delayMs: 5, ...usage(1_000, 19_000) })) // about $0.19 per run
    const outs = await Promise.all(Array.from({ length: 12 }, () => run(store, p, { max_output_tokens: 19_000 })))
    const committed = (await store.totals("2026-11", "ten_a")).platform_committed_usd_e4
    expect(committed).toBeLessThanOrEqual(20_000)
    expect(outs.filter((o) => o.status === "completed").length).toBe(p.calls.length)
    expect(outs.some((o) => o.status === "denied" || o.status === "unavailable")).toBe(true)
  })

  it("invalid purposes are refused (credits only for product intelligence)", async () => {
    expect(await run(new MemoryLedgerStore(OPEN), RealLike(), { purpose: "qa_testing" as any })).toMatchObject({ status: "denied", reason: "invalid_purpose" })
  })

  it("fake-provider activity is flagged simulated and never counts as real spend, suspends or warns", async () => {
    const store = new MemoryLedgerStore({ ...OPEN, period_credit_usd_e4: 10_000, run_ceiling_usd_e4: 9_000 }) // real cap 8000
    const fake = new FakeProvider(() => usage(1_000, 40_000)) // simulated by default
    for (let n = 0; n < 5; n++) await run(store, fake, { max_output_tokens: 40_000 })
    expect(store.runs.every((r) => r.simulated)).toBe(true)
    expect(await store.totals("2026-11", "ten_a")).toEqual({ platform_committed_usd_e4: 0, tenant_committed_usd_e4: 0 })
    const u = await store.usage("2026-11", "ten_a")
    expect(u).toMatchObject({ used_usd_e4: 0, reserved_usd_e4: 0, runs: 0 })
    expect(u.simulated_runs).toBe(store.runs.length)
    expect(u.simulated_usd_e4).toBeGreaterThan(0)
    expect(store.ctl.suspended_at).toBeNull()
    expect(store.warnings).toEqual([])
    // Real activity is unaffected by the simulated pool.
    expect(await run(store, RealLike([usage(10, 10)]))).toMatchObject({ status: "completed" })
  })

  it("a provider that cannot run is refused before anything is reserved (no cost)", async () => {
    const store = new MemoryLedgerStore(OPEN)
    expect(await run(store, new ClaudeProvider(null, { NODE_ENV: "production", ANTHROPIC_API_KEY: "k" }))).toMatchObject({ status: "unavailable", reason: "provider_unavailable" })
    expect(store.runs).toEqual([])
  })
})

describe("native AI: Claude adapter (no client wired)", () => {
  it("refuses live calls outside the production backend and without a key", async () => {
    expect(liveCallBlocked({})).toBe("not_configured")
    expect(liveCallBlocked({ ANTHROPIC_API_KEY: "x", NODE_ENV: "test" })).toBe("not_production")
    expect(liveCallBlocked({ ANTHROPIC_API_KEY: "x", NODE_ENV: "production" })).toBeNull()
    const send = jest.fn()
    await expect(new ClaudeProvider(send, { NODE_ENV: "test" }).run({ ...req(), run_id: "r", tenant_id: "ten_a" } as any)).rejects.toMatchObject({ code: "not_configured" })
    expect(send).not.toHaveBeenCalled()
  })

  it("maps routes to model ids and builds a cache-friendly request (shape to verify)", () => {
    const p = new ClaudeProvider()
    expect(["default", "complex", "lightweight", "cheaper", "cheapest"].map((r) => p.modelFor(r as any))).toEqual(["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"])
    const body: any = toClaudeRequest({ ...req({ tools: [{ name: "memory.context", description: "Brief", input_schema: { type: "object" } }] }), run_id: "r", tenant_id: "ten_a" } as any, "claude-opus-5-5")
    expect(body).toMatchObject({ model: "claude-opus-5-5", max_tokens: 1000, thinking: { type: "adaptive" }, output_config: { effort: "medium" }, tool_choice: { type: "auto" } })
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" })
    expect(body.tools[0]).toMatchObject({ name: "memory_context", cache_control: { type: "ephemeral" } })
  })

  it("reads refusals and usage from a recorded response", () => {
    const r = fromClaudeResponse({ id: "msg_1", model: "claude-opus-5-5", stop_reason: "refusal", content: [{ type: "text", text: "no" }], usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 } }, "claude-opus-5-5")
    expect(r).toMatchObject({ status: "refused", text: null, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 } })
    const t = fromClaudeResponse({ stop_reason: "tool_use", content: [{ type: "tool_use", name: "memory_context", input: {} }], usage: {} }, "claude-opus-5-5")
    expect(t.tool_calls).toEqual([{ name: "memory.context", input: {} }])
  })
})

/**
 * Real concurrency against Postgres: runs only when SEDRA_LEDGER_TEST_DATABASE_URL points at a disposable database
 * with the ai-execution migrations applied (skipped in CI). Exercises the same SQL as production.
 */
const PG_URL = process.env.SEDRA_LEDGER_TEST_DATABASE_URL
const pgDescribe = PG_URL ? describe : describe.skip
pgDescribe("native AI: concurrent reservations on Postgres (advisory lock)", () => {
  let knex: any
  const period = "2999-01"
  beforeAll(async () => {
    knex = require("knex")({ client: "pg", connection: PG_URL, pool: { min: 0, max: 16 } })
    await knex.raw(`delete from "foulad_ai_run" where period = ?`, [period])
  })
  afterAll(async () => {
    await knex.raw(`delete from "foulad_ai_run" where period = ?`, [period])
    await knex.destroy()
  })
  it("40 parallel reservations never exceed the shared cap", async () => {
    const store = new PgLedgerStore({ resolve: () => knex })
    const control = { ...CLOSED, ...OPEN, period_credit_usd_e4: 25_000, run_ceiling_usd_e4: 5_000, tenant_ceiling_usd_e4: 1_000_000 } as Control // cap 20000
    const results = await Promise.all(Array.from({ length: 40 }, () => store.reserve(
      { tenant_id: "ten_a", period, purpose: "office_assignment", assignment_id: null, specialist: "finance", trigger_type: "system", trigger_id: null, provider: "fake", model: "fake-model", effort: null, reserved_usd_e4: 1_500, request_id: null },
      (t) => admit(control, { id: "ten_a", is_test_business: true }, t, 1_500, ENV)
    )))
    const granted = results.filter((r) => r.run).length
    const { rows } = await knex.raw(`select coalesce(sum(reserved_usd_e4), 0)::int as total, count(*)::int as n from "foulad_ai_run" where period = ?`, [period])
    expect(rows[0].n).toBe(granted)
    expect(rows[0].total).toBeLessThanOrEqual(20_000)
    expect(granted).toBe(13) // floor(20000 / 1500)
    // Settle one with its actual usage, then abandon the rest as a stopped process would leave them.
    const first = results.find((r) => r.run)!.run!
    await store.markRunning(first.id)
    const settled = await store.settle(first.id, { status: "succeeded", actual_usd_e4: 700, input_tokens: 10, output_tokens: 10 })
    expect(settled).toMatchObject({ status: "succeeded", actual_usd_e4: 700 })
    await expect(store.settle(first.id, { status: "succeeded", actual_usd_e4: 1 })).rejects.toMatchObject({ code: "already_settled" })
    expect((await store.totals(period, "ten_a")).platform_committed_usd_e4).toBe(12 * 1_500 + 700)
  })
})
