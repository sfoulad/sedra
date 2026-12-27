jest.mock("../../../api/foulad/app/_route", () => ({ appRoute: (_o: unknown, fn: any) => fn }))
jest.mock("../legacy", () => ({ legacyUsage: () => ({}) }))
jest.mock("../scope", () => ({ TenantScope: {}, vendorOfProduct: jest.fn() }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { DEVICE_MODULE } from "../../../modules/device"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { isTestEmail, testEmailSql } from "../test-accounts"
import { platformCustomers } from "../customers"
import { operationsByChannel } from "../analytics"
import { platformRevenue } from "../billing"
import { assertNoRealParticipations, decideParticipation } from "../participation"
import { audit } from "../admin-audit"
import { GET as overview } from "../../../api/foulad/app/admin/overview/route"

/** QA identities and test businesses stay out of customer directories, discovery and platform statistics. */

describe("testEmailSql", () => {
  it("is the same reserved-address rule as isTestEmail (checked against Postgres too)", () => {
    const sql = testEmailSql("c.email")
    const pattern = sql.match(/~ '([^']+)'/)![1].replace(/\\\\/g, "\\")
    const re = new RegExp(pattern)
    for (const e of ["superadmin@foulad-os.test", "a@example.com", "b@x.example.org", "dev@localhost", "x@example.com.evil.net", "a@notexample.com", "sameh@foulad.com", "apple.01@users.sedra.invalid", "admin@foulad-os.dev"]) {
      expect(re.test(e.toLowerCase())).toBe(isTestEmail(e))
    }
  })
})

describe("platform customer directory", () => {
  function container(rows: any[]) {
    const calls: string[] = []
    const raw = jest.fn(async (sql: string) => {
      calls.push(sql)
      if (sql.includes("count(*) filter")) return { rows: [{ registered: 1, guests: 0, test_identities: 3, relationships: 1 }] }
      if (sql.startsWith("select count(*)")) return { rows: [{ n: rows.length }] }
      return { rows }
    })
    return { calls, c: { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw } : {}) } }
  }
  it("hides QA identities from the list and every total by default", async () => {
    const { calls, c } = container([{ id: "cus_1", email: "real@shop.com", has_account: true, is_test: false }])
    const r = await platformCustomers(c, {})
    const [list, count, totals] = calls
    // A QA identity: reserved test email, the authoritative QA flag, or a customer of test businesses only.
    for (const q of [list, count]) {
      expect(q).toContain(`not (${testEmailSql("c.email")}`)
      expect(q).not.toContain("metadata") // shopper-writable metadata is never trusted
      expect(q).toMatch(/and not exists \(select 1 from foulad_tenant_foulad_tenant_customer_customer lq join foulad_tenant tq/)
    }
    expect(totals).toContain(`count(*) filter (where c.has_account and not (${testEmailSql("c.email")}`)
    expect(totals).not.toContain("metadata")
    expect(totals).toContain("not (tr.handle like 'qa-%'") // relationships with test businesses are not counted
    expect(r.totals).toMatchObject({ unique_registered_customers: 1, excluded_test_identities: 3 })
    expect(r.customers[0].is_test_identity).toBe(false)
  })
  it("lists them only on request, labelled", async () => {
    const { calls, c } = container([{ id: "cus_2", email: "qa-buyer@example.com", has_account: true, is_test: true }])
    const r = await platformCustomers(c, { include_test: "1" })
    expect(calls[0]).not.toContain(`and not (${testEmailSql("c.email")}`)
    expect(r.customers[0].is_test_identity).toBe(true)
  })
})

