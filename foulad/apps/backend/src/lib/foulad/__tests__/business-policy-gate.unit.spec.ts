import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => [] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { defineCapability, getCapability } from "../registry"
import { invoke } from "../pipeline"
import { RULE_TYPES, evaluatePolicies, registerPolicyAdapter } from "../business-policy"
import { policyGate, resetPolicyGateState, logGateBootState } from "../business-policy-gate"
import type { Actor } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"

/**
 * Business policy gate: unit tests of the gate's decisions and pipeline-level regression tests (block, warn, approved
 * execution, replay, kill switches, fail closed with its scope, order, dry run) through the real invoke().
 */
const policy = (o: any = {}) => ({ id: "pol_1", title: "Max discount 15%", rule_type: "max_discount_percent", params: { value: 15 }, enforcement: "block", status: "active", tenant_id: "ten_a", ...o })
const handler = jest.fn(async (_c: any, i: any) => ({ ok: i.pct }))
const plainHandler = jest.fn(async () => ({ ok: true }))
let adapterFails = false

beforeAll(() => {
  ;(RULE_TYPES as any).max_discount_percent.checks.push("zz_gate.write")
  registerPolicyAdapter("zz_gate.write", async (_c, i) => { if (adapterFails) throw new Error("adapter down"); return { discount_percent: i.pct } })
  defineCapability({ name: "zz_gate.write", title: "T", description: "Policy-checked test write.", action: "write", scope: "catalog:write", minRole: "operator", tenantScoped: true, input: z.object({ pct: z.number() }).strict(), handler })
  defineCapability({ name: "zz_gate.plain", title: "T", description: "Unchecked test write.", action: "write", scope: "catalog:write", minRole: "operator", tenantScoped: true, input: z.object({}).strict(), handler: plainHandler })
  defineCapability({ name: "zz_gate.read", title: "T", description: "Test read.", action: "read", scope: "catalog:read", minRole: "viewer", tenantScoped: true, input: z.object({}).strict(), handler: async () => ({}) })
})
afterAll(() => { const c = (RULE_TYPES as any).max_discount_percent.checks; c.splice(c.indexOf("zz_gate.write"), 1) })

function world(opts: { policies?: any[]; settings?: any } = {}) {
  const w: any = { policies: opts.policies ?? [], storeError: null as Error | null, reads: 0, idem: [] as any[], audits: [] as any[], settings: opts.settings ?? {} }
  const gov = {
    createAuditLogs: jest.fn(async (r: any) => { w.audits.push(r); return { id: `aud_${w.audits.length}`, ...r } }),
    listIdempotencyRecords: jest.fn(async (f: any) => w.idem.filter((r: any) => r.key === f.key && r.actor_id === f.actor_id)),
    createIdempotencyRecords: jest.fn(async (r: any) => { w.idem.push(r); return r }),
    createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })),
  }
  const tenants = { listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: w.settings }], retrieveTenant: async (id: string) => ({ id, default_currency_code: "bhd", settings: w.settings }) }
  const memory = { listBusinessPolicies: async () => { w.reads++; if (w.storeError) throw w.storeError; return w.policies } }
  const warn = jest.fn()
  w.warn = warn
  w.gov = gov
  w.c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, [BUSINESS_MEMORY_MODULE]: memory, foulad_business: NO_PLANS, [Modules.EVENT_BUS]: { emit: async () => undefined }, logger: { error: () => undefined, warn } } as any)[k]) }
  return w
}
const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["catalog:write"], platformAdmin: false, memberships: { ten_a: "manager" } }
const person: Actor = { type: "user", id: "user_1", scopes: "*", platformAdmin: false, memberships: { ten_a: "operator" } }
let n = 0
const call = (w: any, actor: Actor, pct: number, o: { key?: string; dry?: boolean; approved?: boolean; cap?: string; input?: any } = {}) =>
  invoke(w.c, actor, { capability: o.cap ?? "zz_gate.write", tenant: "ten_a", input: o.input ?? { pct }, idempotency_key: o.key ?? `gate-key-${++n}-abcdef`, dry_run: o.dry }, { channel: actor.type === "user" ? "app" : "mcp", ...(o.approved ? { approvedExecution: { approvalId: "apr_9" } } : {}) })

