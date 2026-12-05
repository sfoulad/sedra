jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: jest.fn(async (_c: any, sc: string) => (sc === "sc_a" ? "ten_a" : null)) }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { CORE_CHECK_REFRESH_MS, ControlChange, controlView, ensureBuildGate, refreshCoreChecks, runBuildGate, runOfficeIntegrationChecks, setControl } from "../native-ai/admin"
import { GATE_TRANSIENT_FAILURES, appleConfirmed, appleMinBuild, officeActivated } from "../native-ai/control"
import { costOf, estimateTokens } from "../native-ai/pricing"
import { HAIKU, OPUS, SONNET, toClaudeRequest, userIdFor } from "../native-ai/providers/claude"
import { AI_EXECUTION_MODULE } from "../../../modules/ai-execution"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * Follow-ups from the #189 review (N1 one approval per business, N2 gate availability, N3 money accuracy, N4 owner-only
 * widening, N5 keyed user id). Fakes only: no Claude call.
 */
const SHA = "abc1234"
const OWNER = "user_owner"
const ENV = { SEDRA_NATIVE_AI: "enabled", FOULAD_BUILD_SHA: SHA, SEDRA_OWNER_ACTOR_IDS: OWNER }
const saved = { ...process.env }
beforeEach(() => { Object.assign(process.env, ENV) })
afterEach(() => { process.env = { ...saved } })

type Rows = any[]
const harness = (seed: Rows = [], o: { pg?: any } = {}) => {
  const rows: Rows = [...seed]
  const hooks: { afterRead?: () => void } = {}
  const writes: Array<{ sql: string; b: any[] }> = []
  const mod = {
    listAiExecutionControls: async (f: any) => { const out = structuredClone(rows.filter((r) => !f?.key || r.key === f.key)); if (f?.key === "global" && hooks.afterRead) { const h = hooks.afterRead; hooks.afterRead = undefined; h() } return out },
    createAiExecutionControls: async (d: any) => { const r = { id: `r${rows.length}`, ...d }; rows.push(r); return r },
    updateAiExecutionControls: async (d: any) => Object.assign(rows.find((r) => r.id === d.id), d),
  }
  const tenants = { listTenants: async (f: any) => [{ id: "ten_a", handle: "foulad-store", status: "active" }, { id: "ten_b", handle: "midad", status: "active" }].filter((t) => !f?.handle || t.handle === f.handle), retrieveTenant: async (id: string) => ({ id, handle: "x", status: "active" }) }
  const base = o.pg ?? { raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? Array.from({ length: 10 }, () => ({})) : [{ n: 12 }] }) }
  // The automatic re-check's one targeted statement (jsonb_set on this business's core_checks, only while the record exists),
  // applied to the in-memory row the way Postgres would; every other statement goes to the base fake.
  const pg = {
    raw: async (sql: string, b: any[] = []) => {
      if (!/^update "foulad_ai_execution_control"/.test(sql)) return base.raw(sql, b)
      writes.push({ sql, b })
      const g = rows.find((r) => r.key === "global")
      const tenant = b[0]
      if (!g?.office_activations || !(tenant in g.office_activations)) return { rows: [], rowCount: 0 }
      g.office_activations = { ...g.office_activations, [tenant]: { ...g.office_activations[tenant], core_checks: JSON.parse(b[1]), ...(b.length === 5 ? { deployed_sha: b[3] } : {}) } }
      return { rows: [], rowCount: 1 }
    },
  }
  const memory = { listBusinessAssignments: async () => [], listBusinessActivities: async () => [] }
  const c = { resolve: (k: string) => (k === AI_EXECUTION_MODULE ? mod : k === TENANT_MODULE ? tenants : k === "__pg_connection__" ? pg : k === "foulad_business_memory" ? memory : undefined) }
  return { rows, c, hooks, writes }
}
const global = (o: any = {}) => ({ id: "g", key: "global", version: 1, enabled: false, allowed_tenants: [], tenant_ceiling_usd_e4: 30_000, run_ceiling_usd_e4: 5_000, platform_ceiling_usd_e4: 100_000, approval_threshold_usd_e4: 2_500, ...o })
const gateRow = (sha = SHA) => ({ id: "gate", key: "office_build_gate", office_activations: { gate: { sha, passed: true, checked_at: "2026-12-03T08:00:00Z" } } })

