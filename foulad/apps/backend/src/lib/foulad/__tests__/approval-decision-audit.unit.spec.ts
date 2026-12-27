import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => ["sloc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, remaining: 100 }) }))
import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import "../capabilities"
import { defineCapability } from "../registry"
import { decideApproval, invoke } from "../pipeline"
import { fakeApprovalPg } from "./fake-approval-pg"
import type { Actor } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { NOT_RECORDED, audienceFor, buildSnapshot, decisionBlock, decisionBlocks, rapidDecisionFlags, requesterActorType } from "../approval-decision-audit"

/**
 * Approval decision audit (docs/contracts/approval-decision-audit.md): who decided, in what capacity, when, through which
 * channel, with data minimisation on every surface. Written at decision time; historical rows say "not_recorded".
 */
const EMAIL = "sentinel.person@leak-check.example"
const PHONE = "+97317000999"
const IP = "203.0.113.77"
const PERSON_NAME = "Olivia Sentinel"

const applied = jest.fn()
defineCapability({
  name: "zz_audit.sensitive", title: "Test", description: "Test capability: sensitive, needs a person's approval.", action: "sensitive",
  scope: "catalog:write", minRole: "manager", tenantScoped: true, humanApproval: true, mcpExempt: "unit test only",
  input: z.object({ marker: z.string() }).strict(),
  handler: async (_ctx, i) => { applied(i.marker); return { done: i.marker } },
} as any)

function container(o: { qa?: string[] } = {}) {
  const arr = (v: any): any[] => ([] as any[]).concat(v ?? [])
  const approvals: any[] = []
  const audits: any[] = []
  const gov = {
    createAuditLogs: jest.fn(async (r: any) => { const row = { id: `aud_${audits.length + 1}`, created_at: new Date(), ...r }; audits.push(row); return row }),
    listAuditLogs: jest.fn(async (f: any) => audits.filter((a) => (!f.id || arr(f.id).includes(a.id)) && (!f.tenant_id || a.tenant_id === f.tenant_id))),
    listIdempotencyRecords: jest.fn(async () => []),
    createIdempotencyRecords: jest.fn(async (r: any) => r),
    createApprovalRequests: jest.fn(async (r: any) => { const row = { id: `apr_${approvals.length + 1}`, status: "pending", created_at: new Date(), decided_by: null, decided_at: null, result: null, ...r }; approvals.push(row); return row }),
    listApprovalRequests: jest.fn(async (f: any) => approvals.filter((a) => (!f.id || arr(f.id).includes(a.id)) && (!f.tenant_id || arr(f.tenant_id).includes(a.tenant_id)) && (!f.status || a.status === f.status)).map((a) => ({ ...a }))),
    updateApprovalRequests: jest.fn(async (u: any) => Object.assign(approvals.find((a) => a.id === u.id), u)),
  }
  const approvalPg = fakeApprovalPg(() => approvals)
  const pg = {
    raw: async (sql: string, args: any[] = []) => {
      if (sql.includes("from foulad_tenant t") && !sql.includes("qa_tenant")) return { rows: [] } // no test businesses (qa-visibility TEST_TENANTS_SQL)
      if (sql.includes("qa_tenant")) {
        // qaApprovalIdSet / qaAuditIdSet / auditIdsByTest: the test marker is decided by the ids in o.qa.
        const qa = new Set(o.qa ?? [])
        if (sql.includes("from foulad_approval_request")) return { rows: args.filter((x) => qa.has(x)).map((id) => ({ id })) }
        if (sql.includes("from foulad_audit_log") && sql.includes("select a.id from foulad_audit_log a where a.id in")) return { rows: args.filter((x) => qa.has(x)).map((id) => ({ id })) }
        const wantTest = !/and not \(/.test(sql)
        return { rows: audits.filter((a) => qa.has(a.id) === wantTest).map((a) => ({ id: a.id })) }
      }
      if (sql.includes("from foulad_audit_log") && sql.includes("result_summary->>'approval_id' in")) {
        return { rows: audits.filter((a) => a.capability === "approvals.decide" && args.includes(a.result_summary?.approval_id)).map((a) => ({ result_summary: a.result_summary })) }
      }
      return approvalPg.raw(sql, args)
    },
  }
  const users = [
    // Everything a person record could leak: the views must show none of it.
    { id: "user_owner", first_name: "Olivia", last_name: "Sentinel", email: EMAIL, metadata: { phone: PHONE, ip: IP } },
    { id: "user_mgr", first_name: "Manny", last_name: "Manager", email: "m@leak-check.example" },
    { id: "user_staff", first_name: "Stella", last_name: "Staffer", email: "s@leak-check.example" },
  ]
  // Current members of ten_a (the platform staff user holds no seat).
  const seats = [{ tenant_id: "ten_a", actor_id: "user_owner", actor_type: "user", role: "owner" }, { tenant_id: "ten_a", actor_id: "user_mgr", actor_type: "user", role: "manager" }]
  const tenants = {
    listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }],
    retrieveTenant: async (id: string) => ({ id, settings: {} }),
    listApiClients: async (f: any) => (f.id === "apic_1" || arr(f.id).includes("apic_1") ? [{ id: "apic_1", name: "Acme Bot", status: "active", scopes: { scopes: ["catalog:write"] } }] : []),
    listTenantMembers: async (f: any) => (f.actor_type === "user" ? seats.filter((m) => arr(f.tenant_id).includes(m.tenant_id) && arr(f.actor_id).includes(m.actor_id)) : f.actor_id === "apic_1" ? [{ tenant_id: "ten_a", role: "manager", actor_type: "api_client", actor_id: "apic_1" }] : []),
  }
  const userModule = { listUsers: jest.fn(async (f: any) => users.filter((u) => arr(f.id).includes(u.id)).map(({ id, first_name, last_name }) => ({ id, first_name, last_name }))) }
  const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: NO_PLANS, [Modules.USER]: userModule, [Modules.EVENT_BUS]: { emit: async () => undefined }, __pg_connection__: pg, logger: { error: () => undefined } } as any)[k]) }
  return { c, approvals, audits, gov }
}