beforeEach(() => { handler.mockClear(); plainHandler.mockClear(); adapterFails = false; resetPolicyGateState(); delete process.env.SEDRA_DISABLE_POLICY_GATE })
afterAll(() => { delete process.env.SEDRA_DISABLE_POLICY_GATE })

describe("policy gate: allow, refuse, warn (default on)", () => {
  it("allows an assistant within the policy", async () => {
    const w = world({ policies: [policy()] })
    const r = await call(w, ai, 10)
    expect(r.status).toBe("success")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("refuses an assistant on a 'block' violation, before any side effect, and audits the refusal with the policy id", async () => {
    const w = world({ policies: [policy()] })
    const r = await call(w, ai, 30)
    expect(r.ok).toBe(false)
    expect(r.error).toMatchObject({ code: "forbidden", details: { reason: "policy_violation", violations: [expect.objectContaining({ policy_id: "pol_1", actual: 30, limit: 15 })] } })
    expect(handler).not.toHaveBeenCalled()
    expect(w.audits.filter((a: any) => a.status === "denied")).toEqual([expect.objectContaining({ capability: "zz_gate.write", result_summary: { policy_gate: { outcome: "refused_violation", policy_ids: ["pol_1"] } } })])
    expect(w.idem).toHaveLength(0)
  })

  it("only warns a person, and 'warn' policies never block an assistant", async () => {
    const w = world({ policies: [policy()] })
    const p: any = await call(w, person, 30)
    expect(p.status).toBe("success")
    expect(p.meta.policy_warnings).toEqual([expect.objectContaining({ policy_id: "pol_1" })])
    const w2 = world({ policies: [policy({ enforcement: "warn" })] })
    const a: any = await call(w2, ai, 30)
    expect(a.status).toBe("success")
    expect(a.meta.policy_warnings).toHaveLength(1)
  })

  it("no applicable policy: no behaviour change (guideline, other rule type, other business policy set empty)", async () => {
    for (const policies of [[], [policy({ rule_type: "guideline", params: {} })], [policy({ rule_type: "min_price", params: { value: 1, currency_code: "bhd" } })]]) {
      const w = world({ policies })
      const r: any = await call(w, ai, 99)
      expect(r.status).toBe("success")
      expect(r.meta.policy_warnings).toBeUndefined()
    }
  })

  it("an approved execution is only warned, never refused", async () => {
    const w = world({ policies: [policy()] })
    const r: any = await call(w, ai, 30, { approved: true })
    expect(r.status).toBe("success")
    expect(r.meta.policy_warnings).toHaveLength(1)
    expect(w.audits.filter((a: any) => a.status === "denied")).toHaveLength(0)
  })

  it("every machine actor type is covered (api_client, device, system); only 'user' is exempt", async () => {
    for (const type of ["api_client", "device", "system"] as const) {
      const w = world({ policies: [policy()] })
      const r = await call(w, { ...ai, type, id: `${type}_1` }, 30)
      expect(r.error?.details).toMatchObject({ reason: "policy_violation" })
    }
  })
})

describe("policy gate: read cap, boot line, per-business state, approval preview", () => {
  it("refuses an assistant (policy_malformed) and warns in the log when the read hits the 200 cap, but only warns a person", async () => {
    const many = Array.from({ length: 200 }, (_, i) => policy({ id: `pol_${i}`, rule_type: "guideline", params: {} }))
    const w = world({ policies: many })
    const r: any = await call(w, ai, 5)
    expect(r.error.details).toMatchObject({ reason: "policy_check_unavailable", cause: "policy_malformed" })
    expect(w.warn).toHaveBeenCalledWith(expect.stringContaining("read cap 200"))
    expect(handler).not.toHaveBeenCalled()
    expect((await call(w, person, 5)).status).toBe("success")
    const w2 = world({ policies: many.slice(0, 199) })
    expect((await call(w2, ai, 5)).status).toBe("success")
  })

  it("logs a boot line: warn when the global switch is set, info otherwise", () => {
    const logger = { info: jest.fn(), warn: jest.fn() }
    logGateBootState(logger, { SEDRA_DISABLE_POLICY_GATE: "1" } as any)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("DISABLED at boot by SEDRA_DISABLE_POLICY_GATE"))
    logGateBootState(logger, {} as any)
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("enabled at boot"))
  })

  it("last-known state is kept per business: a read that showed a policy for A does not decide B's outage", async () => {
    const w = world({ policies: [policy()] })
    const ctx = (tenantId: string): any => ({ container: w.c, tenantId, actor: ai, vendorId: null, channel: "mcp", requestId: "r" })
    await policyGate(ctx("ten_a"), "zz_gate.write", { pct: 5 }) // A: applicable policy
    w.policies = []
    await policyGate(ctx("ten_b"), "zz_gate.write", { pct: 5 }) // B: no applicable policy
    w.storeError = new Error("db down")
    expect(await policyGate(ctx("ten_a"), "zz_gate.write", { pct: 5 })).toMatchObject({ unavailable: "store_unavailable" })
    expect(await policyGate(ctx("ten_b"), "zz_gate.write", { pct: 5 })).toBeNull()
  })

  it("shows the policy warning in the approval preview", async () => {
    defineCapability({ name: "zz_gate.sens", title: "T", description: "Sensitive checked test write.", action: "sensitive", scope: "catalog:write", minRole: "operator", tenantScoped: true, input: z.object({ pct: z.number() }).strict(), handler, preview: async () => ({ would: "x" }) } as any)
    ;(RULE_TYPES as any).max_discount_percent.checks.push("zz_gate.sens")
    registerPolicyAdapter("zz_gate.sens", async (_c, i) => ({ discount_percent: i.pct }))
    try {
      const w = world({ policies: [policy({ enforcement: "warn" })] })
      const r: any = await call(w, ai, 30, { cap: "zz_gate.sens" })
      expect(r.status).toBe("pending_approval")
      expect(w.gov.createApprovalRequests).toHaveBeenCalledWith(expect.objectContaining({ preview: expect.objectContaining({ would: "x", policy_warnings: [expect.objectContaining({ policy_id: "pol_1" })] }) }))
    } finally {
      const c = (RULE_TYPES as any).max_discount_percent.checks; c.splice(c.indexOf("zz_gate.sens"), 1)
    }
  })
})

