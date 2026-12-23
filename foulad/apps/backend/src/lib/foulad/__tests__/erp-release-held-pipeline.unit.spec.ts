// Synthetic data only. Runs accounting.release_held through the real pipeline (invoke -> approval request -> decideApproval -> invoke with the
// approved execution) against in-memory fakes: nothing calls the ERP, a database or any provider, and no flag is changed.
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => ["sloc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true, remaining: 99 }) }))   // the tests make many calls as one actor
import fs from "node:fs"
import path from "node:path"
import { Modules } from "@medusajs/framework/utils"
import { decideApproval, invoke } from "../pipeline"
import { getCapability } from "../capabilities"
import type { Actor } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { ERP_MODULE } from "../../../modules/erp"
import { fakeApprovalPg } from "./fake-approval-pg"
import { NO_PLANS } from "./plan-fakes"

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "erp-contract-events.json"), "utf8"))
const HOLD = "erp_not_deployed"   // standalone refund holds (#386): the releasable family besides inventory
const inv = { ...fx["payment.refunded"], event_id: "ref_syn_1:refunded" }
const cap = { ...fx["payment.refunded"], event_id: "ref_syn_2:refunded" }

function world(tenantId = "ten_a") {
  const approvals: any[] = []
  const rows: any[] = [
    { id: "erpo_1", deleted_at: null, tenant_id: tenantId, event_id: cap.event_id, type: cap.type, payload: cap, status: "held", last_error_reason: HOLD, depends_on: [inv.event_id], meta: { held_reason: HOLD }, created_at: new Date(2026, 11, 1, 0, 2) },
    { id: "erpo_2", deleted_at: null, tenant_id: tenantId, event_id: inv.event_id, type: inv.type, payload: inv, status: "held", last_error_reason: HOLD, depends_on: [], meta: { held_reason: HOLD }, created_at: new Date(2026, 11, 1, 0, 1) },
    { id: "erpo_3", deleted_at: null, tenant_id: "ten_b", event_id: "ref_syn_9:refunded", type: cap.type, payload: { ...cap, event_id: "ref_syn_9:refunded" }, status: "held", last_error_reason: HOLD, depends_on: [], meta: { held_reason: HOLD }, created_at: new Date(2026, 11, 1, 0, 3) },
  ]
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const gov = {
    createAuditLogs: jest.fn(async (r: any) => ({ id: `aud_${Math.random()}`, ...r })),
    listIdempotencyRecords: jest.fn(async () => []),
    createIdempotencyRecords: jest.fn(async (r: any) => r),
    createApprovalRequests: jest.fn(async (r: any) => { const row = { id: `apr_${approvals.length + 1}`, status: "pending", ...r }; approvals.push(row); return row }),
    listApprovalRequests: jest.fn(async (f: any) => approvals.filter((a) => a.id === f.id).map((a) => ({ ...a }))),
    updateApprovalRequests: jest.fn(async (u: any) => Object.assign(approvals.find((a) => a.id === u.id), u)),
  }
  const tenants = {
    listTenants: async () => [{ id: tenantId, handle: "shop", status: "active", settings: {} }],
    retrieveTenant: async (id: string) => ({ id, settings: {} }),
    listApiClients: async () => [],
    listTenantMembers: async () => [],
    listPlatformAdmins: async (f: any) => (f.user_id === "user_platform" ? [{ user_id: f.user_id }] : []),
  }
  const erp = {
    listErpBusinesses: async () => [{ id: "erpb_1", tenant_id: tenantId, state: "ready" }],
    listErpOutboxEvents: async (f: any, o: any) => rows.filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at).slice(o?.skip ?? 0, (o?.skip ?? 0) + (o?.take ?? 1000)),
  }
  const approvalPg = fakeApprovalPg(() => approvals)
  const sqls: string[] = []
  const outboxRaw = async (sql: string, args: any[] = []) => {
    sqls.push(sql)
    if (/for update/.test(sql)) return { rows: [] }
    const [now, , meta, id, tenant, reason, type, payload] = args
    const r = rows.find((x) => x.id === id && x.tenant_id === tenant && x.status === "held" && x.last_error_reason === reason && x.type === type && JSON.stringify(x.payload) === payload)
    if (!r) return { rows: [] }
    Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: new Date(Math.max(+new Date(r.next_attempt_at ?? now), +now)), last_error_reason: null, meta: JSON.parse(meta) })   // payload is never written
    return { rows: [{ event_id: r.event_id }] }
  }
  let chain: Promise<unknown> = Promise.resolve()
  const pg = {
    raw: async (sql: string, args: any[] = []) => (sql.includes("foulad_erp_outbox") ? outboxRaw(sql, args) : approvalPg.raw(sql, args)),
    transaction: (fn: any) => { const run = chain.then(() => fn({ raw: outboxRaw })); chain = run.catch(() => undefined); return run },
  }
  const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, [ERP_MODULE]: erp, foulad_business: NO_PLANS, [Modules.EVENT_BUS]: { emit: async () => undefined }, __pg_connection__: pg, logger: { error: () => undefined, warn: () => undefined } } as any)[k]) }
  return { c, rows, approvals, sqls }
}