const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["catalog:write"], platformAdmin: false, memberships: { ten_a: "manager" } }
const owner: Actor = { type: "user", id: "user_owner", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
const manager: Actor = { type: "user", id: "user_mgr", scopes: "*", platformAdmin: false, memberships: { ten_a: "manager" } }
const staff: Actor = { type: "user", id: "user_staff", scopes: "*", platformAdmin: true, platformRole: true, memberships: {} } as any
const viewer: Actor = { type: "user", id: "user_view", scopes: "*", platformAdmin: false, memberships: { ten_a: "viewer" } }
const vendorSeat: Actor = { type: "user", id: "user_vend", scopes: "*", platformAdmin: false, memberships: { ten_a: "viewer" }, vendorScopes: { ten_a: "vend_1" } }
let n = 0
const propose = (c: any, actor: Actor = ai) => invoke(c, actor, { capability: "zz_audit.sensitive", tenant: "ten_a", input: { marker: "m1" }, idempotency_key: `aud-key-${++n}` }, { channel: actor.type === "user" ? "app" : "mcp" })
const decideRow = (audits: any[]) => audits.filter((a) => a.capability === "approvals.decide")

beforeEach(() => applied.mockClear())

describe("what is recorded at decision time", () => {
  it("approve by an owner: id, actor type, role at decision time, channel, requester, payload hash, timestamps", async () => {
    const { c, audits, approvals } = container()
    const p = await propose(c)
    const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
    expect(d.status).toBe("executed")
    const rows = decideRow(audits)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor_type: "user", actor_id: "user_owner", tenant_id: "ten_a", channel: "app", status: "success" })
    expect(rows[0].result_summary).toMatchObject({
      approval_id: p.approval_id, decision: "approve",
      decision_audit: { v: 1, decision: "approve", decided_by: { id: "user_owner", type: "owner", role: "owner" }, source: "app", requested_by: { id: "apic_1", type: "ai_assistant" }, decided_by_requester: false, revision: null },
    })
    expect(rows[0].result_summary.decision_audit.payload_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[0].result_summary.decision_audit.decided_at).toBe(new Date(approvals[0].decided_at).toISOString())
    expect(typeof approvals[0].result.executed_at).toBe("string")
    // The executed run links back to the approval (additive key in the audit row's result summary).
    expect(audits.some((a) => a.capability === "zz_audit.sensitive" && a.status === "success" && a.result_summary?.approval_id === p.approval_id)).toBe(true)
  })

  it("the web admin route records source web; a manager is a member with role manager", async () => {
    const { c, audits } = container()
    const p = await propose(c)
    await decideApproval(c, manager, p.approval_id!, "approve", undefined, "web")
    expect(decideRow(audits)[0]).toMatchObject({ channel: "web", result_summary: { decision_audit: { source: "web", decided_by: { id: "user_mgr", type: "member", role: "manager" } } } })
  })

  it("reject and request_changes are recorded too", async () => {
    const { c, audits } = container()
    const a = await propose(c)
    await decideApproval(c, owner, a.approval_id!, "reject", "no")
    const b = await propose(c)
    await decideApproval(c, owner, b.approval_id!, "request_changes", "lower it")
    expect(decideRow(audits).map((r) => r.result_summary.decision)).toEqual(["reject", "request_changes"])
  })

  it("a platform administrator without a seat is platform_staff; a QA session is qa_test with the .qa channel marker", () => {
    const apr = { id: "apr_1", tenant_id: "ten_a", requested_by_type: "api_client", requested_by_id: "apic_1", input: { x: 1 }, preview: { revision: 2 } }
    const staff: Actor = { type: "user", id: "user_staff", scopes: "*", platformAdmin: true, platformRole: true, memberships: {} }
    expect(buildSnapshot(apr, staff, "approve", new Date(), "web").decided_by).toMatchObject({ type: "platform_staff", role: "platform_admin" })
    const qa: Actor = { ...owner, qaSession: true }
    expect(buildSnapshot(apr, qa, "approve", new Date(), "app").decided_by.type).toBe("qa_test")
    expect(buildSnapshot(apr, owner, "approve", new Date(), "app").revision).toBe(2)
  })

  it("a QA session's decision row carries the .qa channel suffix the reports filter on", async () => {
    const { c, audits } = container()
    const p = await propose(c)
    await decideApproval(c, { ...owner, qaSession: true }, p.approval_id!, "approve")
    expect(decideRow(audits)[0].channel).toBe("app.qa")
  })

  it("requester types: assistant, QA, act-as, system, native AI, person", () => {
    expect([["api_client", "x"], ["user.qa", "u"], ["user.test", "u"], ["user.act_as", "u"], ["system", "sedra_workforce:t:ali"], ["system", "sedra_ai"], ["user", "u"], ["weird", "u"]].map(([t, i]) => requesterActorType(t, i)))
      .toEqual(["ai_assistant", "qa_test", "qa_test", "platform_staff", "system", "ai_assistant", "person", "unknown"])
  })
})