describe("policy gate: cheap path", () => {
  it("never reads the policy store for capabilities without an adapter, or for reads", async () => {
    const w = world({ policies: [policy()] })
    await call(w, ai, 0, { cap: "zz_gate.plain", input: {} })
    await call(w, ai, 0, { cap: "zz_gate.read", input: {} })
    expect(w.reads).toBe(0)
    expect(plainHandler).toHaveBeenCalledTimes(1)
  })

  it("does exactly one policy read for a checked write, and none when the gate is switched off", async () => {
    const w = world({ policies: [] })
    await call(w, ai, 5)
    expect(w.reads).toBe(1)
  })
})

describe("policy gate: fail closed, scoped to where a policy might apply", () => {
  it("refuses an assistant when the store fails and nothing is known about the business (cold), with reason and cause", async () => {
    const w = world({ policies: [] })
    w.storeError = new Error("db down")
    const r: any = await call(w, ai, 5)
    expect(r.error.details).toMatchObject({ reason: "policy_check_unavailable", cause: "store_unavailable" })
    expect(handler).not.toHaveBeenCalled()
    expect(w.audits.find((a: any) => a.status === "denied").result_summary).toEqual({ policy_gate: { outcome: "refused_unavailable", cause: "store_unavailable" } })
  })

  it("a store outage does not block a business whose last read showed no applicable policy", async () => {
    const w = world({ policies: [] })
    expect((await call(w, ai, 5)).status).toBe("success")
    w.storeError = new Error("db down")
    expect((await call(w, ai, 5)).status).toBe("success")
    expect(w.warn).toHaveBeenCalledWith(expect.stringContaining("allowed: no applicable policy"))
  })

  it("a store outage refuses a business whose last read showed an applicable policy", async () => {
    const w = world({ policies: [policy()] })
    expect((await call(w, ai, 5)).status).toBe("success")
    w.storeError = new Error("db down")
    expect((await call(w, ai, 5)).error?.details).toMatchObject({ reason: "policy_check_unavailable" })
  })

  it("the last-known 'no policy' state expires", async () => {
    const w = world({ policies: [] })
    await call(w, ai, 5)
    w.storeError = new Error("db down")
    const now = Date.now()
    const spy = jest.spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 1000)
    try { expect((await call(w, ai, 5)).error?.details).toMatchObject({ reason: "policy_check_unavailable" }) } finally { spy.mockRestore() }
  })

  it("a policy activated after an earlier 'no policy' read is enforced at once (no caching of the read)", async () => {
    const w = world({ policies: [] })
    expect((await call(w, ai, 30)).status).toBe("success")
    w.policies = [policy()]
    expect((await call(w, ai, 30)).error?.details).toMatchObject({ reason: "policy_violation" })
  })

  it("refuses when the adapter fails after the read worked, and when an applicable policy is malformed", async () => {
    const w = world({ policies: [policy()] })
    adapterFails = true
    expect((await call(w, ai, 5)).error?.details).toMatchObject({ reason: "policy_check_unavailable", cause: "adapter_error" })
    adapterFails = false
    for (const bad of [policy({ params: { value: "abc" } }), policy({ params: {} }), policy({ rule_type: "retired_rule" })]) {
      const w2 = world({ policies: [bad] })
      expect((await call(w2, ai, 5)).error?.details).toMatchObject({ reason: "policy_check_unavailable", cause: "policy_malformed" })
    }
  })

  it("times out a hanging store or adapter (gate level) and refuses the assistant", async () => {
    const hang = new Promise(() => undefined)
    const w = world({ policies: [policy()] })
    const store = w.c.resolve(BUSINESS_MEMORY_MODULE)
    store.listBusinessPolicies = () => hang
    const ctx: any = { container: w.c, tenantId: "ten_a", actor: ai, vendorId: null, channel: "mcp", requestId: "r" }
    expect(await policyGate(ctx, "zz_gate.write", { pct: 5 }, { timeoutMs: 20 })).toEqual({ block: [], warnings: [], unavailable: "store_timeout" })
    registerPolicyAdapter("zz_gate.write", () => hang as any)
    const w2 = world({ policies: [policy()] })
    expect(await policyGate({ ...ctx, container: w2.c }, "zz_gate.write", { pct: 5 }, { timeoutMs: 20 })).toEqual({ block: [], warnings: [], unavailable: "adapter_timeout" })
    registerPolicyAdapter("zz_gate.write", async (_c, i) => { if (adapterFails) throw new Error("adapter down"); return { discount_percent: i.pct } })
  })

  it("people and approved executions are not refused by an evaluation failure", async () => {
    const w = world({ policies: [policy()] })
    w.storeError = new Error("db down")
    expect((await call(w, person, 30)).status).toBe("success")
    expect((await call(w, ai, 30, { approved: true })).status).toBe("success")
  })
})

