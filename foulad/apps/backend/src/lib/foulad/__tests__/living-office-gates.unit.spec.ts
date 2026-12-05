jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: jest.fn(async (_c: any, sc: string) => (sc === "sc_a" ? "ten_a" : null)) }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { CLOSED, admit, type Control } from "../native-ai/control"
import { executeNative, type RunRequest } from "../native-ai/execute"
import { MemoryLedgerStore } from "../native-ai/ledger"
import { ensureBuildGate, runBuildGate } from "../native-ai/admin"
import { ClaudeProvider, createClaudeSend } from "../native-ai/providers/claude"
import { officeEnabled, servedTenants } from "../capabilities/office"
import { AI_EXECUTION_MODULE } from "../../../modules/ai-execution"
import { TENANT_MODULE } from "../../../modules/tenant"
import { getCapability } from "../capabilities"

/**
 * Living Office gates (owner directive 2026-12-05, enable by default): a platform gate re-checked automatically for
 * each build and the office kill switch; no per-business activation, so every non-suspended business is served (real
 * or test); the paid-AI gates kept separate. Fakes only: no Claude call.
 */
const ACTIVE = { deployed_sha: "abc1234", core_checks: { passed_at: "2026-12-03T08:00:00Z" }, apple_confirmed_at: "2026-12-03T08:30:00Z", apple_build: "11", owner_approved_by: "user_owner", owner_approved_at: "2026-12-03T09:00:00Z" }
const gate = (sha: string, passed = true) => ({ sha, passed, checked_at: "2026-12-03T08:00:00Z" })
const REAL = { id: "ten_real", is_test_business: false }
const NOW = new Date("2026-12-03T09:00:00Z")
const tenants: Record<string, any> = {
  ten_real: { id: "ten_real", handle: "foulad-store", status: "active" }, ten_qa: { id: "ten_qa", handle: "qa-shop", status: "active" },
  ten_off: { id: "ten_off", handle: "midad", status: "active" }, ten_sus: { id: "ten_sus", handle: "paused", status: "suspended" },
}
const containerOf = (store: any, extra: Record<string, any> = {}) => ({
  resolve: (k: string) => {
    if (k === "sedraAiLedgerStore") return store
    if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => { if (!tenants[id]) throw new Error("not found"); return tenants[id] }, listTenants: async () => Object.values(tenants) }
    if (k in extra) return extra[k]
    throw new Error(`not registered: ${k}`)
  },
})
const ctlOf = (o: Partial<Control> = {}) => ({
  enabled: true, allowed_tenants: [], period_credit_usd_e4: 100_000, tenant_ceiling_usd_e4: 20_000, run_ceiling_usd_e4: 5_000, office_build_gate: gate("abc1234"),
  office_activations: { ten_real: ACTIVE, ten_qa: ACTIVE, ten_sus: ACTIVE }, ...o,
}) as Partial<Control>
const env = (sha = "abc1234") => ({ SEDRA_NATIVE_AI: "enabled", FOULAD_BUILD_SHA: sha })
const req = (): RunRequest => ({ purpose: "office_assignment", route: "default", effort: "medium", system: "s", tools: [], messages: [{ role: "user", text: "hi" }], max_output_tokens: 100, trigger: { type: "person", id: "u" } })

describe("living office: availability without per-business approval", () => {
  it("serves every active business (real or test) once the build gate passes, and not a suspended or unknown one", async () => {
    const c = containerOf(new MemoryLedgerStore(ctlOf()))
    expect(await officeEnabled({ container: c, tenantId: "ten_real" }, env())).toBe(true) // a real business, not a test business
    expect(await officeEnabled({ container: c, tenantId: "ten_qa" }, env())).toBe(true)
    expect(await officeEnabled({ container: c, tenantId: "ten_off" }, env())).toBe(true) // no activation record needed
    expect(await officeEnabled({ container: c, tenantId: "ten_sus" }, env())).toBe(false)
    expect(await officeEnabled({ container: c, tenantId: "ten_unknown" }, env())).toBe(false)
    expect(await officeEnabled({ container: c, tenantId: "ten_real" }, { ...env(), SEDRA_DISABLE_LIVING_OFFICE: "1" })).toBe(false) // kill switch
    expect(await officeEnabled({ container: c, tenantId: "ten_real" }, { ...env(), SEDRA_LIVING_OFFICE: undefined })).toBe(true) // old enable variable is not needed
    expect((await servedTenants(c, env())).sort()).toEqual(["ten_off", "ten_qa", "ten_real"]) // never the suspended one
    expect(await servedTenants(c, { ...env(), SEDRA_DISABLE_LIVING_OFFICE: "1" })).toEqual([])
  })

  it("serves a business with no activation record at all, and legacy partial records no longer matter", async () => {
    const none = containerOf(new MemoryLedgerStore(ctlOf({ office_activations: {} })))
    expect(await officeEnabled({ container: none, tenantId: "ten_real" }, env())).toBe(true)
    expect(await officeEnabled({ container: none, tenantId: "ten_sus" }, env())).toBe(false) // suspension still wins
    const partial = containerOf(new MemoryLedgerStore(ctlOf({ office_activations: { ten_real: { ...ACTIVE, owner_approved_at: null, apple_confirmed_at: null, core_checks: null } } })))
    expect(await officeEnabled({ container: partial, tenantId: "ten_real" }, env())).toBe(true)
  })
})