describe("an AI identity can never decide, and self-approval is visible", () => {
  it("an API client with a manager seat is refused and nothing is recorded or run", async () => {
    const { c, audits, approvals } = container()
    const p = await propose(c)
    await expect(decideApproval(c, ai, p.approval_id!, "approve")).rejects.toMatchObject({ code: "forbidden" })
    await expect(decideApproval(c, { ...ai, platformAdmin: true }, p.approval_id!, "reject")).rejects.toMatchObject({ code: "forbidden" })
    expect(approvals[0]).toMatchObject({ status: "pending", decided_by: null })
    expect(decideRow(audits)).toHaveLength(0)
    expect(applied).not.toHaveBeenCalled()
  })

  it("system and device identities are refused as well", async () => {
    const { c, audits } = container()
    const p = await propose(c)
    for (const type of ["system", "device"] as const) {
      await expect(decideApproval(c, { type, id: "sedra_ai", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }, p.approval_id!, "approve")).rejects.toMatchObject({ code: "forbidden" })
    }
    expect(decideRow(audits)).toHaveLength(0)
  })

  it("the snapshot records when the decision-maker is the requester (what the code does with that is a policy matter, see PR findings)", () => {
    const apr = { id: "apr_1", tenant_id: "ten_a", requested_by_type: "user", requested_by_id: "user_owner", input: {} }
    expect(buildSnapshot(apr, owner, "approve", new Date(), "app")).toMatchObject({ decided_by_requester: true, requested_by: { id: "user_owner", type: "person" } })
    expect(buildSnapshot(apr, manager, "approve", new Date(), "app").decided_by_requester).toBe(false)
    expect(buildSnapshot({ ...apr, requested_by_type: "api_client", requested_by_id: "user_owner" }, owner, "approve", new Date(), "app").decided_by_requester).toBe(false)
  })
})