describe("policy gate: emergency disable", () => {
  it("SEDRA_DISABLE_POLICY_GATE turns it off for the deployment (no store read) and the switch change is audited once; turning it back on is audited too", async () => {
    const w = world({ policies: [policy()] })
    process.env.SEDRA_DISABLE_POLICY_GATE = "1"
    expect((await call(w, ai, 30)).status).toBe("success")
    expect((await call(w, ai, 30)).status).toBe("success")
    expect(w.reads).toBe(0)
    expect(w.audits.filter((a: any) => a.capability === "policy.gate.global_disabled")).toHaveLength(1)
    delete process.env.SEDRA_DISABLE_POLICY_GATE
    expect((await call(w, ai, 30)).error?.details).toMatchObject({ reason: "policy_violation" })
    expect(w.audits.filter((a: any) => a.capability === "policy.gate.global_enabled")).toHaveLength(1)
  })

  it("a default-on process writes no switch audit row", async () => {
    const w = world({ policies: [] })
    await call(w, ai, 5)
    expect(w.audits.filter((a: any) => String(a.capability).startsWith("policy.gate."))).toHaveLength(0)
  })

  it("the business setting policy_gate_disabled switches the gate off for that business only", async () => {
    const w = world({ policies: [policy()], settings: { policy_gate_disabled: true } })
    expect((await call(w, ai, 30)).status).toBe("success")
    expect(w.reads).toBe(0)
    w.settings = { policy_gate_disabled: false }
    expect((await call(w, ai, 30)).error?.details).toMatchObject({ reason: "policy_violation" })
  })

  it("the switch also ends fail-closed refusals", async () => {
    const w = world({ settings: { policy_gate_disabled: true } })
    w.storeError = new Error("db down")
    expect((await call(w, ai, 5)).status).toBe("success")
  })
})