describe("platform statistics", () => {
  it("24-hour operations leave out QA sessions, test businesses and test identities (authoritative flags)", async () => {
    let sql = ""
    const rows = [{ channel: "app", status: "success", code: "", qa: false, n: 2 }, { channel: "app.qa", status: "denied", code: "forbidden", qa: true, n: 5 }]
    const out = await operationsByChannel({ resolve: () => ({ raw: async (q: string) => ((sql = q), { rows }) }) }, new Date())
    expect(out).toEqual([{ channel: "app", status: "success", calls: 2 }])
    expect(sql).toContain("a.channel like '%.qa'")
    expect(sql).toContain("settings->>'test_business'")
    expect(sql).toContain("sedra_qa_identity")
    expect(sql).not.toContain("handle")
  })
  it("a test business's live ledger is never Sedra revenue", async () => {
    let sql = ""
    const rows = [{ mode: "live", currency_code: "bhd", entries: 1, amount: "10" }, { mode: "sandbox", currency_code: "bhd", entries: 2, amount: "5" }]
    const r = await platformRevenue({ resolve: () => ({ raw: async (q: string) => ((sql = q), { rows }) }) }, { from: new Date(0), to: new Date() })
    expect(sql).toMatch(/case when b\.mode = 'live' and not exists \(select 1 from foulad_tenant tx where tx\.id = b\.tenant_id and \(tx\.handle like 'qa-%'/)
    expect(r.live).toHaveLength(1)
    expect(r.sandbox_test).toHaveLength(1)
  })
  it("the admin overview counts no QA credentials, devices or activity", async () => {
    const tenants = {
      listTenants: async () => [{ id: "t_real", handle: "midad-store", status: "active", mode: "single", settings: {} }, { id: "t_qa", handle: "qa-shop", status: "active", mode: "single", settings: {} }],
      listApiClients: async () => [{ id: "c_real", status: "active", kind: "ai_assistant" }, { id: "c_qa", status: "active", kind: "ai_assistant" }, { id: "c_none", status: "revoked", kind: "integration" }],
      listTenantMembers: async () => [{ actor_id: "c_real", tenant_id: "t_real" }, { actor_id: "c_qa", tenant_id: "t_qa" }],
    }
    const gov = {
      listJobRuns: async () => [], listAndCountApprovalRequests: async () => [[], 0],
      listAuditLogs: async () => [{ id: "a1", tenant_id: "t_qa", channel: "app" }, { id: "a2", tenant_id: null, channel: "app.qa" }, { id: "a3", tenant_id: "t_real", channel: "app" }],
    }
    const devices = { listDevices: async () => [{ id: "d1", tenant_id: "t_qa", status: "active" }, { id: "d2", tenant_id: "t_real", status: "active" }] }
    const access = { listAndCountVendorApplications: async () => [[], 0] }
    // Recent activity comes from one classified query that leaves QA rows out (production-metrics.ts).
    let recentSql = ""
    const pg = { raw: async (q: string) => (/order by a\.created_at desc/.test(q) ? ((recentSql = q), { rows: [{ id: "a3", tenant_id: "t_real", channel: "app", qa: false }] }) : { rows: [] }) }
    const scope = { resolve: (k: string) => ({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, [DEVICE_MODULE]: devices, [APP_ACCESS_MODULE]: access, [ContainerRegistrationKeys.PG_CONNECTION]: pg } as any)[k] }
    const r: any = await (overview as any)({ scope, query: {}, headers: {} })
    expect(r.businesses).toMatchObject({ total: 1, test_businesses: 1 })
    expect(r.ai_and_integrations).toMatchObject({ active: 1, revoked: 1, test_credentials: 1 })
    expect(r.devices).toMatchObject({ total: 1, test_devices: 1 })
    expect(r.recent_activity.map((a: any) => a.id)).toEqual(["a3"])
    expect(recentSql).toMatch(/and not \(a\.channel like '%\.qa' or a\.tenant_id in \(select id from qa_tenant\)/)
  })
  it("audit rows of a QA session carry the .qa channel tag", async () => {
    const createAuditLogs = jest.fn(async () => ({}))
    await audit({ resolve: () => ({ createAuditLogs }) }, { type: "user", id: "u1", qaSession: true } as any, null, "x", "read", {}, {})
    await audit({ resolve: () => ({ createAuditLogs }) }, { type: "user", id: "u2", context: "merchant", qaSession: true } as any, null, "x", "read", {}, {})
    expect((createAuditLogs.mock.calls as any[]).map((c) => c[0].channel)).toEqual(["app.qa", "app.merchant.qa"])
  })
})

describe("marketplace listings", () => {
  const admin: any = { type: "user", id: "u_admin", scopes: "*", platformAdmin: true, memberships: {} }
  it("re-checks test/real isolation when a participation is approved", async () => {
    const update = jest.fn()
    const svc = { listMarketplaceParticipations: async () => [{ id: "p1", status: "pending", marketplace_tenant_id: "t_mkt", merchant_tenant_id: "t_m" }], updateMarketplaceParticipations: update }
    const byId: Record<string, any> = { t_mkt: { id: "t_mkt", handle: "sedra-market", settings: {} }, t_m: { id: "t_m", handle: "shop", settings: { test_business: true } } }
    const c = { resolve: (k: string) => (k === MARKETPLACE_MODULE ? svc : k === TENANT_MODULE ? { retrieveTenant: async (id: string) => byId[id] } : {}) }
    await expect(decideParticipation(c, admin, "p1", { approve: true })).rejects.toThrow(/test business can only join a test marketplace/)
    expect(update).not.toHaveBeenCalled()
  })
  it("refuses to mark a business as test while it still participates with real businesses", async () => {
    const svc = { listMarketplaceParticipations: async (f: any) => (f.merchant_tenant_id ? [{ marketplace_tenant_id: "t_mkt", merchant_tenant_id: "t_m" }] : []) }
    const tenants = { listTenants: async () => [{ id: "t_mkt", handle: "sedra-market", settings: {} }] }
    const c = { resolve: (k: string) => (k === MARKETPLACE_MODULE ? svc : tenants) }
    await expect(assertNoRealParticipations(c, "t_m")).rejects.toThrow(/before marking it a test business/)
    const testOnly = { resolve: (k: string) => (k === MARKETPLACE_MODULE ? svc : { listTenants: async () => [{ id: "t_mkt", handle: "qa-market", settings: {} }] }) }
    await expect(assertNoRealParticipations(testOnly, "t_m")).resolves.toBeUndefined()
  })
})

describe("read-only audit of mixed participations", () => {
  it("lists only open participations that mix test and real businesses, and writes nothing", async () => {
    const { mixedParticipations } = require("../participation")
    const update = jest.fn()
    const rows = [
      { id: "p1", status: "approved", merchant_tenant_id: "t_qa", marketplace_tenant_id: "t_real_mkt" },
      { id: "p2", status: "approved", merchant_tenant_id: "t_qa", marketplace_tenant_id: "t_qa_mkt" },
      { id: "p3", status: "pending", merchant_tenant_id: "t_real", marketplace_tenant_id: "t_qa_mkt" },
      { id: "p4", status: "approved", merchant_tenant_id: "t_real", marketplace_tenant_id: "t_real_mkt" },
    ]
    const T: any = { t_qa: { id: "t_qa", handle: "qa-shop" }, t_qa_mkt: { id: "t_qa_mkt", handle: "qa-market" }, t_real: { id: "t_real", handle: "midad-store" }, t_real_mkt: { id: "t_real_mkt", handle: "sedra-market", settings: {} } }
    const c = { resolve: (k: string) => (k === MARKETPLACE_MODULE ? { listMarketplaceParticipations: async () => rows, updateMarketplaceParticipations: update } : { listTenants: async (f: any) => f.id.map((id: string) => T[id]) }) }
    const r = await mixedParticipations(c)
    expect(r.checked).toBe(4)
    expect(r.mixed.map((m: any) => m.participation_id)).toEqual(["p1", "p3"])
    expect(r.mixed[0]).toMatchObject({ merchant: "qa-shop", merchant_is_test: true, marketplace: "sedra-market", marketplace_is_test: false })
    expect(update).not.toHaveBeenCalled()
  })
})