describe("the decision block", () => {
  const labels = { people: new Map([["user_owner", PERSON_NAME]]), clients: new Map([["apic_1", "Acme Bot"]]) }

  it("shows a label and the opaque id to people, and only the generic label to assistants", async () => {
    const { c, approvals } = container()
    const p = await propose(c)
    await decideApproval(c, owner, p.approval_id!, "approve")
    const person = (await decisionBlocks(c, approvals, "person")).get(p.approval_id!)!
    const assistant = (await decisionBlocks(c, approvals, "assistant")).get(p.approval_id!)!
    expect(person).toMatchObject({ recorded: true, decision: "approve", decided_by: { id: "user_owner", label: PERSON_NAME, type: "owner", role: "owner" }, source: "app", requested_by: { id: "apic_1", label: "Acme Bot", type: "ai_assistant" }, decided_by_requester: false, is_test: false })
    expect(person.decided_at).toEqual(expect.any(String))
    expect(person.executed_at).toEqual(expect.any(String))
    expect(person.requested_at).toEqual(expect.any(String))
    expect(assistant.decided_by).toMatchObject({ id: "user_owner", label: "Business owner" })
    expect(assistant.requested_by).toMatchObject({ id: "apic_1", label: "AI assistant" })
    expect(JSON.stringify(assistant)).not.toContain(PERSON_NAME)
    expect(JSON.stringify(assistant)).not.toContain("Acme Bot")
  })

  it("never carries an email, phone, IP or device id, whatever the person record holds", async () => {
    const { c, approvals } = container()
    const p = await propose(c)
    await decideApproval(c, owner, p.approval_id!, "approve")
    for (const audience of ["person", "assistant", "platform"] as const) {
      const body = JSON.stringify([...(await decisionBlocks(c, approvals, audience)).values()])
      for (const s of [EMAIL, PHONE, IP, "leak-check"]) expect(body).not.toContain(s)
      expect(Object.keys(JSON.parse(body)[0].decided_by).sort()).toEqual(["id", "label", "role", "type"])
    }
  })

  it("historical rows (decided before this was recorded) say not_recorded in the new fields and keep the old columns", () => {
    const row = { id: "apr_old", status: "executed", decided_by: "user_owner", decided_at: new Date("2026-12-01T10:00:00Z"), created_at: new Date("2026-12-01T09:59:00Z"), requested_by_type: "api_client", requested_by_id: "apic_1", result: { execution: "completed" } }
    const b: any = decisionBlock(row, undefined, labels, "person", false)
    expect(b).toMatchObject({ recorded: false, decision: NOT_RECORDED, source: NOT_RECORDED, payload_hash: NOT_RECORDED, executed_at: NOT_RECORDED, decided_by_requester: NOT_RECORDED, decided_by: { id: "user_owner", type: NOT_RECORDED, role: NOT_RECORDED } })
    expect(b.decided_at).toBe("2026-12-01T10:00:00.000Z")
  })

  it("a snapshot that no longer matches the approval row (a released claim decided by someone else) is not used", () => {
    const snap = { v: 1, approval_id: "apr_1", decision: "approve", decided_by: { id: "user_owner", type: "owner", role: "owner" }, decided_at: "2026-12-20T10:00:00.000Z", source: "app", requested_by: { id: "apic_1", type: "ai_assistant" }, decided_by_requester: false, payload_hash: "h".repeat(64), revision: null } as any
    const row = { id: "apr_1", status: "approved", decided_by: "user_mgr", decided_at: new Date("2026-12-20T10:05:00Z"), created_at: new Date("2026-12-20T09:00:00Z"), requested_by_type: "api_client", requested_by_id: "apic_1" }
    expect(decisionBlock(row, snap, labels, "person", false)).toMatchObject({ recorded: false, decided_by: { id: "user_mgr", type: NOT_RECORDED } })
    expect(decisionBlock({ ...row, decided_by: "user_owner", decided_at: new Date("2026-12-20T10:00:00.400Z") }, snap, labels, "person", false)).toMatchObject({ recorded: true, decided_by: { id: "user_owner", type: "owner" } })
    // A claim released back to pending shows no decision at all, whatever snapshot exists.
    expect(decisionBlock({ ...row, status: "pending", decided_by: null, decided_at: null }, snap, labels, "person", false)).toMatchObject({ recorded: false, decided_by: null, decision: null })
  })

  it("assistants never receive the payload hash, only that the decision is bound to one", () => {
    const snap = { v: 1, approval_id: "apr_1", decision: "approve", decided_by: { id: "user_owner", type: "owner", role: "owner" }, decided_at: "2026-12-20T10:00:00.000Z", source: "app", requested_by: { id: "apic_1", type: "ai_assistant" }, decided_by_requester: false, payload_hash: "h".repeat(64), revision: null } as any
    const row = { id: "apr_1", status: "executed", decided_by: "user_owner", decided_at: new Date("2026-12-20T10:00:00Z"), created_at: new Date("2026-12-20T09:00:00Z"), requested_by_type: "api_client", requested_by_id: "apic_1", result: { executed_at: "2026-12-20T10:00:01.000Z" } }
    expect(decisionBlock(row, snap, labels, "assistant", false)).toMatchObject({ payload_hash: null, has_payload_hash: true })
    expect(JSON.stringify(decisionBlock(row, snap, labels, "assistant", false))).not.toContain("hhhh")
    expect(decisionBlock(row, snap, labels, "person", false).payload_hash).toBe("h".repeat(64))
  })

  it("a withdrawn superseded revision is the system's outcome", () => {
    const row = { id: "a", status: "rejected", decided_by: null, decided_at: null, created_at: new Date(), requested_by_type: "api_client", requested_by_id: "apic_1", result: { decision: "superseded_revision" } }
    expect(decisionBlock(row, undefined, labels, "person", false)).toMatchObject({ decision: "superseded_revision", decided_by: { type: "system", label: "Withdrawn automatically" } })
  })

  it("pending shows nothing decided; expired is the system's outcome, not a person's", () => {
    const base = { created_at: new Date(), requested_by_type: "api_client", requested_by_id: "apic_1", decided_by: null, decided_at: null }
    expect(decisionBlock({ ...base, id: "a", status: "pending" }, undefined, labels, "person", false)).toMatchObject({ decided_by: null, decision: null, source: null, executed_at: null })
    expect(decisionBlock({ ...base, id: "b", status: "expired" }, undefined, labels, "person", false)).toMatchObject({ decision: "expired", decided_by: { type: "system", id: null, label: "Expired automatically" } })
  })

  it("marks test activity: by the approval's QA flag or a QA decision-maker", async () => {
    const { c, approvals } = container({ qa: ["apr_1"] })
    const p = await propose(c)
    await decideApproval(c, owner, p.approval_id!, "approve")
    expect((await decisionBlocks(c, approvals, "person")).get("apr_1")!.is_test).toBe(true)
    const { c: c2, approvals: a2 } = container()
    const p2 = await propose(c2)
    await decideApproval(c2, { ...owner, qaSession: true }, p2.approval_id!, "approve")
    expect((await decisionBlocks(c2, a2, "person")).get("apr_1")!.is_test).toBe(true)
  })
})