describe("policy gate: order, replay and dry run", () => {
  it("runs after the idempotency-key check: a bad key is refused with no policy read", async () => {
    const w = world({ policies: [policy()] })
    const r: any = await call(w, ai, 30, { key: "short" })
    expect(r.error.code).toBe("idempotency_key_required")
    expect(w.reads).toBe(0)
  })

  it("a stored success replays as 'replayed' even after a blocking policy appears: not re-evaluated, not re-refused, one extra audit row", async () => {
    const w = world({ policies: [] })
    const first: any = await call(w, ai, 30, { key: "replay-key-0001" })
    expect(first.status).toBe("success")
    const readsBefore = w.reads
    const auditsBefore = w.audits.length
    w.policies = [policy()]
    const again: any = await call(w, ai, 30, { key: "replay-key-0001" })
    expect(again.status).toBe("replayed")
    expect(again.ok).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(w.reads).toBe(readsBefore)
    expect(w.audits.slice(auditsBefore).map((a: any) => a.status)).toEqual(["replayed"])
  })

  it("a refused request is not stored: the same key is re-evaluated after the policy changes", async () => {
    const w = world({ policies: [policy()] })
    expect((await call(w, ai, 30, { key: "refuse-key-0001" })).ok).toBe(false)
    w.policies = []
    expect((await call(w, ai, 30, { key: "refuse-key-0001" })).status).toBe("success")
  })

  it("an approved execution that is replayed after success does not refuse or audit a refusal", async () => {
    const w = world({ policies: [policy()] })
    expect((await call(w, ai, 30, { approved: true })).status).toBe("success")
    expect((await call(w, ai, 30, { approved: true })).status).toBe("success")
    expect(w.audits.filter((a: any) => a.status === "denied")).toHaveLength(0)
  })

  it("a dry run keeps its policy feedback: refused for an assistant on a violation, a preview otherwise, no side effect", async () => {
    const w = world({ policies: [policy()] })
    const bad: any = await call(w, ai, 30, { dry: true })
    expect(bad.error.details).toMatchObject({ reason: "policy_violation" })
    const ok: any = await call(w, ai, 10, { dry: true })
    expect(ok.status).toBe("dry_run")
    const warned: any = await call(w, person, 30, { dry: true })
    expect(warned.meta.policy_warnings).toHaveLength(1)
    expect(handler).not.toHaveBeenCalled()
  })

  it("the refusal comes before any approval request", async () => {
    const w = world({ policies: [policy()] })
    const cap = getCapability("zz_gate.write")!
    const saved = cap.humanApproval
    ;(cap as any).humanApproval = true
    try {
      const r: any = await call(w, ai, 30)
      expect(r.error.details).toMatchObject({ reason: "policy_violation" })
      expect(w.gov.createApprovalRequests).not.toHaveBeenCalled()
    } finally { (cap as any).humanApproval = saved }
  })
})

describe("policy rules", () => {
  it("evaluates price rules", () => {
    const v = evaluatePolicies([policy({ rule_type: "min_price", params: { value: 2, currency_code: "bhd" } })], { prices: [{ variant_id: "v1", currency_code: "bhd", old_amount: 3, new_amount: 1.5 }] })
    expect(v).toHaveLength(1)
  })
})