const platform: Actor = { type: "user", id: "user_platform", scopes: "*", platformAdmin: true, memberships: {} }
const owner: Actor = { type: "user", id: "user_owner", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["platform:write"], platformAdmin: true, memberships: { ten_a: "owner" } }
let n = 0
const ALLOW = "erp_not_deployed:payment.refunded"
const propose = (c: any, actor: Actor, channel: any = "rest", tenant: string = "ten_a", input: any = { reasons: [HOLD] }, dry = false) =>
  invoke(c, actor, { capability: "accounting.release_held", tenant, input, dry_run: dry, idempotency_key: `rel-key-${++n}` }, { channel })
/** Step 1 (dry run) then the request bound to what it returned: what a person approves. */
const previewThenPropose = async (c: any, actor: Actor = platform) => {
  const d: any = await propose(c, actor, "rest", "ten_a", { reasons: [HOLD] }, true)
  if (!d.data) throw new Error(JSON.stringify(d))
  return { d, p: await propose(c, actor, "rest", "ten_a", { reasons: [HOLD], event_ids: d.data.preview.event_ids, digest: d.data.preview.digest }) }
}

describe("accounting.release_held through the real pipeline (synthetic)", () => {
  const keep = { sync: process.env.SEDRA_DISABLE_ERP_SYNC, allow: process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST, refund: process.env.SEDRA_ERP_STANDALONE_REFUND }
  beforeEach(() => { process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = ALLOW; process.env.SEDRA_ERP_STANDALONE_REFUND = "1" })
  afterEach(() => {
    for (const [k, v] of [["SEDRA_DISABLE_ERP_SYNC", keep.sync], ["SEDRA_ERP_RELEASE_HELD_ALLOWLIST", keep.allow], ["SEDRA_ERP_STANDALONE_REFUND", keep.refund]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })

  it("is registered platform-only, tenant-scoped, sensitive, behind erp_sync", () => {
    expect(getCapability("accounting.release_held")).toMatchObject({ platformOnly: true, tenantScoped: true, action: "sensitive", feature: "erp_sync", scope: "platform:write" })
  })

  it("with the allowlist unset every call is refused in the preview: no approval is created, nothing is released", async () => {
    delete process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST
    const { c, rows, approvals } = world()
    expect(await propose(c, platform, "rest", "ten_a", { reasons: [HOLD] }, true)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
    expect(await propose(c, platform)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
    expect(approvals).toHaveLength(0)
    expect(rows.every((r) => r.status === "held")).toBe(true)
  })

  it("a platform administrator's dry run lists the exact ids and digest; the bound request becomes a pending approval and releases nothing by asking", async () => {
    const { c, rows, approvals } = world()
    const { d, p } = await previewThenPropose(c)
    expect(d.data.preview).toMatchObject({ dry_run: true, mode: "discover", released: 2, event_ids: [inv.event_id, cap.event_id] })
    expect(p).toMatchObject({ ok: true, status: "pending_approval" })
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ capability: "accounting.release_held", tenant_id: "ten_a", status: "pending", input: { event_ids: [inv.event_id, cap.event_id], digest: d.data.preview.digest } })
    expect((p.data as any).preview).toMatchObject({ dry_run: true, mode: "verify", released: 2 })
    expect(rows.every((r) => r.status === "held")).toBe(true)
  })

  it("approval by the business owner releases exactly the previewed ids as the requester, dependency first; ten_b is untouched; payloads identical", async () => {
    const { c, rows, sqls } = world()
    const payloadsBefore = JSON.stringify(rows.map((r) => r.payload))
    const { p } = await previewThenPropose(c)
    const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
    expect(d.status).toBe("executed")
    expect(d.result.data.event_ids).toEqual([inv.event_id, cap.event_id])
    expect(rows.filter((r) => r.tenant_id === "ten_a").every((r) => r.status === "pending")).toBe(true)
    expect(rows.find((r) => r.tenant_id === "ten_b")!.status).toBe("held")
    expect(JSON.stringify(rows.map((r) => r.payload))).toBe(payloadsBefore)
    expect(sqls.filter((s) => /^\s*update/.test(s)).every((s) => !/ set [^]*payload[^]* where /.test(s))).toBe(true)
    const before = JSON.stringify(rows)
    await decideApproval(c, owner, p.approval_id!, "approve")   // replay: stored outcome, nothing more
    expect(JSON.stringify(rows)).toBe(before)
  })

  it("rows that became held after the preview are not released by the approval; a changed set refuses the approved run", async () => {
    const w = world()
    const { p } = await previewThenPropose(w.c)
    w.rows.push({ id: "erpo_late", deleted_at: null, tenant_id: "ten_a", event_id: "ref_syn_5:refunded", type: cap.type, payload: { ...cap, event_id: "ref_syn_5:refunded" }, status: "held", last_error_reason: HOLD, depends_on: [], meta: { held_reason: HOLD }, created_at: new Date(2026, 11, 3) })
    const d: any = await decideApproval(w.c, owner, p.approval_id!, "approve")
    expect(d.result.data.event_ids).toEqual([inv.event_id, cap.event_id])
    expect(w.rows.find((r) => r.event_id === "ref_syn_5:refunded")!.status).toBe("held")
    // Second approval, then one of its rows changes before it runs: refused, nothing moves.
    const w2 = world()
    const { p: p2 } = await previewThenPropose(w2.c)
    w2.rows[1].status = "pending"
    const failed: any = await decideApproval(w2.c, owner, p2.approval_id!, "approve").catch((e) => e)
    expect(JSON.stringify(failed)).toMatch(/release_set_changed|conflict/)
    expect(w2.rows[0].status).toBe("held")
  })

  it("a request without the bound ids and digest can be approved but is never executed", async () => {
    const { c, rows } = world()
    const p = await propose(c, platform)
    expect(p).toMatchObject({ ok: true, status: "pending_approval" })
    const d: any = await decideApproval(c, owner, p.approval_id!, "approve").catch((e) => e)
    expect(JSON.stringify(d)).toMatch(/release_not_bound_to_preview|failed|error/)
    expect(rows.every((r) => r.status === "held")).toBe(true)
  })

  it("a rejected approval releases nothing", async () => {
    const { c, rows } = world()
    const { p } = await previewThenPropose(c)
    expect(((await decideApproval(c, owner, p.approval_id!, "reject")) as any).status).toBe("rejected")
    expect(rows.every((r) => r.status === "held")).toBe(true)
  })

  it("refuses anyone who is not a platform administrator, a machine channel, a missing business, empty reasons and the erp_sync kill switch", async () => {
    const w = world()
    expect(await propose(w.c, owner)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Platform administrators only/) } })
    expect(await propose(w.c, ai, "mcp")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Platform administrators only/) } })   // merchant-only on MCP (ADR 0015)
    expect(await propose(w.c, platform, "rest", null as any)).toMatchObject({ ok: false, error: { code: "tenant_required" } })
    expect(await propose(w.c, platform, "rest", "ten_a", { reasons: [] })).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    expect(await propose(w.c, platform, "rest", "ten_a", { reasons: ["pre_ledger"] })).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    expect(await propose(w.c, platform, "rest", "ten_a", { reasons: [HOLD], event_ids: [inv.event_id], limit: 1000 })).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    process.env.SEDRA_DISABLE_ERP_SYNC = "1"
    expect(await propose(w.c, platform)).toMatchObject({ ok: false, error: { details: { reason: "feature_disabled" } } })
    expect(w.approvals).toHaveLength(0)
    expect(w.rows.every((r) => r.status === "held")).toBe(true)
  })
})