describe("surfaces: approvals.list, operations.audit_log, operations.activity", () => {
  const invokeAs = (c: any, actor: Actor, capability: string, input: any = {}) => invoke(c, actor, { capability, tenant: "ten_a", input }, { channel: actor.type === "user" ? "app" : "mcp" })
  const ownerSeen: Actor = { ...owner }
  const aiManager: Actor = { ...ai, scopes: ["catalog:write", "operations:read"] }

  async function decided() {
    const k = container()
    const p = await propose(k.c)
    await decideApproval(k.c, owner, p.approval_id!, "approve")
    return { ...k, id: p.approval_id! }
  }

  it("approvals.list: the decision block for a person and the minimised block for MCP; nothing personal in either raw body", async () => {
    const { c, id } = await decided()
    const person: any = await invokeAs(c, ownerSeen, "approvals.list", { status: "executed" })
    const mcp: any = await invokeAs(c, aiManager, "approvals.list", { status: "executed" })
    expect(person.data[0].id).toBe(id)
    expect(person.data[0].decision).toMatchObject({ recorded: true, decided_by: { id: "user_owner", label: PERSON_NAME, type: "owner", role: "owner" }, source: "app", requested_by: { type: "ai_assistant" } })
    expect(mcp.data[0].decision).toMatchObject({ recorded: true, decided_by: { id: "user_owner", label: "Business owner", type: "owner", role: "owner" }, source: "app" })
    expect(mcp.data[0].decision.decided_at).toEqual(expect.any(String))
    expect(mcp.data[0].is_test).toBe(false)
    const raw = JSON.stringify(mcp)
    for (const s of [EMAIL, PHONE, IP, PERSON_NAME, "leak-check"]) expect(raw).not.toContain(s)
    const rawPerson = JSON.stringify(person)
    for (const s of [EMAIL, PHONE, IP, "leak-check"]) expect(rawPerson).not.toContain(s)
  })

  it("operations.audit_log: approval-gated rows carry the block, every row the test marker, is_test filters and omitting it changes nothing", async () => {
    const { c, gov } = await decided()
    const all: any = await invokeAs(c, ownerSeen, "operations.audit_log")
    expect(all.ok).toBe(true)
    const withApproval = all.data.filter((r: any) => r.approval)
    expect(withApproval.length).toBeGreaterThanOrEqual(2) // the pending_approval row, the decision row and the executed run
    expect(withApproval[0].approval.decided_by).toMatchObject({ id: "user_owner", type: "owner" })
    expect(all.data.every((r: any) => r.is_test === false)).toBe(true)
    // Filter: nothing is QA here; every row is production.
    const prod: any = await invokeAs(c, ownerSeen, "operations.audit_log", { is_test: false })
    // (the read itself is audited, so the later call also lists the earlier read)
    expect(prod.data.map((r: any) => r.id)).toEqual(expect.arrayContaining(all.data.map((r: any) => r.id)))
    const test: any = await invokeAs(c, ownerSeen, "operations.audit_log", { is_test: true })
    expect(test.data).toEqual([])
    // Omitting the filter equals the former behaviour: the same rows, in the same order, with the old keys intact.
    for (const k of ["id", "at", "capability", "action", "status", "actor", "channel", "duration_ms", "error", "approval_id"]) expect(all.data[0]).toHaveProperty(k)
    expect(gov.listAuditLogs).toHaveBeenCalledWith({ tenant_id: "ten_a" }, { take: 50, order: { created_at: "DESC" } })
  })

  it("operations.audit_log on MCP: the minimised label only, no personal data in the raw body", async () => {
    const { c } = await decided()
    const reader: Actor = { ...ai, scopes: ["catalog:write", "operations:read"] }
    const mcp: any = await invokeAs(c, reader, "operations.audit_log")
    expect(mcp.ok).toBe(true)
    const withApproval = mcp.data.find((r: any) => r.approval?.decided_by?.id === "user_owner")
    expect(withApproval.approval.decided_by).toMatchObject({ id: "user_owner", label: "Business owner", type: "owner", role: "owner" })
    const raw = JSON.stringify(mcp)
    for (const s of [EMAIL, PHONE, IP, PERSON_NAME, "leak-check"]) expect(raw).not.toContain(s)
  })

  it("operations.audit_log is_test=true returns only rows the report rule flags", async () => {
    const k = container({ qa: [] })
    const p = await propose(k.c)
    await decideApproval(k.c, owner, p.approval_id!, "approve")
    const qaIds = k.audits.filter((a) => a.capability === "approvals.decide").map((a) => a.id)
    const k2 = container({ qa: qaIds })
    k2.audits.push(...k.audits)
    k2.approvals.push(...k.approvals)
    const t: any = await invokeAs(k2.c, ownerSeen, "operations.audit_log", { is_test: true })
    expect(t.data.map((r: any) => r.id)).toEqual(qaIds)
    expect(t.data.every((r: any) => r.is_test === true)).toBe(true)
    const prod: any = await invokeAs(k2.c, ownerSeen, "operations.audit_log", { is_test: false })
    expect(prod.data.every((r: any) => r.is_test === false)).toBe(true)
    expect(prod.data.some((r: any) => qaIds.includes(r.id))).toBe(false)
  })
})

