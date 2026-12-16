import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { PUBLIC_AGENT_CAPABILITIES } from "../../src/lib/foulad/public-agent-operations"
import { listCapabilities } from "../../src/lib/foulad/capabilities"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/**
 * GET /sedra/openapi is unauthenticated and describes only the approved public operations; the complete specification is
 * GET /sedra/app/admin/openapi for platform administrators. Hiding an operation from a document never grants or removes access.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("OpenAPI visibility", () => {
      const ctx: Record<string, any> = {}
      const H = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, validateStatus: () => true })
      const names = (doc: any) => Object.keys(doc.paths).map((p) => p.replace("/sedra/agent/invoke/", "")).sort()

      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }

      beforeAll(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const biz = (await provisionTenant(c, { handle: "openapi-co", name: "Openapi Co" })).tenant
        const adminId = await user("ops-admin@openapi-co.bh")
        await tenants.createPlatformAdmins({ user_id: adminId })
        ctx.admin = (await issueSession(c, adminId, "email")).access_token
        const memberId = await user("owner@openapi-co.bh")
        await tenants.createTenantMembers({ tenant_id: biz.id, actor_type: "user", actor_id: memberId, role: "owner" })
        ctx.member = (await issueSession(c, memberId, "email")).access_token
        const s = generateSecret("fos_ai")
        const cl = await tenants.createApiClients({ name: "Openapi AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES } })
        await tenants.createTenantMembers({ tenant_id: biz.id, actor_type: "api_client", actor_id: cl.id, role: "owner" })
        ctx.apiKey = s.token
      })

      it("the unauthenticated endpoints (new and legacy path) serve exactly the approved public operations", async () => {
        for (const path of ["/sedra/openapi", "/foulad/openapi"]) {
          const r = await api.get(path, H())
          expect(r.status).toBe(200)
          expect(names(r.data)).toEqual([...PUBLIC_AGENT_CAPABILITIES].sort())
          const text = JSON.stringify(r.data)
          expect(text).not.toMatch(/x-sedra-human-only|x-sedra-platform-only|\/admin/)
        }
        // Negative control: the registry holds far more than is published.
        expect(listCapabilities().length).toBeGreaterThan(PUBLIC_AGENT_CAPABILITIES.length)
      })

      it("the complete specification is for platform administrators only", async () => {
        for (const path of ["/sedra/app/admin/openapi", "/foulad/app/admin/openapi"]) {
          expect((await api.get(path, H())).status).toBe(401)
          expect((await api.get(path, H(ctx.member))).status).toBe(403) // a business owner is not a platform administrator
          const asKey = await api.get(path, H(ctx.apiKey)) // API and AI credentials are refused by the app API
          expect(asKey.status).toBe(403)
          const ok = await api.get(path, H(ctx.admin))
          expect(ok.status).toBe(200)
          expect(ok.headers["cache-control"]).toBe("no-store")
          // Platform access is audited: one platform.admin_access row for the administrator and this path.
          const rows = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "platform.admin_access" }, { take: 1000 })
          expect(rows.some((r: any) => JSON.stringify(r.input_redacted ?? "").includes("openapi"))).toBe(true)
          const flags = Object.values<any>(ok.data.paths).map((p) => p.post)
          expect(flags.some((o) => o["x-sedra-human-only"] === true)).toBe(true)
          expect(names(ok.data)).toEqual(expect.arrayContaining([...PUBLIC_AGENT_CAPABILITIES]))
          expect(Object.keys(ok.data.paths).length).toBeGreaterThan(PUBLIC_AGENT_CAPABILITIES.length)
        }
      })

      it("authorisation does not depend on visibility: a human-only operation absent from the public document is refused to a credential", async () => {
        const humanOnly = listCapabilities().find((c) => c.humanOnly && c.tenantScoped)!
        expect(humanOnly).toBeTruthy()
        const pubDoc = await api.get("/sedra/openapi", H())
        expect(pubDoc.data.paths[`/sedra/agent/invoke/${humanOnly.name}`]).toBeUndefined()
        const r = await api.post(`/sedra/agent/invoke/${humanOnly.name}`, { tenant: "openapi-co", input: {}, idempotency_key: "it-human-only-1" }, H(ctx.apiKey))
        expect(r.status).toBe(403)
        expect(JSON.stringify(r.data)).toMatch(/signed-in humans/)
        // And an administrator's view of the full document does not make an API credential a person either.
        const full = await api.get("/sedra/app/admin/openapi", H(ctx.admin))
        expect(full.data.paths[`/sedra/agent/invoke/${humanOnly.name}`]).toBeTruthy()
        const again = await api.post(`/sedra/agent/invoke/${humanOnly.name}`, { tenant: "openapi-co", input: {}, idempotency_key: "it-human-only-2" }, H(ctx.apiKey))
        expect(again.status).toBe(403)
      })
    })
  },
})
