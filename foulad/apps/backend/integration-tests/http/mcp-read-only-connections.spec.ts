import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { GRANTABLE_SCOPES, READ_ONLY_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"

jest.setTimeout(300 * 1000)

/**
 * A credential with only read scopes, at any role, changes no business data and creates no proposal, checked against the
 * database. A viewer-seated credential does neither, whatever its scopes.
 */
medusaIntegrationTestRunner({
  env: {},
  testSuite: ({ api, getContainer }) => {
    it("read-only and viewer credentials change nothing", async () => {
      const c = getContainer()
      const a = await provisionTenant(c, { handle: "alpha", name: "Alpha" })
      const tenantId = a.tenant.id
      const svc: any = c.resolve(TENANT_MODULE)
      const owner: any = { type: "user", id: "user_it_owner", scopes: "*", platformAdmin: false, memberships: { [tenantId]: "owner" } }
      let n = 0
      const client = async (scopes: readonly string[], role: string) => {
        const s = generateSecret("ai")
        const cl = await svc.createApiClients({ name: `ro-${role}-${++n}`, kind: "ai_assistant", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes } })
        const m = await svc.createTenantMembers({ tenant_id: tenantId, actor_type: "api_client", actor_id: cl.id, role })
        return { token: s.token, id: cl.id, memberId: m.id }
      }
      const call = (token: string, cap: string, input: unknown) =>
        api.post(`/sedra/agent/invoke/${cap}`, { tenant: "alpha", idempotency_key: `it-ro-${++n}`, input }, { headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const pg: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const tables = ["customer", "foulad_customer_relationship", "foulad_website", "foulad_approval_request"]
      const snapshot = async () => {
        const out: string[] = []
        for (const t of tables) out.push((await pg.raw(`select count(*)::text || ':' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') as h from "${t}" x`)).rows[0].h)
        return out
      }
      const made: any = await invoke(c, owner, { capability: "customers.business.create", tenant: "alpha", input: { business: { company_name: "Probe Co" } }, idempotency_key: "it-ro-setup" }, { channel: "app" })
      const customerId = made.data.customer_id
      const calls: [string, unknown][] = [
        ["customers.business.create", { business: { company_name: "Another Co" } }],
        ["customers.kind.set", { customer_id: customerId, business: { company_name: "Renamed" } }],
        ["customers.notes.update", { customer_id: customerId, notes: "x" }],
        ["customers.relationship.set", { customer_id: customerId, communication_preferences: { email: false } }],
        ["customers.contact.update", { customer_id: customerId, first_name: "New" }],
        ["website.preview_link", {}],
      ]
      for (const [scopes, role] of [[READ_ONLY_SCOPES, "viewer"], [READ_ONLY_SCOPES, "manager"], [READ_ONLY_SCOPES, "owner"], [GRANTABLE_SCOPES, "viewer"]] as const) {
        const conn = await client(scopes, role)
        for (const [cap, input] of calls) {
          const before = await snapshot()
          const r = await call(conn.token, cap, input)
          expect({ role, cap, status: r.status }).toEqual({ role, cap, status: 403 })
          expect(await snapshot()).toEqual(before)
        }
      }
      // A proposal made with write access cannot be revised once the connection is read only.
      const full = await client(GRANTABLE_SCOPES.filter((s) => s !== "payments:sensitive"), "manager")
      const p = await call(full.token, "customers.contact.update", { customer_id: customerId, first_name: "Prop" })
      expect(p.data.status).toBe("pending_approval")
      expect((await decideApproval(c, owner, p.data.approval_id, "request_changes", "please adjust")).outcome).toBe("changes_requested")
      await svc.updateApiClients({ id: full.id, scopes: { scopes: READ_ONLY_SCOPES } })
      const before = await snapshot()
      const revised = await call(full.token, "approvals.revise", { approval_id: p.data.approval_id, input: { customer_id: customerId, first_name: "Prop2" } })
      expect(revised.status).toBe(403)
      expect(await snapshot()).toEqual(before)
    })
  },
})
