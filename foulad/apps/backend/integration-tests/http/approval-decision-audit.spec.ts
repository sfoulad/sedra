import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { markTestIdentity } from "../../src/lib/foulad/production-metrics"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

const EMAIL = "olivia.sentinel@leak-check.example"
const PHONE = "+97317000999"
const IP = "203.0.113.77"
const NAME = "Olivia Sentinel"

/**
 * Approval decision audit on the real app routes and the MCP/agent route (docs/contracts/approval-decision-audit.md):
 * the decision-maker (label + opaque id, actor type, role at decision time, channel, timestamps, requester, payload hash)
 * is shown to authorised viewers; no email, phone or IP of the approver appears in any merchant-visible or assistant body.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("approval decision audit", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const agent = (cap: string, input: any = {}) => api.post(`/foulad/agent/invoke/${cap}`, { tenant: ctx.tenant.id, input }, H(ctx.cred))

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        ctx.tenant = (await provisionTenant(c, { handle: "aud-vis-shop", name: "Audit Visibility Shop" })).tenant
        const mk = async (email: string, first_name: string, metadata: any = {}) => (await createUsersWorkflow(c).run({ input: { users: [{ email, first_name, last_name: "Sentinel", metadata }] } as any })).result[0].id as string
        ctx.ownerId = await mk(EMAIL, "Olivia", { phone: PHONE, ip: IP })
        await tenants.createTenantMembers({ tenant_id: ctx.tenant.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" })
        ctx.owner = (await issueSession(c, ctx.ownerId, "email")).access_token
        const s = generateSecret("fos_ai")
        const client = await tenants.createApiClients({ name: "Audit Bot", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES } })
        await tenants.createTenantMembers({ tenant_id: ctx.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        ctx.cred = s.token
        ctx.clientId = client.id
        const apr = await gov.createApprovalRequests({ tenant_id: ctx.tenant.id, capability: "payments.offline_methods.set", input: { marker: "x" }, requested_by_type: "api_client", requested_by_id: client.id, expires_at: new Date(Date.now() + 864e5) })
        ctx.pending = apr.id
        // A row decided before the snapshot existed: no audit row, only the old columns.
        const old = await gov.createApprovalRequests({ tenant_id: ctx.tenant.id, capability: "payments.offline_methods.set", input: { marker: "old" }, requested_by_type: "api_client", requested_by_id: client.id, expires_at: new Date(Date.now() + 864e5) })
        await gov.updateApprovalRequests({ id: old.id, status: "rejected", decided_by: ctx.ownerId, decided_at: new Date(Date.now() - 3600_000), result: {} })
        ctx.old = old.id
        // The runner empties the database after every test: each test starts from this seed and decides here.
        ctx.decision = await api.post(`/sedra/app/approvals/${ctx.pending}/decide`, { decision: "approve" }, H(ctx.owner))
      })

      it("the app route records the decision and the app list shows who decided, in what capacity and when", async () => {
        const d = ctx.decision
        expect(d.status).toBe(200)
        const r = await api.get(`/sedra/app/approvals?status=${d.data.status}&tenant=${ctx.tenant.id}`, H(ctx.owner))
        expect(r.status).toBe(200)
        const row = r.data.approvals.find((a: any) => a.id === ctx.pending)
        expect(row.decision).toMatchObject({
          recorded: true, decision: "approve", source: "app", decided_by_requester: false, is_test: false,
          decided_by: { id: ctx.ownerId, label: NAME, type: "owner", role: "owner" },
          requested_by: { id: ctx.clientId, type: "ai_assistant" },
        })
        expect(row.decision.payload_hash).toMatch(/^[0-9a-f]{64}$/)
        for (const k of ["decided_at", "executed_at", "requested_at"]) expect(Date.parse(row.decision[k])).not.toBeNaN()
        expect(row.rapid_decision).toEqual({ rapid: false, rapid_in_hour: expect.any(Number) })
        const raw = JSON.stringify(r.data.approvals.map((a: any) => a.decision))
        for (const s of [EMAIL, PHONE, IP, "leak-check"]) expect(raw).not.toContain(s)
      })

      it("a row decided before this was recorded shows not_recorded and keeps its id and time", async () => {
        const r = await api.get(`/sedra/app/approvals?status=rejected&tenant=${ctx.tenant.id}`, H(ctx.owner))
        const row = r.data.approvals.find((a: any) => a.id === ctx.old)
        expect(row.decision).toMatchObject({ recorded: false, decision: "not_recorded", source: "not_recorded", payload_hash: "not_recorded", decided_by: { id: ctx.ownerId, type: "not_recorded", role: "not_recorded" } })
        expect(row.decision.decided_at).toEqual(expect.any(String))
      })

      it("MCP approvals.list: the same fields, the minimised label only, no personal data in the body", async () => {
        const r = await agent("approvals.list", { status: "failed" })
        const r2 = await agent("approvals.list", { status: "executed" })
        const rows = [...(r.data.data ?? []), ...(r2.data.data ?? [])]
        const row = rows.find((a: any) => a.id === ctx.pending)
        expect(row.decision).toMatchObject({ recorded: true, source: "app", decided_by: { id: ctx.ownerId, label: "Business owner", type: "owner", role: "owner" } })
        const body = JSON.stringify([r.data, r2.data])
        for (const s of [EMAIL, PHONE, IP, NAME, "leak-check"]) expect(body).not.toContain(s)
        expect((await agent("approvals.list", { status: "rejected" })).data.data.find((a: any) => a.id === ctx.old).decision.decided_by.type).toBe("not_recorded")
      })

      it("MCP operations.audit_log and operations.activity carry the block; is_test filters and omitting it changes nothing", async () => {
        const all = await agent("operations.audit_log", { limit: 100 })
        const linked = all.data.data.filter((x: any) => x.approval_id === ctx.pending)
        expect(linked.length).toBeGreaterThanOrEqual(2) // the decision row and the (failed) run of the approved request
        expect(linked.every((x: any) => x.approval?.decided_by?.id === ctx.ownerId && x.approval.decided_by.label === "Business owner")).toBe(true)
        expect(all.data.data.every((x: any) => x.is_test === false)).toBe(true)
        const prod = await agent("operations.audit_log", { limit: 100, is_test: false })
        const test = await agent("operations.audit_log", { limit: 100, is_test: true })
        expect(test.data.data).toEqual([])
        expect(prod.data.data.map((x: any) => x.id)).toEqual(expect.arrayContaining(all.data.data.map((x: any) => x.id)))
        for (const body of [all, prod, test]) for (const s of [EMAIL, PHONE, IP, NAME, "leak-check"]) expect(JSON.stringify(body.data)).not.toContain(s)
        const act = await agent("operations.activity", { limit: 50 })
        expect(act.status).toBe(200)
        for (const s of [EMAIL, PHONE, IP, "leak-check"]) expect(JSON.stringify(act.data)).not.toContain(s)
      })

      it("a decision by a flagged test identity is marked is_test on approvals and the audit views, and is filterable", async () => {
        await markTestIdentity(getContainer(), ctx.ownerId)
        const list = await api.get(`/sedra/app/approvals?status=${ctx.decision.data.status}&tenant=${ctx.tenant.id}`, H(ctx.owner))
        expect(list.data.approvals.find((a: any) => a.id === ctx.pending)).toMatchObject({ is_test: true, decision: { is_test: true } })
        const test = await agent("operations.audit_log", { limit: 100, is_test: true })
        expect(test.data.data.some((x: any) => x.capability === "approvals.decide" && x.approval_id === ctx.pending && x.is_test === true)).toBe(true)
        const prod = await agent("operations.audit_log", { limit: 100, is_test: false })
        expect(prod.data.data.some((x: any) => x.capability === "approvals.decide")).toBe(false)
      })

      it("the platform audit route filters by is_test and shows the decision with a label and id only", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const adminId = (await createUsersWorkflow(c).run({ input: { users: [{ email: "admin-aud@sedra.test" }] } as any })).result[0].id as string
        await tenants.createPlatformAdmins({ user_id: adminId })
        const admin = (await issueSession(c, adminId, "email")).access_token
        const all = await api.get(`/sedra/app/admin/audit?tenant=${ctx.tenant.id}&limit=100`, H(admin))
        expect(all.status).toBe(200)
        const decide = all.data.entries.find((e: any) => e.capability === "approvals.decide" && e.approval_id === ctx.pending)
        expect(decide).toMatchObject({ is_test: false, approval: { decided_by: { id: ctx.ownerId, type: "owner", role: "owner" }, source: "app" } })
        expect((await api.get(`/sedra/app/admin/audit?tenant=${ctx.tenant.id}&is_test=true`, H(admin))).data.entries).toEqual([])
        const prod = await api.get(`/sedra/app/admin/audit?tenant=${ctx.tenant.id}&is_test=false&limit=100`, H(admin))
        expect(prod.data.entries.some((e: any) => e.id === decide.id)).toBe(true)
        expect((await api.get(`/sedra/app/admin/audit?is_test=maybe`, H(admin))).status).toBe(400)
        for (const s of [EMAIL, PHONE, IP, "leak-check"]) expect(JSON.stringify(all.data)).not.toContain(s)
      })
    })
  },
})
