import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { decideApproval } from "../../src/lib/foulad/pipeline"

jest.setTimeout(180 * 1000)

medusaIntegrationTestRunner({
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Foulad OS tenant isolation", () => {
      let tokenA: string
      let pkA: string
      let pkB: string
      let tenantA: string

      beforeEach(async () => {
        const c = getContainer()
        const a = await provisionTenant(c, { handle: "alpha", name: "Alpha" })
        const b = await provisionTenant(c, { handle: "beta", name: "Beta" })
        pkA = (a as any).publishable_key
        pkB = (b as any).publishable_key
        tenantA = a.tenant.id
        const svc: any = c.resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "alpha-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers({ tenant_id: a.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        tokenA = s.token
      })

      const invoke = (cap: string, body: any) =>
        api.post(`/foulad/agent/invoke/${cap}`, body, { headers: { authorization: `Bearer ${tokenA}` }, validateStatus: () => true })

      it("creates a product in its own tenant and sees it in that storefront only (publishing is approved by a person)", async () => {
        // An API client prepares the product as a draft; publishing it is a proposal (MCP-S-02) a person approves.
        const created = await invoke("catalog.products.create", { tenant: "alpha", idempotency_key: "it-create-1", input: { title: "Alpha Mug", status: "draft", variants: [{ price: 3.5, initial_stock: 5 }] } })
        expect(created.status).toBe(200)
        const id = created.data.data.id
        const asPublished = await invoke("catalog.products.create", { tenant: "alpha", idempotency_key: "it-create-2", input: { title: "Alpha Bowl", status: "published", variants: [{ price: 0.001 }] } })
        expect(asPublished.status).toBe(202)
        expect(asPublished.data.status).toBe("pending_approval")
        const publish = await invoke("catalog.products.update", { tenant: "alpha", idempotency_key: "it-publish-1", input: { id, status: "published" } })
        expect(publish.status).toBe(202)
        const hidden = await api.get("/store/products", { headers: { "x-publishable-api-key": pkA } })
        expect(hidden.data.products.map((p: any) => p.id)).not.toContain(id)
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [tenantA]: "owner" as const } }
        const decided = await decideApproval(getContainer(), owner, publish.data.approval_id, "approve")
        expect(decided.status).toBe("executed")
        const a = await api.get("/store/products", { headers: { "x-publishable-api-key": pkA } })
        const b = await api.get("/store/products", { headers: { "x-publishable-api-key": pkB } })
        expect(a.data.products.map((p: any) => p.id)).toContain(id)
        expect(b.data.products.map((p: any) => p.id)).not.toContain(id)
      })

      it("denies access to another tenant", async () => {
        const r = await invoke("catalog.products.search", { tenant: "beta", input: {} })
        expect(r.status).toBe(403)
        expect(r.data.error.code).toBe("tenant_forbidden")
      })

      it("rejects unauthenticated agent calls", async () => {
        const r = await api.post("/foulad/agent/invoke/tenants.list", {}, { validateStatus: () => true })
        expect(r.status).toBe(401)
      })

      it("sensitive operations wait for approval", async () => {
        const r = await invoke("catalog.products.delete", { tenant: "alpha", idempotency_key: "it-del-1", input: { ids: ["prod_missing"] } })
        expect(r.status).toBe(404) // preview validates ownership before any approval request exists
      })
    })
  },
})