describe("N1: one owner approval per business, one Apple confirmation for all", () => {
  it("Apple confirms its minimum build once; the owner then approves a business in a single call that runs the Core checks itself", async () => {
    const { c, rows } = harness([global(), gateRow()])
    const apple = await setControl(c, "user_admin", { if_version: 1, apple_confirmed_build: "11" })
    expect(apple).toMatchObject({ apple_confirmed: true, apple_min_build: 11, apple_confirmation: { build: "11", confirmed_by: "user_admin" } })
    // No activation-check call, no per-business Apple call: the owner's one call.
    const v: any = await setControl(c, OWNER, { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })
    expect(v.office_activations.ten_a).toMatchObject({ active: true, owner_approved_by: OWNER, core_checks: { passed: true } })
    expect(rows.find((r) => r.key === "global").office_activations.ten_a.core_checks.passed_at).toBeTruthy()
    // The same single approval for a second business; Apple does not confirm again.
    expect(((await setControl(c, OWNER, { if_version: 3, activation: { tenant_id: "ten_b", owner_approve: true } })) as any).office_activations.ten_b.active).toBe(true)
  })

  it("keeps the gate meaningful: a build below the minimum is refused, a raised minimum invalidates it, and Apple and owner steps stay separate", async () => {
    const { c } = harness([global(), gateRow()])
    await expect(setControl(c, "user_admin", { if_version: 1, apple_confirmed_build: "10" })).rejects.toMatchObject({ details: { reason: "apple_build_below_minimum", minimum: 11 } })
    await expect(setControl(c, OWNER, { if_version: 1, apple_confirmed_build: "11", activation: { tenant_id: "ten_a", owner_approve: true } })).rejects.toMatchObject({ details: { reason: "separate_steps_required" } })
    await expect(setControl(c, OWNER, { if_version: 1, activation: { tenant_id: "ten_a", owner_approve: true } })).rejects.toMatchObject({ details: { reason: "apple_confirmation_missing" } })
    await setControl(c, "user_admin", { if_version: 1, apple_confirmed_build: "11" })
    expect(appleConfirmed({ apple_confirmation: { build: "11", confirmed_at: "x", confirmed_by: "a" } }, ENV)).toBe(true)
    expect(appleConfirmed({ apple_confirmation: { build: "11", confirmed_at: "x", confirmed_by: "a" } }, { ...ENV, SEDRA_APPLE_MIN_BUILD: "12" })).toBe(false)
    expect(appleMinBuild({})).toBe(11)
    // Only the owner approves, as before.
    await expect(setControl(c, "user_admin", { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })).rejects.toMatchObject({ details: { reason: "owner_only" } })
    // Owner directive 2026-12-05: availability no longer needs the owner's approval or Apple's confirmation, only the
    // passing build gate and an unset kill switch; a closed gate or the kill switch still serves nobody.
    const noApprovals = { apple_confirmation: { build: "11", confirmed_at: "x", confirmed_by: "a" }, office_activations: { ten_a: { core_checks: { passed_at: "x" } } } }
    expect(officeActivated({ ...noApprovals, office_build_gate: { sha: SHA, passed: true, checked_at: "x" } }, "ten_a", ENV)).toBe(true)
    expect(officeActivated({ office_activations: {}, office_build_gate: { sha: SHA, passed: true, checked_at: "x" } }, "ten_a", ENV)).toBe(true)
    expect(officeActivated({ ...noApprovals, office_build_gate: { sha: SHA, passed: false, checked_at: "x" } }, "ten_a", ENV)).toBe(false)
    expect(officeActivated({ ...noApprovals, office_build_gate: { sha: SHA, passed: true, checked_at: "x" } }, "ten_a", { ...ENV, SEDRA_DISABLE_LIVING_OFFICE: "1" })).toBe(false)
  })

  it("an approval whose Core checks fail activates nothing", async () => {
    const bad = { raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? [] : [{ n: 0 }] }) }
    const { c, rows } = harness([global(), gateRow()], { pg: bad })
    await setControl(c, "user_admin", { if_version: 1, apple_confirmed_build: "11" })
    await expect(setControl(c, OWNER, { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })).rejects.toMatchObject({ details: { reason: "core_checks_failed" } })
    expect(rows.find((r) => r.key === "global").office_activations ?? {}).toEqual({})
  })

  it("the job's automatic check stores the result on pending and active records, never bumps the control version, and runs at most hourly", async () => {
    const old = new Date(Date.now() - 2 * CORE_CHECK_REFRESH_MS).toISOString()
    const { c, rows } = harness([global({ office_activations: { ten_a: { core_checks: { passed_at: old } }, ten_b: { core_checks: { passed_at: old } } } }), gateRow()])
    expect(await refreshCoreChecks(c, { env: ENV })).toBe(2)
    const g = rows.find((r) => r.key === "global")
    expect(g.version).toBe(1) // an admin's if_version stays valid
    expect(g.office_activations.ten_a.core_checks).toMatchObject({ passed: true })
    expect(g.office_activations.ten_a.core_checks.last_checked_at).toBeTruthy()
    expect(await refreshCoreChecks(c, { env: ENV })).toBe(0) // just checked
  })

  it("a failing automatic re-check is stored on the record as information and is not an admin error", async () => {
    const ok = harness([global({ office_activations: { ten_a: { core_checks: { passed_at: "2026-12-01T00:00:00Z" } } } }), gateRow()], { pg: { raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? [] : [{ n: 12 }] }) } })
    expect(await refreshCoreChecks(ok.c, { env: ENV })).toBe(1)
    expect(ok.rows.find((r) => r.key === "global").office_activations.ten_a.core_checks).toMatchObject({ passed: false, passed_at: "2026-12-01T00:00:00Z" })
  })
})

