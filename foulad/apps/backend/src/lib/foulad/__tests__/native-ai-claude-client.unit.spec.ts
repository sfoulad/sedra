import { CLOSED, MAX_ALLOWED_TENANTS, admit, eligibility, type Control } from "../native-ai/control"
import { executeNative, type RunRequest } from "../native-ai/execute"
import { MemoryLedgerStore } from "../native-ai/ledger"
import { ControlChange, controlView, platformUsage, setControl } from "../native-ai/admin"
import { priceOf } from "../native-ai/pricing"
import { ANTHROPIC_MESSAGES_URL, ANTHROPIC_VERSION, CLAUDE_MODELS, ClaudeProvider, HAIKU, OPUS, SONNET, createClaudeSend, fromClaudeResponse, strictSchema, toClaudeRequest } from "../native-ai/providers/claude"
import { COMPLEX_KINDS, providerOf, routeFor, runRequestFor } from "../native-ai/run-assignment"
import { AI_EXECUTION_MODULE } from "../../../modules/ai-execution"

/**
 * The Claude network client and the multi-business gates, with a fake `fetch` only: no test calls the Claude API
 * (owner rule). The "key" below is a made-up string used to prove it never reaches a log.
 */
const FAKE_KEY = "sk-ant-api03-FAKE-KEY-FOR-TESTS-ONLY"
// The owner identity for the owner-only control changes (N4); platform admins other than the owner are "user_admin".
const OWNER_ENV = process.env.SEDRA_OWNER_ACTOR_IDS
beforeAll(() => { process.env.SEDRA_OWNER_ACTOR_IDS = "user_owner" })
afterAll(() => { if (OWNER_ENV === undefined) delete process.env.SEDRA_OWNER_ACTOR_IDS; else process.env.SEDRA_OWNER_ACTOR_IDS = OWNER_ENV })
const PROD = { NODE_ENV: "production", ANTHROPIC_API_KEY: FAKE_KEY }
const ENV = { SEDRA_NATIVE_AI: "enabled", FOULAD_BUILD_SHA: "abc1234" }
const ACTIVE = { deployed_sha: "abc1234", core_checks: { passed_at: "2026-12-03T08:00:00Z" }, apple_confirmed_at: "2026-12-03T08:30:00Z", apple_build: "11", owner_approved_by: "user_owner", owner_approved_at: "2026-12-03T09:00:00Z" }
const REAL = { id: "ten_real", is_test_business: false }
const OTHER = { id: "ten_other", is_test_business: false }
const GATE = { sha: "abc1234", passed: true, checked_at: "2026-12-03T08:00:00Z" }
const OPEN: Partial<Control> = { enabled: true, allowed_tenants: ["ten_real", "ten_other"], office_activations: { ten_real: ACTIVE, ten_other: ACTIVE }, office_build_gate: GATE, period_credit_usd_e4: 100_000, tenant_ceiling_usd_e4: 20_000, run_ceiling_usd_e4: 5_000 }
const NOW = new Date("2026-12-03T09:00:00Z")
const req = (o: Partial<RunRequest> = {}): RunRequest => ({
  purpose: "office_assignment", route: "default", effort: "medium", system: "You are Sedra's finance specialist.", tools: [], messages: [{ role: "user", text: "SECRET-PROMPT-TEXT: summarise payments." }],
  max_output_tokens: 1000, trigger: { type: "person", id: "user_1" }, assignment_id: "asg_1", specialist: "finance", ...o,
})
const task = (o: Partial<RunRequest> = {}) => ({ ...req(o), run_id: "run_1", tenant_id: "ten_real" }) as any
const okBody = (o: any = {}) => ({ id: "msg_1", model: SONNET, stop_reason: "end_turn", content: [{ type: "text", text: "done" }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...o })
const reply = (status: number, body: unknown, headers: Record<string, string> = { "request-id": "req_abc" }) => new Response(JSON.stringify(body), { status, headers })

describe("claude client: request shape per model and route", () => {
  it("routes default to Sonnet, lightweight to Haiku, complex to Opus, and keeps the older names working", () => {
    expect(CLAUDE_MODELS).toEqual({ default: SONNET, complex: OPUS, lightweight: HAIKU, cheaper: SONNET, cheapest: HAIKU })
    for (const m of Object.values(CLAUDE_MODELS)) expect(() => priceOf(m)).not.toThrow() // pricing covers every routed model
    expect(SONNET).toBe("claude-sonnet-5-5"); expect(HAIKU).toBe("claude-haiku-5-5"); expect(OPUS).toBe("claude-opus-5-5")
  })

  it.each([["default", SONNET], ["lightweight", HAIKU], ["complex", OPUS]] as const)("%s route builds a valid request for %s", (route, model) => {
    const p = new ClaudeProvider()
    expect(p.modelFor(route)).toBe(model)
    const body: any = toClaudeRequest(task({ route, effort: "low" }), model)
    expect(body).toMatchObject({ model, max_tokens: 1000, thinking: { type: "adaptive" }, output_config: { effort: "low" }, messages: [{ role: "user" }] })
    expect(body.system[0]).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } })
    // Rejected or removed on these models: never sent.
    for (const k of ["temperature", "top_p", "top_k", "tool_choice", "fallbacks", "betas"]) expect(body).not.toHaveProperty(k)
    expect(JSON.stringify(body)).not.toContain("budget_tokens")
  })

  it("offers tools with tool_choice auto (forced tool_choice is a 400 on Opus 5.5 and Sonnet 5.5) and restores dotted names", () => {
    const tools = [{ name: "memory.context", description: "Brief", input_schema: { type: "object" } }, { name: "business_memory.get_brief", description: "x", input_schema: { type: "object" } }]
    const body: any = toClaudeRequest(task({ tools }), SONNET)
    expect(body.tool_choice).toEqual({ type: "auto" })
    expect(body.tools.map((t: any) => t.name)).toEqual(["memory_context", "business_memory_get_brief"])
    expect(body.tools[1].cache_control).toEqual({ type: "ephemeral" })
    const r = fromClaudeResponse({ stop_reason: "tool_use", content: [{ type: "tool_use", name: "business_memory_get_brief", input: { a: 1 } }], usage: {} }, SONNET, tools)
    expect(r.tool_calls).toEqual([{ name: "business_memory.get_brief", input: { a: 1 } }]) // an underscore in the name survives
  })

  it("structured output uses output_config.format with additionalProperties: false on every object", () => {
    const schema = { type: "object", properties: { en: { type: "string" }, nested: { type: "object", properties: {} }, list: { type: "array", items: { type: "object", properties: { a: { type: "string" } } } } }, required: ["en"] }
    const body: any = toClaudeRequest(task({ output_schema: schema }), HAIKU)
    expect(body.output_config.format).toMatchObject({ type: "json_schema" })
    const s = body.output_config.format.schema
    expect([s.additionalProperties, s.properties.nested.additionalProperties, s.properties.list.items.additionalProperties]).toEqual([false, false, false])
    expect((schema as any).additionalProperties).toBeUndefined() // the Sedra schema itself is not mutated
    expect(strictSchema({ type: "object", additionalProperties: true })).toEqual({ type: "object", additionalProperties: true })
  })

  it("reads refusals, truncation and usage", () => {
    expect(fromClaudeResponse({ stop_reason: "refusal", content: [{ type: "text", text: "no" }], usage: { input_tokens: 5 } }, SONNET)).toMatchObject({ status: "refused", text: null })
    expect(fromClaudeResponse({ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "" }], usage: { input_tokens: 5, output_tokens: 800 } }, SONNET)).toMatchObject({ status: "failed", error: "max_tokens", usage: { output_tokens: 800 } })
  })
})