describe("rapid-decision review (read-only, computed from timestamps already fetched)", () => {
  const t0 = new Date("2026-12-20T10:00:00Z").getTime()
  const row = (i: number, by: string, afterMs: number, decidedOffsetMs: number) => ({ id: `r${i}`, decided_by: by, created_at: new Date(t0 + decidedOffsetMs - afterMs), decided_at: new Date(t0 + decidedOffsetMs) })
  it("flags a decision-maker with at least 5 approvals decided within 30 seconds of creation in one hour", () => {
    const rows = [...Array.from({ length: 5 }, (_, i) => row(i, "u1", 5_000, i * 60_000)), row(9, "u2", 5_000, 0), row(10, "u1", 600_000, 0)]
    const f = rapidDecisionFlags(rows)
    expect(f.get("r0")).toEqual({ rapid: true, rapid_in_hour: 5 })
    expect(f.get("r9")).toEqual({ rapid: false, rapid_in_hour: 1 })
    expect(f.get("r10")).toEqual({ rapid: false, rapid_in_hour: 0 })
  })
})

describe("who sees names (viewers and vendor seats see a role label, platform staff are always masked from merchants)", () => {
  const STAFF_NAME = "Stella Staffer"
  const sees = (body: unknown, ...names: string[]) => names.map((x) => JSON.stringify(body).includes(x))

  async function decidedBy(actor: Actor) {
    const k = container()
    const p = await propose(k.c)
    await decideApproval(k.c, actor, p.approval_id!, "approve")
    return k
  }

  it("audienceFor: assistants, platform staff, owners and managers, viewers and vendor seats", () => {
    expect(audienceFor(ai, "ten_a")).toBe("assistant")
    expect(audienceFor(staff, "ten_a")).toBe("platform")
    expect(audienceFor(owner, "ten_a")).toBe("person")
    expect(audienceFor(manager, "ten_a")).toBe("person")
    expect(audienceFor(viewer, "ten_a")).toBe("limited")
    expect(audienceFor(vendorSeat, "ten_a")).toBe("limited")
    expect(audienceFor({ ...manager, vendorScopes: { ten_a: "vend_1" } }, "ten_a")).toBe("limited")
  })

  it("a limited audience gets decision, time and a role label, never the decider's name", async () => {
    const { c, approvals } = await decidedBy(owner)
    const b: any = (await decisionBlocks(c, approvals, "limited")).get("apr_1")
    expect(b).toMatchObject({ recorded: true, decision: "approve", decided_by: { id: "user_owner", label: "owner", type: "owner", role: "owner" } })
    expect(b.decided_at).toEqual(expect.any(String))
    expect(sees(b, PERSON_NAME, "Olivia", "Sentinel")).toEqual([false, false, false])
    const m: any = (await decisionBlocks(...(await decidedByArgs(manager)), "limited")).get("apr_1")
    expect(m.decided_by).toMatchObject({ label: "manager", role: "manager" })
    expect(sees(m, "Manny")).toEqual([false])
  })
  const decidedByArgs = async (a: Actor) => { const k = await decidedBy(a); return [k.c, k.approvals] as const }

  it("an owner sees the name of a member's decision; a manager too", async () => {
    for (const a of [owner, manager]) {
      const { c, approvals } = await decidedBy(a)
      const b: any = (await decisionBlocks(c, approvals, "person")).get("apr_1")
      expect(b.decided_by.label).toBe(a === owner ? PERSON_NAME : "Manny Manager")
    }
  })

  it("platform staff are masked from merchants and vendors (label Sedra support, no name, no id) and named for platform staff", async () => {
    // The pipeline refuses a staff decision in a merchant context today, so the stored shape is built directly (snapshot + approval row).
    const { c, approvals, audits } = container()
    const apr = { id: "apr_1", tenant_id: "ten_a", status: "executed", created_at: new Date(), requested_by_type: "api_client", requested_by_id: "apic_1", input: {}, result: {} }
    const at = new Date()
    approvals.push({ ...apr, decided_by: "user_staff", decided_at: at })
    audits.push({ id: "aud_x", created_at: at, tenant_id: "ten_a", capability: "approvals.decide", result_summary: { approval_id: "apr_1", decision: "approve", decision_audit: buildSnapshot(apr, staff, "approve", at, "web") } })
    for (const audience of ["person", "limited", "assistant"] as const) {
      const b: any = (await decisionBlocks(c, approvals, audience)).get("apr_1")
      expect(b.decided_by).toMatchObject({ id: null, label: "Sedra support", type: "platform_staff" })
      expect(JSON.stringify(b)).not.toContain(STAFF_NAME)
      expect(JSON.stringify(b)).not.toContain("user_staff")
    }
    const p: any = (await decisionBlocks(c, approvals, "platform")).get("apr_1")
    expect(p.decided_by).toMatchObject({ id: "user_staff", label: STAFF_NAME, type: "platform_staff" })
  })

  it("a decision recorded before the snapshot existed is named only for a current member of the business, to owners and managers", async () => {
    const { c, approvals } = container()
    const row = { id: "apr_old", tenant_id: "ten_a", status: "executed", decided_by: "user_staff", decided_at: new Date(), created_at: new Date(), requested_by_type: "api_client", requested_by_id: "apic_1", result: {} }
    approvals.push(row, { ...row, id: "apr_old2", decided_by: "user_owner" })
    const person = await decisionBlocks(c, approvals, "person")
    expect(person.get("apr_old")!.decided_by).toMatchObject({ label: "Decision-maker" })
    expect(person.get("apr_old2")!.decided_by).toMatchObject({ label: PERSON_NAME })
    const limited = await decisionBlocks(c, approvals, "limited")
    expect(JSON.stringify([...limited.values()])).not.toMatch(/Olivia|Stella/)
  })

  it("a platform staff requester (act-as) is masked from merchants, and a non-member requester is not named to owners", async () => {
    const { c, approvals } = container()
    approvals.push({ id: "apr_r", tenant_id: "ten_a", status: "pending", decided_by: null, decided_at: null, created_at: new Date(), requested_by_type: "user.act_as", requested_by_id: "user_staff" })
    approvals.push({ id: "apr_r2", tenant_id: "ten_a", status: "pending", decided_by: null, decided_at: null, created_at: new Date(), requested_by_type: "user", requested_by_id: "user_staff" })
    const person = await decisionBlocks(c, approvals, "person")
    expect(person.get("apr_r")!.requested_by).toMatchObject({ id: null, label: "Sedra support", type: "platform_staff" })
    expect(person.get("apr_r2")!.requested_by.label).not.toBe(STAFF_NAME)
    expect(sees([...person.values()], STAFF_NAME)).toEqual([false])
  })

  async function surfaces(as: Actor, caps: string[]) {
    const { c } = await decidedBy(owner)
    const out: Record<string, any> = {}
    for (const capability of caps) out[capability] = await invoke(c, as, { capability, tenant: "ten_a", input: capability === "approvals.list" ? { status: "executed" } : {} }, { channel: "app" })
    return out
  }
  const vendorManager: Actor = { ...manager, id: "user_vm", vendorScopes: { ten_a: "vend_1" } }

  it("approvals.list: a viewer and a vendor-seat user see a role label and no name; an owner sees the name", async () => {
    for (const a of [viewer, vendorManager]) {
      const r = await surfaces(a, ["approvals.list"])
      expect([r["approvals.list"].ok, r["approvals.list"].error]).toEqual([true, undefined])
      expect(r["approvals.list"].data[0].decision.decided_by).toMatchObject({ label: "owner", role: "owner" })
      expect(sees(r, "Olivia", "Sentinel")).toEqual([false, false])
    }
    expect((await surfaces(owner, ["approvals.list"]))["approvals.list"].data[0].decision.decided_by.label).toBe(PERSON_NAME)
  })

  it("operations.audit_log: closed to viewers and vendor seats (whatever it returned would carry no name); an owner sees the name", async () => {
    for (const a of [viewer, vendorManager]) {
      const r = await surfaces(a, ["operations.audit_log"])
      expect(sees(r, "Olivia", "Sentinel")).toEqual([false, false])
    }
    const o = await surfaces(owner, ["operations.audit_log"])
    expect(o["operations.audit_log"].data.find((x: any) => x.approval)?.approval.decided_by.label).toBe(PERSON_NAME)
  })
})
