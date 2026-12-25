import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { READ_ONLY_SCOPES } from "../../src/lib/foulad/authz"
import { listCapabilities } from "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(300 * 1000)

/**
 * Capability scope classes over HTTP with a real database (docs/capability-scopes.md). A read-only credential calls the
 * nine capabilities that used to declare only a read scope and then EVERY write capability in the registry through the
 * agent invoke route (what the MCP gateway calls): each is refused, and the business data is byte-identical afterwards
 * (a checksum of every foulad_ table except the audit log, which only gains denial rows).
 */
const NINE = [
  "approvals.revise", "website.preview_link", "campaigns.preview_link", "domains.check",
  "customers.notes.update", "customers.relationship.set", "customers.kind.set", "customers.contact.update", "customers.business.create",
]

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("capability scope classes (database)", () => {
      const ctx: Record<string, any> = {}
      const as = (token: string) => ({ headers: { authorization: `Bearer ${token}`, "x-foulad-channel": "mcp" }, validateStatus: () => true })
      const inv = (token: string, cap: string, tenant = "scopeco", input: any = {}, extra: any = {}) => api.post(`/sedra/agent/invoke/${cap}`, { tenant, input, idempotency_key: crypto.randomUUID(), ...extra }, as(token))

      async function credential(scopes: string[], role: "owner" | "manager" | "viewer", tenantId: string) {
        const c = getContainer()
        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes } })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: tenantId, actor_type: "api_client", actor_id: client.id, role })
        return { token: s.token, id: client.id as string }
      }

      /** One checksum per foulad_ table (the audit log is excluded: denials are audited by design). */
      async function dataChecksum() {
        const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
        const tables = (await pg.raw(`select table_name from information_schema.tables where table_schema = 'public' and table_name like 'foulad\\_%' and table_name not in ('foulad_audit_log', 'foulad_api_client') order by 1`)).rows.map((r: any) => r.table_name)
        const out: Record<string, string> = {}
        for (const t of tables) {
          const r = await pg.raw(`select count(*)::int as n, coalesce(md5(string_agg(x::text, ',' order by x::text)), '') as h from "${t}" x`)
          out[t] = `${r.rows[0].n}:${r.rows[0].h}`
        }
        return out
      }

      beforeEach(async () => {
        const c = getContainer()
        const a = await provisionTenant(c, { handle: "scopeco", name: "Scope Co" })
        const b = await provisionTenant(c, { handle: "otherco", name: "Other Co" })
        ctx.a = a.tenant
        ctx.b = b.tenant
        ctx.ro = await credential([...READ_ONLY_SCOPES], "owner", a.tenant.id) // owner seat: only the scope can refuse it
        ctx.rw = await credential(["storefront:read", "storefront:write", "customers:read", "customers:write"], "manager", a.tenant.id)
      })

      it("a read-only credential is refused on the nine and on every write capability, and no business data changes", async () => {
        const before = await dataChecksum()
        const writes = listCapabilities().filter((c) => c.action !== "read")
        expect(writes.length).toBeGreaterThan(150)
        const unexpected: string[] = []
        for (const name of [...NINE, ...writes.map((c) => c.name)]) {
          const cap = writes.find((c) => c.name === name)!
          const r = await inv(ctx.ro.token, name)
          const msg = r.data?.error?.message ?? ""
          const expected = cap.humanOnly ? /reserved for signed-in humans/ : cap.platformOnly ? /Platform administrators only/ : /^Missing scope /
          if (r.status !== 403 || !expected.test(msg)) unexpected.push(`${name}: HTTP ${r.status} ${r.data?.status ?? ""} ${msg}`)
        }
        expect(unexpected.join("\n")).toBe("")
        expect(await dataChecksum()).toEqual(before)
        // The only trace is the denial in the audit log: no write or approval was recorded for it.
        const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
        const rows = (await pg.raw(`select status, count(*)::int as n from foulad_audit_log where actor_id = ? group by status`, [ctx.ro.id])).rows
        expect(rows.filter((r: any) => r.status !== "denied")).toEqual([])
      })

      it("the other doors agree: the legacy /foulad/agent alias refuses the same way, and the Sedra app invoke route does not accept a connection credential at all", async () => {
        const before = await dataChecksum()
        for (const name of NINE) {
          const legacy = await api.post(`/foulad/agent/invoke/${name}`, { tenant: "scopeco", input: {}, idempotency_key: crypto.randomUUID() }, as(ctx.ro.token))
          expect([legacy.status, legacy.data?.error?.message ?? ""]).toEqual([403, expect.stringMatching(/^Missing scope /)])
          const app = await api.post(`/sedra/app/invoke/${name}`, { tenant: "scopeco", input: {}, idempotency_key: crypto.randomUUID() }, as(ctx.ro.token))
          expect([401, 403]).toContain(app.status)
          expect(app.data?.status).not.toBe("success")
        }
        expect(await dataChecksum()).toEqual(before)
      })

      it("the capability catalog lists no write tool as usable to a read-only credential", async () => {
        const r = await api.get("/sedra/agent/capabilities", as(ctx.ro.token))
        expect(r.status).toBe(200)
        expect(r.data.capabilities.filter((c: any) => c.action !== "read" && c.usable).map((c: any) => c.name)).toEqual([])
        expect(r.data.capabilities.some((c: any) => c.action === "read" && c.usable)).toBe(true)
      })

      it("control: a credential with the write scope is not refused for scope (so the refusals above are the scope class, not a broken route)", async () => {
        const r = await inv(ctx.rw.token, "website.preview_link", "scopeco", {}, { dry_run: true })
        expect(r.data.error?.message ?? "").not.toMatch(/^Missing scope/)
        expect(r.data.status).toBe("dry_run")
      })

      it("a viewer-role write credential is refused by role; a credential seated in another business is refused by tenancy", async () => {
        const viewer = await credential(["storefront:write"], "viewer", ctx.a.id)
        expect((await inv(viewer.token, "website.preview_link", "scopeco", {}, { dry_run: true })).data.error.code).toBe("tenant_forbidden")
        const other = await credential(["storefront:write"], "owner", ctx.b.id)
        const r = await inv(other.token, "website.preview_link", "scopeco", {}, { dry_run: true })
        expect(r.status).toBe(403)
        expect(r.data.error.code).toBe("tenant_forbidden")
      })

      it("a revoked connection is refused at once (no stale access)", async () => {
        const before = await inv(ctx.rw.token, "website.preview_link", "scopeco", {}, { dry_run: true })
        expect(before.status).toBe(200)
        await (getContainer().resolve(TENANT_MODULE) as any).updateApiClients({ id: ctx.rw.id, status: "revoked" })
        const after = await inv(ctx.rw.token, "website.preview_link", "scopeco", {}, { dry_run: true })
        expect(after.status).toBe(401)
      })
    })
  },
})