describe("claude client: network call (fake fetch)", () => {
  it("POSTs to the Messages API with the key read at call time, the version header and the exact request", async () => {
    const fetchFn = jest.fn(async () => reply(200, okBody()))
    const env: Record<string, string | undefined> = {}
    const send = createClaudeSend({ env, fetch: fetchFn as any, log: () => undefined })
    env.ANTHROPIC_API_KEY = FAKE_KEY // set after construction: read only when called
    const body = toClaudeRequest(task(), SONNET)
    expect(await send(body, {})).toMatchObject({ id: "msg_1" })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] as any
    expect(url).toBe(ANTHROPIC_MESSAGES_URL)
    expect(ANTHROPIC_MESSAGES_URL).toBe("https://api.anthropic.com/v1/messages")
    expect(init.method).toBe("POST")
    expect(init.headers).toEqual({ "content-type": "application/json", "x-api-key": FAKE_KEY, "anthropic-version": ANTHROPIC_VERSION })
    expect(JSON.parse(init.body)).toEqual(JSON.parse(JSON.stringify(body)))
  })

  it("without a key it refuses before any network call", async () => {
    const fetchFn = jest.fn()
    await expect(createClaudeSend({ env: {}, fetch: fetchFn as any })({ model: SONNET }, {})).rejects.toMatchObject({ code: "not_configured" })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("logs request id, model, usage and stop reason, never the key, the prompt or the answer", async () => {
    const logs: any[] = []
    const send = createClaudeSend({ env: PROD, fetch: (async () => reply(200, okBody({ content: [{ type: "text", text: "SECRET-ANSWER" }] }))) as any, log: (e) => logs.push(e) })
    await new ClaudeProvider(send, PROD).run(task())
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ event: "claude.request", model: SONNET, request_id: "req_abc", stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 50 } })
    const text = JSON.stringify(logs)
    for (const secret of [FAKE_KEY, "SECRET-PROMPT-TEXT", "SECRET-ANSWER"]) expect(text).not.toContain(secret)
    // Errors and the default console sink too.
    const info = jest.spyOn(console, "info").mockImplementation(() => undefined)
    await createClaudeSend({ env: PROD, fetch: (async () => reply(429, { type: "error", error: { type: "rate_limit_error", message: `bad key ${FAKE_KEY}` } })) as any })({ model: SONNET, messages: "SECRET-PROMPT-TEXT" }, {}).catch(() => undefined)
    const out = info.mock.calls.flat().join(" ")
    info.mockRestore()
    expect(out).toContain("rate_limited")
    for (const secret of [FAKE_KEY, "SECRET-PROMPT-TEXT"]) expect(out).not.toContain(secret)
  })

  it.each([[400, "invalid_request"], [401, "authentication_failed"], [403, "permission_denied"], [404, "model_not_found"], [413, "request_too_large"], [429, "rate_limited"], [500, "provider_error"], [529, "overloaded"]])("HTTP %s becomes a failed run with zero usage and one attempt (no retry)", async (status, code) => {
    const fetchFn = jest.fn(async () => reply(status, { type: "error", error: { type: "x", message: "m" } }))
    const out = await new ClaudeProvider(createClaudeSend({ env: PROD, fetch: fetchFn as any, log: () => undefined }), PROD).run(task())
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ status: "failed", error: code, provider_request_id: "req_abc", usage: { input_tokens: 0, output_tokens: 0 } })
  })

  it("a timeout or network error is rethrown, so the executor charges the whole reservation", async () => {
    const hang = (_u: string, init: any) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))
    await expect(createClaudeSend({ env: PROD, fetch: hang as any, timeoutMs: 5, log: () => undefined })({ model: SONNET }, {})).rejects.toMatchObject({ code: "timeout" })
    const ac = new AbortController()
    const p = createClaudeSend({ env: PROD, fetch: hang as any, log: () => undefined })({ model: SONNET }, { signal: ac.signal })
    ac.abort()
    await expect(p).rejects.toMatchObject({ code: "timeout" })
    await expect(createClaudeSend({ env: PROD, fetch: (async () => { throw new Error("ECONNRESET") }) as any, log: () => undefined })({ model: SONNET }, {})).rejects.toMatchObject({ code: "network_error" })
    const store = new MemoryLedgerStore(OPEN)
    const provider = new ClaudeProvider(createClaudeSend({ env: PROD, fetch: (async () => { throw new Error("down") }) as any, log: () => undefined }), PROD)
    const out = await executeNative({ store, provider, tenant: REAL, now: NOW, env: ENV }, req())
    expect(out).toMatchObject({ status: "failed", fallback: true })
    expect(store.runs[0]).toMatchObject({ status: "failed", actual_usd_e4: store.runs[0].reserved_usd_e4 })
  })

  it("a settled real-provider run is priced from the response usage with the routed model's prices", async () => {
    const store = new MemoryLedgerStore(OPEN)
    const body = okBody({ model: OPUS, usage: { input_tokens: 1_000_000, output_tokens: 0 } })
    const provider = new ClaudeProvider(createClaudeSend({ env: PROD, fetch: (async () => reply(200, body)) as any, log: () => undefined }), PROD)
    const out = await executeNative({ store, provider, tenant: REAL, now: NOW, env: ENV }, req({ route: "complex", max_output_tokens: 100 }))
    expect(out.status).toBe("completed")
    expect(store.runs[0]).toMatchObject({ model: OPUS, provider: "claude", simulated: false, actual_usd_e4: 40_000 }) // 1M input tokens at $4
  })

  it("Haiku refuses a prompt above 100K tokens before the call (its price table stops there)", async () => {
    const fetchFn = jest.fn()
    const out = await new ClaudeProvider(createClaudeSend({ env: PROD, fetch: fetchFn as any }), PROD).run(task({ route: "lightweight", messages: [{ role: "user", text: "x".repeat(500_000) }] }))
    expect(out).toMatchObject({ status: "failed", error: "input_too_large" })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("is blocked outside production without the owner's flag even with a client and a key", async () => {
    const fetchFn = jest.fn()
    const p = new ClaudeProvider(createClaudeSend({ env: { ...PROD, NODE_ENV: "test" }, fetch: fetchFn as any }), { ...PROD, NODE_ENV: "test" })
    expect(p.unavailable()).toBe("not_production")
    await expect(p.run(task())).rejects.toMatchObject({ code: "not_production" })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("providerOf wires the real client: production with a key is available, development is not", () => {
    const c = { resolve: () => { throw new Error("none registered") } }
    const saved = { ...process.env }
    try {
      process.env.NODE_ENV = "production"; process.env.ANTHROPIC_API_KEY = FAKE_KEY
      expect(providerOf(c).unavailable?.()).toBeNull()
      delete process.env.ANTHROPIC_API_KEY
      expect(providerOf(c).unavailable?.()).toBe("not_configured")
      process.env.NODE_ENV = "test"; process.env.ANTHROPIC_API_KEY = FAKE_KEY
      expect(providerOf(c).unavailable?.()).toBe("not_production")
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
      Object.assign(process.env, saved)
    }
  })
})

describe("assignment routing", () => {
  it("uses the default (Sonnet) route unless the work is complex", () => {
    expect(COMPLEX_KINDS).toEqual(["review"])
    for (const kind of [null, "general", "report", "briefing", "fulfilment"]) expect(runRequestFor({ id: "a", kind }).route).toBe("default")
    expect(routeFor({ kind: "review" })).toBe("complex")
    expect(new ClaudeProvider().modelFor(runRequestFor({ id: "a", kind: "review" }).route)).toBe(OPUS)
    expect(new ClaudeProvider().modelFor(runRequestFor({ id: "a", kind: "report" }).route)).toBe(SONNET)
  })
})

describe("multi-business gates (eligibility matrix)", () => {
  const t = { platform_committed_usd_e4: 0, tenant_committed_usd_e4: 0 }
  const c = (o: Partial<Control> = {}) => ({ ...CLOSED, ...OPEN, ...o }) as Control

  it("a legitimate (non-test) allowed business passes only with every gate satisfied", () => {
    expect(admit(c(), REAL, t, 1, ENV)).toEqual({ ok: true })
    expect(eligibility(c(), { id: "ten_real" }, ENV)).toBeNull() // no is_test_business needed
    expect(admit(c(), REAL, t, 1, {})).toEqual({ ok: false, reason: "disabled_by_environment" })
    expect(admit(c({ enabled: false }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "disabled" })
    expect(admit(c({ allowed_tenants: ["ten_other"] }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "not_allowed" })
    expect(admit(c({ allowed_tenants: null }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "not_allowed" })
    // No per-business activation or owner approval is required any more (owner directive 2026-12-05) ...
    expect(admit(c({ office_activations: { ten_other: ACTIVE } }), REAL, t, 1, ENV)).toEqual({ ok: true })
    expect(admit(c({ office_activations: { ten_real: { ...ACTIVE, owner_approved_at: null } } }), REAL, t, 1, ENV)).toEqual({ ok: true })
    // ... but a closed or failed build gate and the office kill switch still stop AI spend.
    expect(admit(c({ office_build_gate: null }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "not_activated" })
    expect(admit(c({ office_build_gate: { ...(c().office_build_gate as any), passed: false } }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "not_activated" })
    expect(admit(c(), REAL, t, 1, { ...ENV, SEDRA_DISABLE_LIVING_OFFICE: "1" })).toEqual({ ok: false, reason: "not_activated" })
    expect(admit(c({ suspended_at: "2026-12-03T00:00:00Z", suspended_reason: "credit_safety_margin" }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "suspended" })
    expect(admit(c({ period_credit_usd_e4: null }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "credits_unverified" })
    expect(admit(c(), { ...REAL, suspended: true }, t, 1, ENV)).toEqual({ ok: false, reason: "not_allowed" }) // the business itself is suspended
    expect(admit(c({ allowed_tenants: Array.from({ length: MAX_ALLOWED_TENANTS + 1 }, (_, n) => (n ? `ten_${n}` : "ten_real")) }), REAL, t, 1, ENV)).toEqual({ ok: false, reason: "not_allowed" })
  })

  it("is closed by default for everyone, test business or not", () => {
    for (const b of [REAL, { id: "ten_qa", is_test_business: true }]) expect(admit(CLOSED, b, t, 1, ENV)).toEqual({ ok: false, reason: "disabled" })
  })

  it("enforces the run ceiling, per-business ceilings (explicit or default) and the platform ceiling", () => {
    expect(admit(c(), REAL, t, 6_000, ENV)).toMatchObject({ reason: "run_ceiling" })
    // Default per-business ceiling 20,000; ten_real has an explicit, lower one.
    const ctl = c({ tenant_ceilings: { ten_real: 3_000 } })
    expect(admit(ctl, REAL, { platform_committed_usd_e4: 2_500, tenant_committed_usd_e4: 2_500 }, 1_000, ENV)).toMatchObject({ reason: "ai_budget_exhausted" })
    expect(admit(ctl, OTHER, { platform_committed_usd_e4: 2_500, tenant_committed_usd_e4: 2_500 }, 1_000, ENV)).toEqual({ ok: true }) // default ceiling applies to the other business
    expect(admit(c(), OTHER, { platform_committed_usd_e4: 79_500, tenant_committed_usd_e4: 0 }, 1_000, ENV)).toEqual({ ok: false, reason: "platform_ceiling", suspend: "credit_safety_margin" })
  })

  it("end to end: each business is charged to its own ledger and stops at its own ceiling", async () => {
    const store = new MemoryLedgerStore({ ...OPEN, tenant_ceilings: { ten_real: 3_000 } })
    const provider = new ClaudeProvider(createClaudeSend({ env: PROD, fetch: (async () => reply(200, okBody({ usage: { input_tokens: 50_000, output_tokens: 20_000 } }))) as any, log: () => undefined }), PROD)
    const run = (tenant: any) => executeNative({ store, provider, tenant, now: NOW, env: ENV }, req({ max_output_tokens: 100 }))
    expect((await run(REAL)).status).toBe("completed") // 0.1 + 0.2 dollars = 3,000 usd_e4
    expect(await run(REAL)).toMatchObject({ status: "denied", reason: "ai_budget_exhausted" })
    expect((await run(OTHER)).status).toBe("completed")
    expect((await store.totals("2026-12", "ten_real")).tenant_committed_usd_e4).toBe(3_000)
    expect((await store.totals("2026-12", "ten_other")).tenant_committed_usd_e4).toBe(3_000)
    expect(store.runs.map((r) => r.tenant_id).sort()).toEqual(["ten_other", "ten_real"])
    // A business that is not on the list is denied without a call.
    const fetchFn = jest.fn()
    const p2 = new ClaudeProvider(createClaudeSend({ env: PROD, fetch: fetchFn as any }), PROD)
    expect(await executeNative({ store, provider: p2, tenant: { id: "ten_third" }, now: NOW, env: ENV }, req())).toMatchObject({ status: "unavailable", reason: "not_allowed" })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it("keeps test-business runs apart in the ledger breakdowns", async () => {
    const runs = [
      { tenant_id: "ten_real", period: "2026-12", status: "succeeded", actual_usd_e4: 100, reserved_usd_e4: 200, model: SONNET, specialist: "finance", simulated: false },
      { tenant_id: "ten_qa", period: "2026-12", status: "succeeded", actual_usd_e4: 40, reserved_usd_e4: 90, model: SONNET, specialist: "finance", simulated: false },
    ]
    const cc = { resolve: (k: string) => (k === AI_EXECUTION_MODULE ? { listAiRuns: async () => runs, listAiExecutionControls: async () => [] } : { listTenants: async () => [{ id: "ten_real", handle: "foulad-store" }, { id: "ten_qa", handle: "qa-shop", settings: { test_business: true } }] }) }
    const u = await platformUsage(cc, "2026-12")
    expect(Object.keys(u.by.business)).toEqual(["ten_real"])
    expect(u.qa).toMatchObject({ runs: 1, used_usd_e4: 40, businesses: 1 })
    expect(u.committed_usd_e4).toBe(140) // the budget still counts every real run
    expect(Object.keys((await platformUsage(cc, "2026-12", { includeTest: true })).by.business).sort()).toEqual(["ten_qa", "ten_real"])
  })
})

describe("admin allow-list validation", () => {
  const setup = () => {
    const ctl: any[] = []
    const mod = { listAiExecutionControls: async () => ctl, createAiExecutionControls: async (d: any) => { const r = { id: "c1", ...d }; ctl.push(r); return r }, updateAiExecutionControls: async (d: any) => Object.assign(ctl[0], d) }
    const tenants = [{ id: "ten_fs", handle: "foulad-store", status: "active" }, { id: "ten_md", handle: "midad", status: "active" }, { id: "ten_mp", handle: "sedra-marketplace", status: "active" }, { id: "ten_qa", handle: "qa-shop", status: "active" }, { id: "ten_sus", handle: "paused", status: "suspended" }]
    const c = { resolve: (k: string) => (k === AI_EXECUTION_MODULE ? mod : { listTenants: async (f: any) => tenants.filter((t) => !f.handle || t.handle === f.handle) }) }
    return { c, ctl }
  }

  it("sets an explicit list of existing, active businesses (real or test), replacing the previous list", async () => {
    const { c } = setup()
    const v = await setControl(c, "user_owner", { if_version: 0, allowed_tenant_handles: ["foulad-store", "midad", "sedra-marketplace", "foulad-store"] })
    expect(v.allowed_tenants).toEqual(["ten_fs", "ten_md", "ten_mp"]) // duplicates removed
    expect(v.max_allowed_tenants).toBe(MAX_ALLOWED_TENANTS)
    expect((await setControl(c, "user_owner", { if_version: 1, allowed_tenant_handles: ["qa-shop"] })).allowed_tenants).toEqual(["ten_qa"])
    expect((await setControl(c, "user_owner", { if_version: 2, allowed_tenant_handles: [] })).allowed_tenants).toEqual([])
  })

  it("refuses unknown and suspended businesses, an ambiguous request, and a list above the cap", async () => {
    const { c } = setup()
    await expect(setControl(c, "user_owner", { if_version: 0, allowed_tenant_handles: ["foulad-store", "nope-shop"] })).rejects.toMatchObject({ details: { reason: "unknown_handle", handle: "nope-shop" } })
    await expect(setControl(c, "user_owner", { if_version: 0, allowed_tenant_handles: ["paused"] })).rejects.toMatchObject({ details: { reason: "tenant_not_active", handle: "paused" } })
    await expect(setControl(c, "user_owner", { if_version: 0, allowed_tenant_handle: "midad", allowed_tenant_handles: ["midad"] })).rejects.toMatchObject({ details: { reason: "ambiguous_allow_list" } })
    // Nothing was stored by a refused change.
    expect((await setControl(c, "user_owner", { if_version: 0, enabled: false })).allowed_tenants).toEqual([])
    const tooMany = Array.from({ length: MAX_ALLOWED_TENANTS + 1 }, (_, n) => `shop-${n}`)
    expect(ControlChange.safeParse({ if_version: 0, allowed_tenant_handles: tooMany }).success).toBe(false)
    expect(ControlChange.safeParse({ if_version: 0, allowed_tenant_handles: tooMany.slice(0, MAX_ALLOWED_TENANTS) }).success).toBe(true)
  })

  it("the single-handle form still works and the view shows each allowed business's ceiling", async () => {
    const { c } = setup()
    expect((await setControl(c, "user_owner", { if_version: 0, allowed_tenant_handle: "midad", tenant_ceilings: { ten_md: 12_345 }, tenant_ceiling_usd_e4: 20_000 })).allowed_tenant_ceilings).toEqual({ ten_md: 12_345 })
    expect((await setControl(c, "user_owner", { if_version: 1, allowed_tenant_handles: ["midad", "foulad-store"] })).allowed_tenant_ceilings).toEqual({ ten_md: 12_345, ten_fs: 20_000 }) // default for the one without an explicit ceiling
    expect(controlView(null)).toMatchObject({ allowed_tenants: [], enabled: false, environment_enabled: false })
  })
})

describe("default spending ceilings (owner decision 2026-12-03)", () => {
  it("ships conservative ceilings in code while spending stays off and credits unverified", () => {
    expect(CLOSED).toMatchObject({ enabled: false, period_credit_usd_e4: null, platform_ceiling_usd_e4: 100_000, tenant_ceiling_usd_e4: 30_000, run_ceiling_usd_e4: 5_000, approval_threshold_usd_e4: 2_500 })
    expect(eligibility(CLOSED, { id: "ten_real" }, ENV)).toBe("disabled")
    // Even enabled and listed, nothing spends before activation and verified credits.
    expect(eligibility({ ...CLOSED, enabled: true, allowed_tenants: ["ten_real"] }, { id: "ten_real" }, ENV)).not.toBeNull()
  })
  it("shows the defaults in the admin control view with no stored row, and over an older row with a null platform ceiling", async () => {
    const v: any = controlView(null)
    expect(v).toMatchObject({ platform_ceiling_usd_e4: 100_000, tenant_ceiling_usd_e4: 30_000, run_ceiling_usd_e4: 5_000, approval_threshold_usd_e4: 2_500, period_credit_usd_e4: null, enabled: false })
    expect(v.defaults).toEqual({ platform_ceiling_usd_e4: 100_000, tenant_ceiling_usd_e4: 30_000, run_ceiling_usd_e4: 5_000, approval_threshold_usd_e4: 2_500, period_credit_usd_e4: null })
    expect((await new MemoryLedgerStore({ platform_ceiling_usd_e4: null }).control()).platform_ceiling_usd_e4).toBe(100_000)
  })
  it("every ceiling can be overridden through the admin control, within the existing bounds", async () => {
    const ctl: any[] = []
    const mod = { listAiExecutionControls: async () => ctl, createAiExecutionControls: async (d: any) => { const r = { id: "c1", ...d }; ctl.push(r); return r }, updateAiExecutionControls: async (d: any) => Object.assign(ctl[0], d) }
    const c = { resolve: (k: string) => (k === AI_EXECUTION_MODULE ? mod : { listTenants: async () => [] }) }
    const v: any = await setControl(c, "user_owner", { if_version: 0, platform_ceiling_usd_e4: 200_000, tenant_ceiling_usd_e4: 40_000, run_ceiling_usd_e4: 6_000, approval_threshold_usd_e4: 3_000, period_credit_usd_e4: 500_000 })
    expect(v).toMatchObject({ platform_ceiling_usd_e4: 200_000, tenant_ceiling_usd_e4: 40_000, run_ceiling_usd_e4: 6_000, approval_threshold_usd_e4: 3_000, period_credit_usd_e4: 500_000 })
    expect(() => ControlChange.parse({ if_version: 1, run_ceiling_usd_e4: -1 })).toThrow()
    expect(() => ControlChange.parse({ if_version: 1, platform_ceiling_usd_e4: 2_000_000_001 })).toThrow()
  })
})