describe("living office: platform build gate", () => {
  it("a deploy keeps activations when the new build's checks pass; a failing, missing or unknown build serves nobody", async () => {
    const served = (g: any, sha: string | undefined) => servedTenants(containerOf(new MemoryLedgerStore(ctlOf({ office_build_gate: g }))), { ...env(), FOULAD_BUILD_SHA: sha })
    expect((await served(gate("abc1234"), "abc1234")).length).toBe(3)
    expect((await served(gate("fedcba9"), "fedcba9")).length).toBe(3) // new SHA, its checks passed: still active, no human step
    expect(await served(gate("abc1234"), "fedcba9")).toEqual([]) // the new build has not been checked yet
    expect(await served(gate("fedcba9", false), "fedcba9")).toEqual([]) // its checks failed
    expect(await served(null, "fedcba9")).toEqual([])
    expect(await served(gate("abc1234"), undefined)).toEqual([]) // running SHA unknown
  })

  it("runs automatically for the running build, records into its own row, and fails closed when a check fails", async () => {
    const rows: any[] = []
    const mod = {
      listAiExecutionControls: async (f: any) => rows.filter((r) => !f?.key || r.key === f.key),
      createAiExecutionControls: async (d: any) => { rows.push({ id: `c${rows.length}`, ...d }); return d },
      updateAiExecutionControls: async (d: any) => Object.assign(rows.find((r) => r.id === d.id), d),
    }
    const pg = (triggers: number) => ({ raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? Array.from({ length: 10 }, () => ({})) : [{ n: triggers }] }) })
    const c = (t: number) => containerOf(new MemoryLedgerStore(ctlOf()), { [AI_EXECUTION_MODULE]: mod, __pg_connection__: pg(t) })
    const first: any = await runBuildGate(c(12), { env: env("abc1234") })
    expect(first.results.filter((r: any) => !r.ok)).toEqual([])
    expect(first).toMatchObject({ sha: "abc1234", passed: true })
    expect(rows[0]).toMatchObject({ key: "office_build_gate", office_activations: { gate: { sha: "abc1234", passed: true } } })
    const bad = await runBuildGate(c(3), { env: env("abc1234") }) // a database trigger is missing
    expect(bad).toMatchObject({ passed: false })
    expect(rows).toHaveLength(1) // updated in place; its own row, never the global control
    expect(await runBuildGate(c(12), { env: {} })).toBeNull() // no running SHA: nothing recorded, so nothing is open
    // The next build is checked with no human step.
    expect(await ensureBuildGate(c(12), bad, { env: env("0123456"), force: true })).toMatchObject({ sha: "0123456", passed: true })
    // A check that throws is a failed gate, not an open one.
    const broken = containerOf(new MemoryLedgerStore(ctlOf()), { [AI_EXECUTION_MODULE]: mod })
    expect(await runBuildGate(broken, { env: env("abc1234") })).toMatchObject({ passed: false })
  })
})