describe("N2: the build gate is keyed by SHA and does not flap", () => {
  const goodPg = { raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? Array.from({ length: 10 }, () => ({})) : [{ n: 12 }] }) }
  const downPg = { raw: async () => { throw new Error("connection terminated") } }
  const missingTriggers = { raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? Array.from({ length: 10 }, () => ({})) : [{ n: 2 }] }) }
  const withPg = (h: ReturnType<typeof harness>, pg: any) => ({ resolve: (k: string) => (k === "__pg_connection__" ? pg : h.c.resolve(k)) })

  it("keeps one record per SHA (the newest few), so instances on different builds never overwrite each other", async () => {
    const h = harness()
    await runBuildGate(h.c, { env: { FOULAD_BUILD_SHA: "aaaaaaa" } })
    await runBuildGate(h.c, { env: { FOULAD_BUILD_SHA: "bbbbbbb" } })
    const row = h.rows.find((r) => r.key === "office_build_gate")
    expect(Object.keys(row.office_activations.gates).sort()).toEqual(["aaaaaaa", "bbbbbbb"])
    expect(row.office_activations.gates.aaaaaaa).toMatchObject({ sha: "aaaaaaa", passed: true })
    for (let n = 0; n < 8; n++) await runBuildGate(h.c, { env: { FOULAD_BUILD_SHA: `c00000${n}` } })
    expect(Object.keys(row.office_activations.gates).length).toBe(5)
  })

  it("a transient failure does not close an open gate until N in a row; a definite failure closes it at once", async () => {
    const h = harness()
    await runBuildGate(h.c, { env: ENV }) // open
    for (let n = 1; n < GATE_TRANSIENT_FAILURES; n++) expect(await runBuildGate(withPg(h, downPg), { env: ENV })).toMatchObject({ passed: true, transient_failures: n })
    expect(await runBuildGate(withPg(h, downPg), { env: ENV })).toMatchObject({ passed: false, transient_failures: GATE_TRANSIENT_FAILURES })
    // A success in between resets the count.
    const h2 = harness()
    await runBuildGate(h2.c, { env: ENV })
    await runBuildGate(withPg(h2, downPg), { env: ENV })
    expect(await runBuildGate(h2.c, { env: ENV })).toMatchObject({ passed: true, transient_failures: 0 })
    // Definite: a missing database trigger closes at the first failure.
    const h3 = harness()
    await runBuildGate(h3.c, { env: ENV })
    expect(await runBuildGate(withPg(h3, missingTriggers), { env: ENV })).toMatchObject({ passed: false })
  })

  it("never forces once a passing record exists for this SHA, except on an explicit admin re-check", async () => {
    const h = harness()
    const open = await runBuildGate(h.c, { env: ENV })
    const spy = jest.fn(async () => { throw new Error("must not run") })
    const boom = { resolve: spy }
    expect(await ensureBuildGate(boom, open, { env: ENV })).toBe(open)
    expect(spy).not.toHaveBeenCalled()
    // The explicit admin re-check goes through POST control { recheck_build_gate }.
    const old = { ...open!, checked_at: "2026-12-03T08:00:00.000Z" }
    const g = harness([global(), { id: "gate", key: "office_build_gate", office_activations: { gate: old, gates: { [SHA]: old } } }], { pg: goodPg })
    const v: any = await setControl(g.c, OWNER, { if_version: 1, recheck_build_gate: true })
    expect(v.office_gate_open).toBe(true)
    expect(g.rows.find((r) => r.key === "office_build_gate").office_activations.gates[SHA].checked_at).not.toBe(old.checked_at)
  })
})

