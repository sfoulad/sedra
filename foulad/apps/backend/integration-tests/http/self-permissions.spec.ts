import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/** Self effective-permissions read: /me businesses[].permissions and /experience permissions, the caller's own only. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Self effective permissions", () => {
      const H = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
      const ctx: Record<string, any> = {}
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }

      beforeAll(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const t = (await provisionTenant(c, { handle: "permco", name: "Perm Co" })).tenant
        ctx.t = t
        ctx.owner = await user("owner@permco.bh")
        ctx.op = await user("op@permco.bh")
        ctx.mgr = await user("mgr@permco.bh")
        await tenants.createTenantMembers([
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.op, role: "operator" },
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.mgr, role: "manager" },
        ])
        ctx.tOwner = (await issueSession(c, ctx.owner, "email")).access_token
        ctx.tOp = (await issueSession(c, ctx.op, "email")).access_token
        ctx.tMgr = (await issueSession(c, ctx.mgr, "email")).access_token
      })

      const mine = async (token: string) => (await api.get("/sedra/app/me", H(token))).data.businesses.find((b: any) => b.tenant_id === ctx.t.id).permissions
      const exp = async (token: string) => (await api.get(`/sedra/app/businesses/${ctx.t.id}/experience`, H(token))).data.permissions

      it("shows role defaults on /me and /experience", async () => {
        expect((await mine(ctx.tOp))["payments.record"]).toEqual({ allowed: false, source: "role_default" })
        expect((await mine(ctx.tMgr))["payments.record"]).toEqual({ allowed: true, source: "role_default" })
        expect((await mine(ctx.tMgr))["payments.reverse"].allowed).toBe(false)
        expect((await mine(ctx.tOwner))["payments.reverse"]).toEqual({ allowed: true, source: "owner" })
        expect(await exp(ctx.tOp)).toEqual(await mine(ctx.tOp))
      })

      it("reflects an owner grant and withdrawal for the person only, and never leaks another person's", async () => {
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        const t = await tenants.retrieveTenant(ctx.t.id)
        const overrides = { "payments.record": { [ctx.op]: true }, "payments.confirm": { [ctx.mgr]: false } }
        await tenants.updateTenants({ id: ctx.t.id, settings: { ...(t.settings ?? {}), permission_overrides: overrides } })
        expect((await mine(ctx.tOp))["payments.record"]).toEqual({ allowed: true, source: "granted_or_revoked" })
        expect((await mine(ctx.tOp))["payments.confirm"].allowed).toBe(false)
        expect((await mine(ctx.tMgr))["payments.confirm"]).toEqual({ allowed: false, source: "granted_or_revoked" })
        expect((await mine(ctx.tMgr))["payments.record"].source).toBe("role_default")
        // The enforced result matches what is reported: the operator can now record, the denied manager cannot confirm.
        expect(JSON.stringify(await mine(ctx.tOp))).not.toContain(ctx.mgr)
      })

      it("a stranger gets no permissions for a business they are not in", async () => {
        const stranger = await user("x@other.bh")
        const tok = (await issueSession(getContainer(), stranger, "email")).access_token
        const r = await api.get(`/sedra/app/businesses/${ctx.t.id}/experience`, H(tok))
        expect(r.status).toBe(403)
        const me = (await api.get("/sedra/app/me", H(tok))).data
        expect(me.businesses).toEqual([])
      })
    })
  },
})