describe("living office and paid AI stay separate", () => {
  const t = { platform_committed_usd_e4: 0, tenant_committed_usd_e4: 0 }

  it("the office being served does not by itself allow AI spend: the AI allow-list, credits and ceilings still decide", async () => {
    const officeOnly = { ...CLOSED, ...ctlOf() } as Control // office served, AI allow-list empty
    expect(await officeEnabled({ container: containerOf(new MemoryLedgerStore(officeOnly)), tenantId: "ten_real" }, env())).toBe(true)
    expect(admit(officeOnly, REAL, t, 1, env())).toEqual({ ok: false, reason: "not_allowed" })
    const fetchFn = jest.fn()
    const prod = { NODE_ENV: "production", ANTHROPIC_API_KEY: "sk-ant-FAKE-FOR-TESTS" }
    const provider = new ClaudeProvider(createClaudeSend({ env: prod, fetch: fetchFn as any }), prod)
    expect(await executeNative({ store: new MemoryLedgerStore(officeOnly), provider, tenant: REAL, now: NOW, env: env() }, req())).toMatchObject({ status: "unavailable", reason: "not_allowed" })
    expect(fetchFn).not.toHaveBeenCalled()
    // On the AI allow-list: still needs verified credits; then it is allowed.
    expect(admit({ ...officeOnly, allowed_tenants: ["ten_real"], period_credit_usd_e4: null } as Control, REAL, t, 1, env())).toEqual({ ok: false, reason: "credits_unverified" })
    expect(admit({ ...officeOnly, allowed_tenants: ["ten_real"] } as Control, REAL, t, 1, env())).toEqual({ ok: true })
    // Ceilings still apply.
    expect(admit({ ...officeOnly, allowed_tenants: ["ten_real"] } as Control, REAL, t, 6_000, env())).toMatchObject({ reason: "run_ceiling" })
  })

  it("on the AI allow-list is not enough without the office: a failing or missing build gate and the office kill switch stop AI as well", () => {
    const base = { ...CLOSED, ...ctlOf() } as Control
    expect(admit({ ...base, allowed_tenants: ["ten_off"] } as Control, { id: "ten_off" }, t, 1, env())).toEqual({ ok: true }) // no per-business approval any more
    expect(admit({ ...base, allowed_tenants: ["ten_off"] } as Control, { id: "ten_off" }, t, 1, { ...env(), SEDRA_DISABLE_LIVING_OFFICE: "1" })).toEqual({ ok: false, reason: "not_activated" })
    expect(admit({ ...base, allowed_tenants: ["ten_off"], office_build_gate: null } as Control, { id: "ten_off" }, t, 1, env())).toEqual({ ok: false, reason: "not_activated" })
    expect(admit({ ...base, allowed_tenants: ["ten_real"], office_build_gate: gate("abc1234", false) } as Control, REAL, t, 1, env())).toEqual({ ok: false, reason: "not_activated" })
  })
})

describe("ai.routing_policy: cloud for real businesses", () => {
  const saved = { ...process.env }
  afterEach(() => { process.env = { ...saved } })
  const route = async (tenantId: string, control: Partial<Control>, e: Record<string, string> = env()) => {
    delete process.env.SEDRA_DISABLE_LIVING_OFFICE // the kill switch must not leak between routes in one test
    Object.assign(process.env, e)
    if (!("SEDRA_NATIVE_AI" in e)) delete process.env.SEDRA_NATIVE_AI
    const c = containerOf(new MemoryLedgerStore(control))
    return getCapability("ai.routing_policy")!.handler({ container: c, tenantId, actor: {} } as any, { task: "copy", locale: "en", device_model: "device_not_eligible", cloud_requested: true, trigger: "person" } as any) as Promise<any>
  }
  const listed = (o: Partial<Control> = {}) => ctlOf({ allowed_tenants: ["ten_real"], ...o })

  it("routes an allowlisted real business to cloud when every control holds", async () => {
    expect(await route("ten_real", listed())).toMatchObject({ path: "cloud", cloud: { eligible: true, reason: null } })
  })
  it("keeps a business off the allowlist deterministic", async () => {
    expect(await route("ten_qa", listed())).toMatchObject({ path: "deterministic", cloud: { eligible: false, reason: "not_allowed" } })
  })
  it("with the environment unset, routing gives disabled_by_environment", async () => {
    const { SEDRA_NATIVE_AI: _omit, ...noAi } = env()
    expect(await route("ten_real", listed(), noAi)).toMatchObject({ path: "deterministic", cloud: { eligible: false, reason: "disabled_by_environment" } })
  })
  it("stays deterministic without verified credits, without a served office (gate closed or kill switch), when suspended, or without ceilings", async () => {
    expect((await route("ten_real", listed({ period_credit_usd_e4: undefined }))).cloud.reason).toBe("credits_unverified")
    expect((await route("ten_real", listed({ office_build_gate: gate("other") }))).path).toBe("deterministic")
    expect((await route("ten_real", listed({ office_build_gate: gate("other") }))).cloud.reason).toBe("not_activated")
    expect((await route("ten_real", listed(), { ...env(), SEDRA_DISABLE_LIVING_OFFICE: "1" })).cloud.reason).toBe("not_activated")
    expect(await route("ten_real", listed({ office_activations: {} }))).toMatchObject({ path: "cloud" }) // no per-business record needed
    expect((await route("ten_sus", listed({ allowed_tenants: ["ten_sus"] }))).path).toBe("deterministic")
    expect((await route("ten_real", listed({ tenant_ceiling_usd_e4: 0 }))).cloud.reason).toBe("ai_budget_exhausted")
  })
})