describe("N3: conservative estimates and Haiku pricing from actual usage", () => {
  it("estimates non-Latin text at about a token per character, never less", () => {
    const arabic = "مرحبا بكم في متجرنا ".repeat(50)
    expect(estimateTokens(arabic)).toBeGreaterThanOrEqual(arabic.replace(/[\x00-\x7f]/g, "").length) // one token per non-ASCII character
    const latin = "hello world ".repeat(50)
    expect(estimateTokens(latin)).toBeLessThan(latin.length) // Latin keeps the 4-characters-per-token estimate
    expect(estimateTokens("")).toBe(16)
  })

  it("prices Haiku from usage, records cache reads, and charges a prompt above 100K tokens at the higher upper bound", () => {
    const u = (o: any) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...o })
    expect(costOf(HAIKU, u({ input_tokens: 10_000, output_tokens: 1_000 }))).toBe(10 + 5) // $0.10 and $0.50 per MTok: 10 + 5 in usd_e4
    expect(costOf(HAIKU, u({ cache_read_input_tokens: 50_000 }))).toBe(5) // cache reads at the Haiku cache-read price
    // Above 100K (uncached input plus cache reads and writes together): Sonnet's prices, an upper bound.
    const long = u({ input_tokens: 30_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 20_000, output_tokens: 1_000 })
    expect(costOf(HAIKU, long)).toBe(costOf(SONNET, long))
    expect(costOf(HAIKU, long)).toBeGreaterThan(costOf(HAIKU, u({ ...long, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })))
    // An owner-configured Haiku price is honoured as set.
    expect(costOf(HAIKU, long, { [HAIKU]: { input: 1, output: 1, cache_read: 1, cache_write: 1 } })).toBe(Math.ceil((110_000 + 1_000) / 100))
    // Other models are unaffected.
    expect(costOf(OPUS, long)).toBeGreaterThan(costOf(SONNET, long))
  })
})

