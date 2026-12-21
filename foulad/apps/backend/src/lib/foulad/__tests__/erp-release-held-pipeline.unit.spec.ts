// Synthetic data only. Runs accounting.release_held through the real pipeline (invoke -> approval request -> decideApproval -> invoke with the
// approved execution) against in-memory fakes: nothing calls the ERP, a database or any provider, and no flag is changed.
jest.mock("../scope", () => ({ TenantScope: { stockLocationIds: async () => ["sloc_1"] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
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
const HOLD = "erp_booking_unconfirmed"
const inv = { ...fx["order.invoiced"], event_id: "inv_bkg_syn_1:invoiced", order_id: "bkg_syn_1" }
const cap = { ...fx["payment.captured"], event_id: "pay_rec_syn_1:captured", order_id: "bkg_syn_1" }

function world(tenantId = "ten_a") {
  const approvals: any[] = []
  const rows: any[] = [
    { id: "erpo_1", deleted_at: null, tenant_id: tenantId, event_id: cap.event_id, type: cap.type, payload: cap, status: "held", last_error_reason: HOLD, depends_on: [inv.event_id], meta: null, created_at: new Date(2026, 11, 1, 0, 2) },
    { id: "erpo_2", deleted_at: null, tenant_id: tenantId, event_id: inv.event_id, type: inv.type, payload: inv, status: "held", last_error_reason: HOLD, depends_on: [], meta: null, created_at: new Date(2026, 11, 1, 0, 1) },
    { id: "erpo_3", deleted_at: null, tenant_id: "ten_b", event_id: "pay_rec_syn_9:captured", type: cap.type, payload: { ...cap, event_id: "pay_rec_syn_9:captured" }, status: "held", last_error_reason: HOLD, depends_on: [], meta: null, created_at: new Date(2026, 11, 1, 0, 3) },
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
    listErpOutboxEvents: async (f: any, o: any) => rows.filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at).slice(0, o?.take ?? 1000),
    updateErpOutboxEvents: async (u: any[]) => { for (const x of (Array.isArray(u) ? u : [u])) Object.assign(rows.find((r) => r.id === x.id)!, x) },
  }
  const approvalPg = fakeApprovalPg(() => approvals)
  const pg = {
    raw: async (sql: string, args: any[] = []) => {
      if (!sql.includes("foulad_erp_outbox")) return approvalPg.raw(sql, args)
      const [now, payload, meta, id, tenant, fromStatus, reason] = args
      const r = rows.find((x) => x.id === id && x.tenant_id === tenant && x.status === fromStatus && x.last_error_reason === reason)
      if (!r) return { rows: [] }
      Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, payload: JSON.parse(payload), meta: JSON.parse(meta) })
      return { rows: [{ event_id: r.event_id }] }
    },
  }
  const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, [ERP_MODULE]: erp, foulad_business: NO_PLANS, [Modules.EVENT_BUS]: { emit: async () => undefined }, __pg_connection__: pg, logger: { error: () => undefined, warn: () => undefined } } as any)[k]) }
  return { c, rows, approvals }
}

const platform: Actor = { type: "user", id: "user_platform", scopes: "*", platformAdmin: true, memberships: {} }
const owner: Actor = { type: "user", id: "user_owner", scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } }
const ai: Actor = { type: "api_client", id: "apic_1", scopes: ["platform:write"], platformAdmin: true, memberships: { ten_a: "owner" } }
let n = 0
const propose = (c: any, actor: Actor, channel: any = "rest", tenant: string = "ten_a", input: any = { reasons: [HOLD] }) =>
  invoke(c, actor, { capability: "accounting.release_held", tenant, input, idempotency_key: `rel-key-${++n}` }, { channel })

describe("accounting.release_held through the real pipeline (synthetic)", () => {
  const prev = process.env.SEDRA_DISABLE_ERP_SYNC
  afterEach(() => { if (prev === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC; else process.env.SEDRA_DISABLE_ERP_SYNC = prev })

  it("is registered platform-only, tenant-scoped, sensitive, behind erp_sync", () => {
    expect(getCapability("accounting.release_held")).toMatchObject({ platformOnly: true, tenantScoped: true, action: "sensitive", feature: "erp_sync", scope: "platform:write" })
  })

  it("a platform administrator's request becomes a pending approval whose preview is a dry run: nothing is released by asking", async () => {
    const { c, rows, approvals } = world()
    const p = await propose(c, platform)
    expect(p).toMatchObject({ ok: true, status: "pending_approval" })
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ capability: "accounting.release_held", tenant_id: "ten_a", status: "pending" })
    expect((p.data as any).preview).toMatchObject({ dry_run: true, released: 2 })
    expect(rows.every((r) => r.status === "held")).toBe(true)
  })

  it("approval by the business owner runs the release as the requester: ten_a rows go pending, dependency first; ten_b is untouched", async () => {
    const { c, rows } = world()
    const p = await propose(c, platform)
    const d: any = await decideApproval(c, owner, p.approval_id!, "approve")
    expect(d.status).toBe("executed")
    expect(d.result.data.event_ids).toEqual([inv.event_id, cap.event_id])
    expect(rows.filter((r) => r.tenant_id === "ten_a").every((r) => r.status === "pending")).toBe(true)
    expect(rows.find((r) => r.tenant_id === "ten_b")!.status).toBe("held")
    // Approving again replays the stored outcome and releases nothing more.
    const before = JSON.stringify(rows)
    await decideApproval(c, owner, p.approval_id!, "approve")
    expect(JSON.stringify(rows)).toBe(before)
  })

  it("a rejected approval releases nothing", async () => {
    const { c, rows } = world()
    const p = await propose(c, platform)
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
    process.env.SEDRA_DISABLE_ERP_SYNC = "1"
    expect(await propose(w.c, platform)).toMatchObject({ ok: false, error: { details: { reason: "feature_disabled" } } })
    expect(w.approvals).toHaveLength(0)
    expect(w.rows.every((r) => r.status === "held")).toBe(true)
  })
})
