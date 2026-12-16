import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { READ_ONLY_SCOPES } from "../../src/lib/foulad/authz"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateInviteCode } from "../../src/lib/foulad/invites"
import { redeemConnectCode, normalizeCode } from "../../src/lib/foulad/ai-connections"
import { QA_SESSION_PROVIDER } from "../../src/lib/foulad/qa-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"

jest.setTimeout(240 * 1000)

/**
 * QA scope over HTTP (owner decision 2026-11-30): QA sessions, test identities and test credentials never reach a
 * business outside the permanent QA list. Every refusal is 403 with details.reason "qa_credential_scope" and an audit
 * row (qa.scope.refused). Local synthetic fixtures only: "realco" and "realmarket" stand in for real businesses.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("QA scope", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const reason = (r: any) => r.data?.error?.details?.reason
      const refusals = async () => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "qa.scope.refused" }, { take: 100 }))
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const flag = async (t: any, extra: any = {}) => tenants.updateTenants({ id: t.id, settings: { ...(t.settings ?? {}), test_business: true, ...extra } })
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await flag(qaShop)
        const qaMarket = (await provisionTenant(c, { handle: "qa-market", name: "QA Market" })).tenant
        await tenants.updateTenants({ id: qaMarket.id, mode: "marketplace", settings: { test_business: true, accepting_vendors: true } })
        const realco = (await provisionTenant(c, { handle: "realco", name: "Real Co" })).tenant
        const realMarket = (await provisionTenant(c, { handle: "realmarket", name: "Real Market" })).tenant
        await tenants.updateTenants({ id: realMarket.id, mode: "marketplace", settings: { accepting_vendors: true } })
        // A real business that is (wrongly) flagged as a test business: how noqat and arab-backup were reached.
        const flaggedReal = (await provisionTenant(c, { handle: "flagged-real", name: "Flagged Real" })).tenant
        await flag(flaggedReal)
        const adminId = await user("ops-admin@realco.bh")
        await tenants.createPlatformAdmins({ user_id: adminId })
        const qaUser = await user("qa-scope-1@example.com")
        await tenants.createTenantMembers({ tenant_id: qaShop.id, actor_type: "user", actor_id: qaUser, role: "owner" })
        Object.assign(ctx, {
          qaShop, qaMarket, realco, realMarket, flaggedReal, adminId, qaUser,
          admin: (await issueSession(c, adminId, "email")).access_token,
          qa: (await issueSession(c, qaUser, QA_SESSION_PROVIDER)).access_token, // also sets the test-identity flag
        })
      })

      it("seller applications: a QA session applies only to a QA marketplace", async () => {
        const real = await api.post("/sedra/app/applications", { kind: "marketplace_vendor", marketplace: "realmarket", business_name: "QA Candles" }, H(ctx.qa))
        expect(real.status).toBe(403)
        expect(reason(real)).toBe("qa_credential_scope")
        expect((await refusals()).some((r: any) => r.tenant_id === ctx.realMarket.id && r.status === "denied")).toBe(true)
        const ok = await api.post("/sedra/app/applications", { kind: "marketplace_vendor", marketplace: "qa-market", business_name: "QA Candles" }, H(ctx.qa))
        expect(ok.status).toBe(200)
      })

      it("seller applications are re-checked at decision time: no real seat, own store only as a QA business", async () => {
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        // Applications filed before this check existed (direct rows): a vendor seat in a real marketplace, an own store.
        const vendorApp = await access.createVendorApplications({ kind: "marketplace_vendor", business_name: "Old QA vendor", applicant_user_id: ctx.qaUser, target_tenant_id: ctx.realMarket.id, status: "pending" })
        const v = await api.post(`/sedra/app/admin/applications/${vendorApp.id}/decide`, { decision: "approve" }, H(ctx.admin))
        expect(v.status).toBe(403)
        expect(reason(v)).toBe("qa_credential_scope")
        expect(await tenants.listTenantMembers({ tenant_id: ctx.realMarket.id, actor_type: "user", actor_id: ctx.qaUser })).toHaveLength(0)
        await access.updateVendorApplications({ id: vendorApp.id, status: "rejected" })
        const own = await access.createVendorApplications({ kind: "own_store", business_name: "QA Sweets", applicant_user_id: ctx.qaUser, status: "pending" })
        const plain = await api.post(`/sedra/app/admin/applications/${own.id}/decide`, { decision: "approve" }, H(ctx.admin))
        expect(plain.status).toBe(403)
        expect(reason(plain)).toBe("qa_credential_scope")
        const asTest = await api.post(`/sedra/app/admin/applications/${own.id}/decide`, { decision: "approve", test_business: true }, H(ctx.admin))
        expect(asTest.status).toBe(200)
        const [t] = await tenants.listTenants({ id: asTest.data.application.result.tenant_id })
        expect(t.settings).toMatchObject({ test_business: true, qa_created: true })
      })

      it("a platform administrator cannot seat a test identity on a non-permanent business", async () => {
        for (const t of ["realco", "flagged-real"]) {
          const r = await api.post(`/sedra/app/admin/users/${ctx.qaUser}/memberships`, { tenant: t, role: "viewer" }, H(ctx.admin))
          expect(r.status).toBe(403)
          expect(reason(r)).toBe("qa_credential_scope")
        }
        const ok = await api.post(`/sedra/app/admin/users/${ctx.qaUser}/memberships`, { tenant: "qa-market", role: "viewer" }, H(ctx.admin))
        expect(ok.status).toBe(200)
      })

      it("invitation codes: a QA session cannot join a real or merely flagged business", async () => {
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        for (const t of [ctx.realco, ctx.flaggedReal]) {
          const { code, hash } = generateInviteCode()
          await access.createInvitations({ code_hash: hash, email: null, tenant_id: t.id, role: "viewer", expires_at: new Date(Date.now() + 864e5), invited_by: ctx.adminId })
          const r = await api.post("/sedra/app/invitations/redeem", { code }, H(ctx.qa))
          expect(r.status).toBe(403)
          expect(reason(r)).toBe("qa_credential_scope")
          expect(await tenants.listTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: ctx.qaUser })).toHaveLength(0)
        }
        const { code, hash } = generateInviteCode()
        await access.createInvitations({ code_hash: hash, email: null, tenant_id: ctx.qaMarket.id, role: "viewer", expires_at: new Date(Date.now() + 864e5), invited_by: ctx.adminId })
        expect((await api.post("/sedra/app/invitations/redeem", { code }, H(ctx.qa))).status).toBe(200)
      })

      it("request time: a test credential holding a seat on a real business (residue) is refused there, audited; data unchanged", async () => {
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        const s = generateSecret("ai")
        const cl = await tenants.createApiClients({ name: "old QA credential", kind: "ai_assistant", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: READ_ONLY_SCOPES }, test_identity: true })
        await tenants.createTenantMembers([ctx.qaShop, ctx.realco, ctx.flaggedReal].map((t: any) => ({ tenant_id: t.id, actor_type: "api_client", actor_id: cl.id, role: "viewer" })))
        const call = (tenant: string) => api.post("/sedra/agent/invoke/tenant.config.get", { tenant, input: {} }, H(s.token))
        for (const t of ["realco", "flagged-real"]) {
          const r = await call(t)
          expect(r.status).toBe(403)
          expect(reason(r)).toBe("qa_credential_scope")
        }
        expect((await call("qa-shop")).status).toBe(200)
        const list = await api.post("/sedra/agent/invoke/tenants.list", { input: {} }, H(s.token))
        expect(list.data.data.map((t: any) => t.handle)).toEqual(["qa-shop"])
        // Audited: the pipeline's denied row per refused call, with the reason in its error.
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const rows = (await gov.listAuditLogs({ actor_id: cl.id, status: "denied" }, { take: 20 })).filter((r: any) => /qa_credential_scope/.test(r.error ?? ""))
        expect(rows.map((r: any) => r.tenant_id).sort()).toEqual([ctx.realco.id, ctx.flaggedReal.id].sort())
        // Nothing is changed: the seats and the credential stay as they are (revocation is the owner's decision).
        expect(await tenants.listTenantMembers({ actor_type: "api_client", actor_id: cl.id })).toHaveLength(3)
        expect((await tenants.listApiClients({ id: cl.id }))[0].status).toBe("active")
      })

      it("a credential issued in a QA session counts too; a real credential on a real business is unaffected", async () => {
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        const mk = async (scopes: any, testIdentity = false) => {
          const s = generateSecret("ai")
          const cl = await tenants.createApiClients({ name: "c", kind: "ai_assistant", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: READ_ONLY_SCOPES, ...scopes }, test_identity: testIdentity })
          await tenants.createTenantMembers({ tenant_id: ctx.realco.id, actor_type: "api_client", actor_id: cl.id, role: "viewer" })
          return s.token
        }
        const tagged = await mk({ issued_in_qa_session: "0".repeat(32) })
        const r = await api.post("/sedra/agent/invoke/tenant.config.get", { tenant: "realco", input: {} }, H(tagged))
        expect(r.status).toBe(403)
        expect(reason(r)).toBe("qa_credential_scope")
        const real = await mk({})
        expect((await api.post("/sedra/agent/invoke/tenant.config.get", { tenant: "realco", input: {} }, H(real))).status).toBe(200)
      })

      it("a test credential's connect code is never redeemed for a real business", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const code = "QAQA-2345"
        const hash = crypto.createHash("sha256").update(normalizeCode(code)).digest("hex")
        const dead = generateSecret("ai")
        const cl = await tenants.createApiClients({ name: "QA connection", kind: "ai_assistant", key_prefix: dead.prefix, key_hash: dead.hash, test_identity: true, scopes: { scopes: READ_ONLY_SCOPES, connect: { code_hash: hash, expires_at: new Date(Date.now() + 600_000).toISOString(), access: "read_only" } } })
        await tenants.createTenantMembers({ tenant_id: ctx.realco.id, actor_type: "api_client", actor_id: cl.id, role: "viewer" })
        await expect(redeemConnectCode(c, code, "Claude")).rejects.toMatchObject({ code: "forbidden", details: { reason: "qa_credential_scope" } })
        const [after] = await tenants.listApiClients({ id: cl.id })
        expect(after.key_prefix).toBe(dead.prefix) // no key was minted
        expect(after.scopes.connect?.code_hash).toBe(hash)
      })
    })
  },
})