describe("N4: widening spend is owner-only, narrowing is for any platform admin", () => {
  const start = () => harness([global({ enabled: true, allowed_tenants: ["ten_a"], period_credit_usd_e4: 100_000, tenant_ceilings: { ten_a: 20_000 } })])

  it("refuses every widening change from a platform admin who is not the owner", async () => {
    const widen: Array<[string, any]> = [
      ["enabled", { enabled: true }], ["allowed_tenants", { allowed_tenant_handles: ["foulad-store", "midad"] }],
      ["period_credit_usd_e4", { period_credit_usd_e4: 200_000 }], ["platform_ceiling_usd_e4", { platform_ceiling_usd_e4: 200_000 }],
      ["tenant_ceiling_usd_e4", { tenant_ceiling_usd_e4: 40_000 }], ["run_ceiling_usd_e4", { run_ceiling_usd_e4: 6_000 }],
      ["approval_threshold_usd_e4", { approval_threshold_usd_e4: 3_000 }], ["tenant_ceilings", { tenant_ceilings: { ten_a: 25_000 } }],
    ]
    for (const [field, change] of widen) {
      const { c } = field === "enabled" ? harness([global({ enabled: false })]) : start()
      await expect(setControl(c, "user_admin", { if_version: 1, ...change })).rejects.toMatchObject({ details: { reason: "owner_only", fields: expect.arrayContaining([field]) } })
      // ... and the owner may.
      const o = field === "enabled" ? harness([global({ enabled: false })]) : start()
      await expect(setControl(o.c, OWNER, { if_version: 1, ...change })).resolves.toBeTruthy()
    }
  })

  it("lets any platform admin disable, remove businesses, lower ceilings and credits, so emergency stops stay easy", async () => {
    const { c } = start()
    const v: any = await setControl(c, "user_admin", { if_version: 1, enabled: false, allowed_tenant_handles: [], tenant_ceiling_usd_e4: 10_000, run_ceiling_usd_e4: 1_000, platform_ceiling_usd_e4: 50_000, approval_threshold_usd_e4: 1_000, tenant_ceilings: { ten_a: 5_000 }, period_credit_usd_e4: 80_000 })
    expect(v).toMatchObject({ enabled: false, allowed_tenants: [], tenant_ceiling_usd_e4: 10_000, run_ceiling_usd_e4: 1_000, platform_ceiling_usd_e4: 50_000, period_credit_usd_e4: 80_000 })
    // Resume and unchanged values are not a widening.
    const { c: c2 } = harness([global({ enabled: true, suspended_at: "2026-12-01T00:00:00Z" })])
    await expect(setControl(c2, OWNER, { if_version: 1, resume: true, enabled: true, tenant_ceiling_usd_e4: 30_000 })).resolves.toBeTruthy()
  })

  it("a null platform ceiling is the default, not an unlimited one: it counts as raising only above the current value", async () => {
    const { c } = harness([global({ platform_ceiling_usd_e4: 50_000 })])
    await expect(setControl(c, "user_admin", { if_version: 1, platform_ceiling_usd_e4: null })).rejects.toMatchObject({ details: { reason: "owner_only" } })
    const { c: c2 } = harness([global()])
    await expect(setControl(c2, "user_admin", { if_version: 1, platform_ceiling_usd_e4: null })).resolves.toBeTruthy()
  })

  it("the view says the owner-only rule's inputs: defaults and the Apple minimum", () => {
    expect(controlView(null)).toMatchObject({ apple_min_build: 11, apple_confirmed: false })
    expect(ControlChange.safeParse({ if_version: 0, apple_confirmed_build: "eleven" }).success).toBe(false)
  })
})

describe("N5: the user id sent to Claude is a keyed hash, not the business id", () => {
  const task: any = { tenant_id: "ten_01HZX", route: "default", effort: "medium", system: "s", tools: [], messages: [{ role: "user", text: "hi" }], max_output_tokens: 10 }
  it("hashes with HMAC when SEDRA_SECRETS_KEY is set, and with a prefixed sha256 otherwise; stable, different per business and per key", () => {
    const withKey = toClaudeRequest(task, SONNET, { SEDRA_SECRETS_KEY: "k1" }) as any
    expect(withKey.metadata.user_id).toMatch(/^t_[0-9a-f]{32}$/)
    expect(JSON.stringify(withKey)).not.toContain("ten_01HZX")
    expect(userIdFor("ten_01HZX", { SEDRA_SECRETS_KEY: "k1" })).toBe(withKey.metadata.user_id)
    expect(userIdFor("ten_other", { SEDRA_SECRETS_KEY: "k1" })).not.toBe(withKey.metadata.user_id)
    expect(userIdFor("ten_01HZX", { SEDRA_SECRETS_KEY: "k2" })).not.toBe(withKey.metadata.user_id)
    const bare = (toClaudeRequest(task, SONNET, {}) as any).metadata.user_id
    expect(bare).toMatch(/^t_[0-9a-f]{32}$/)
    expect(bare).not.toBe(withKey.metadata.user_id)
    expect(bare).not.toContain("ten_01HZX")
  })
})

describe("D1: lowering a model price and resuming after a suspension are owner-only", () => {
  const P = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }
  const seed = () => harness([global({ model_prices: { [SONNET]: P }, suspended_at: "2026-12-01T00:00:00Z", suspended_reason: "credit_safety_margin" })])

  it("refuses an admin who lowers any price (each component, or dropping an override back to a lower default) or resumes, with fields", async () => {
    for (const lower of [{ input: 1.9 }, { output: 9 }, { cache_read: 0.05 }, { cache_write: 2 }]) {
      await expect(setControl(seed().c, "user_admin", { if_version: 1, model_prices: { [SONNET]: { ...P, ...lower } } })).rejects.toMatchObject({ details: { reason: "owner_only", fields: ["model_prices"] } })
    }
    // A new model priced below its default, and an override above the default being dropped, are lowering too.
    await expect(setControl(harness([global()]).c, "user_admin", { if_version: 1, model_prices: { [SONNET]: { ...P, input: 1 } } })).rejects.toMatchObject({ details: { reason: "owner_only" } })
    await expect(setControl(harness([global({ model_prices: { [SONNET]: { ...P, input: 3 } } })]).c, "user_admin", { if_version: 1, model_prices: {} })).rejects.toMatchObject({ details: { reason: "owner_only", fields: ["model_prices"] } })
    await expect(setControl(seed().c, "user_admin", { if_version: 1, resume: true })).rejects.toMatchObject({ details: { reason: "owner_only", fields: ["resume"] } })
  })

  it("lets the owner do both, and any admin raise a price or leave prices as they are", async () => {
    const o: any = await setControl(seed().c, OWNER, { if_version: 1, resume: true, model_prices: { [SONNET]: { ...P, input: 1 } } })
    expect(o).toMatchObject({ suspended_at: null, model_prices: { [SONNET]: { input: 1 } } })
    await expect(setControl(seed().c, "user_admin", { if_version: 1, model_prices: { [SONNET]: { ...P, input: 2.5, output: 12 } } })).resolves.toBeTruthy()
    await expect(setControl(seed().c, "user_admin", { if_version: 1, model_prices: { [SONNET]: P } })).resolves.toBeTruthy() // unchanged
  })
})

describe("E1: a first price for a model with no default price is owner-only", () => {
  const P = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }
  const NEW = "claude-unpriced-test-model"

  it("refuses a non-owner admin, with fields", async () => {
    await expect(setControl(harness([global()]).c, "user_admin", { if_version: 1, model_prices: { [NEW]: P } })).rejects.toMatchObject({ details: { reason: "owner_only", fields: ["model_prices"] } })
  })

  it("lets the owner set it, and a later raise of that price by any admin stays open", async () => {
    const h = harness([global()])
    const o: any = await setControl(h.c, OWNER, { if_version: 1, model_prices: { [NEW]: P } })
    expect(o.model_prices[NEW]).toMatchObject({ input: 2 })
    await expect(setControl(h.c, "user_admin", { if_version: 2, model_prices: { [NEW]: { ...P, input: 3 } } })).resolves.toBeTruthy()
  })

  it("leaves the existing rules unchanged: lowering still owner-only, raising and leaving prices open", async () => {
    const seed = () => harness([global({ model_prices: { [SONNET]: P } })])
    await expect(setControl(seed().c, "user_admin", { if_version: 1, model_prices: { [SONNET]: { ...P, input: 1 } } })).rejects.toMatchObject({ details: { reason: "owner_only", fields: ["model_prices"] } })
    await expect(setControl(seed().c, "user_admin", { if_version: 1, model_prices: { [SONNET]: { ...P, input: 3 } } })).resolves.toBeTruthy()
    await expect(setControl(seed().c, "user_admin", { if_version: 1, model_prices: { [SONNET]: P } })).resolves.toBeTruthy()
  })
})

describe("D2: the automatic re-check never overwrites an approval or deactivation saved after it read", () => {
  const approved = { deployed_sha: SHA, core_checks: { passed_at: "2026-12-01T00:00:00Z" }, apple_confirmed_at: "x", owner_approved_by: OWNER, owner_approved_at: "2026-12-02T00:00:00Z" }
  const old = new Date(Date.now() - 2 * CORE_CHECK_REFRESH_MS).toISOString()

  it("a deactivation saved between the re-check's read and its write stays deactivated (the record is not recreated)", async () => {
    const h = harness([global({ office_activations: { ten_a: { ...approved, core_checks: { passed_at: old } }, ten_b: { ...approved, core_checks: { passed_at: old } } } }), gateRow()])
    h.hooks.afterRead = () => { const g = h.rows.find((r) => r.key === "global"); const { ten_a: _gone, ...rest } = g.office_activations; g.office_activations = rest } // an admin deactivates ten_a
    await refreshCoreChecks(h.c, { env: ENV })
    const oa = h.rows.find((r) => r.key === "global").office_activations
    expect(oa.ten_a).toBeUndefined()
    expect(oa.ten_b).toMatchObject({ owner_approved_by: OWNER, core_checks: { passed: true } }) // the other business is re-checked normally
  })

  it("an owner approval saved after the read is kept: only core_checks (and deployed_sha) are written", async () => {
    const h = harness([global({ office_activations: { ten_a: { core_checks: { passed_at: old } } } }), gateRow()])
    h.hooks.afterRead = () => { const g = h.rows.find((r) => r.key === "global"); g.office_activations.ten_a = { ...g.office_activations.ten_a, owner_approved_by: OWNER, owner_approved_at: "2026-12-03T09:00:00Z" } }
    await runOfficeIntegrationChecks(h.c, "system", "ten_a", SHA, { system: true, env: ENV })
    expect(h.rows.find((r) => r.key === "global").office_activations.ten_a).toMatchObject({ owner_approved_by: OWNER, owner_approved_at: "2026-12-03T09:00:00Z", core_checks: { passed: true }, deployed_sha: SHA })
  })

  it("issues one targeted statement guarded by the record's existence, never a whole-object update", async () => {
    const upd = jest.fn()
    const h = harness([global({ office_activations: { ten_a: { core_checks: { passed_at: old } } } }), gateRow()])
    const mod: any = h.c.resolve(AI_EXECUTION_MODULE)
    const orig = mod.updateAiExecutionControls
    mod.updateAiExecutionControls = async (d: any) => { upd(d); return orig(d) }
    await runOfficeIntegrationChecks(h.c, "system", "ten_a", SHA, { system: true, env: ENV })
    expect(upd).not.toHaveBeenCalled()
    expect(h.writes).toHaveLength(1)
    const w = h.writes[0]
    expect(w.sql).toMatch(/jsonb_set\(/)
    expect(w.sql).toMatch(/jsonb_exists\(office_activations, \?::text\)/)
  })
})

describe("D3: the owner's approval re-runs the Core checks when the latest automatic re-check failed", () => {
  it("re-checks despite an old passed_at, and refuses when it still fails", async () => {
    const failed = { core_checks: { passed_at: "2026-12-01T00:00:00Z", passed: false, last_checked_at: "2026-12-03T07:00:00Z" } }
    const bad = { raw: async (sql: string) => ({ rows: /information_schema/.test(sql) ? [] : [{ n: 0 }] }) }
    const h = harness([global({ office_activations: { ten_a: failed } }), gateRow()], { pg: bad })
    await setControl(h.c, "user_admin", { if_version: 1, apple_confirmed_build: "11" })
    await expect(setControl(h.c, OWNER, { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })).rejects.toMatchObject({ details: { reason: "core_checks_failed" } })
    // Healthy again: the approval re-runs the checks, which pass and clear the failure, and activates.
    const ok = harness([global({ office_activations: { ten_a: failed } }), gateRow()])
    await setControl(ok.c, "user_admin", { if_version: 1, apple_confirmed_build: "11" })
    const v: any = await setControl(ok.c, OWNER, { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })
    expect(v.office_activations.ten_a).toMatchObject({ active: true, core_checks: { passed: true } })
  })

  it("does not re-run when the last check passed (or none was automatic)", async () => {
    const calls: string[] = []
    const h = harness([global({ office_activations: { ten_a: { core_checks: { passed_at: "2026-12-01T00:00:00Z", passed: true } } } }), gateRow()], { pg: { raw: async (sql: string) => { calls.push(sql); return { rows: [] } } } })
    await setControl(h.c, "user_admin", { if_version: 1, apple_confirmed_build: "11" })
    const v: any = await setControl(h.c, OWNER, { if_version: 2, activation: { tenant_id: "ten_a", owner_approve: true } })
    expect(v.office_activations.ten_a.active).toBe(true)
    expect(calls).toEqual([]) // no check ran
  })
})
