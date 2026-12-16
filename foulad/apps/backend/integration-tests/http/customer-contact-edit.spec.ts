import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * customers.contact.update on real Postgres through the pipeline: only a record the business created itself is editable, tenant
 * isolation (404 for another business's customer), vendor seats and managers without customers.manage are refused, an AI
 * assistant only proposes, the email match is case-insensitive and tenant-only, the phone is compared normalized, and a record
 * of another business holding the same email hits the database unique index and is answered with the same generic 409.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("customers.contact.update", () => {
      let tA: string, tB: string
      let n = 0
      const mem = (t: string, role: any, id = `user_ce_${role}`, extra: any = {}) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [t]: role }, ...extra })
      const run = (actor: any, tenant: string, input: any, opts: { dry_run?: boolean } = {}) =>
        invoke(getContainer(), actor, { capability: "customers.contact.update", tenant, input, idempotency_key: `it-ce-${++n}-${Date.now()}`, dry_run: opts.dry_run }, { channel: "app" }) as Promise<any>
      const customers = () => getContainer().resolve(Modules.CUSTOMER) as any
      const link = (tenant: string, customerId: string) => getContainer().resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenant }, [Modules.CUSTOMER]: { customer_id: customerId } })
      async function held(tenant: string, email: string, extra: any = {}) {
        const [cu] = await customers().createCustomers([{ email, first_name: "Held", has_account: false, metadata: { sedra_created_by_business: tenant }, ...extra }])
        await link(tenant, cu.id)
        return cu
      }

      beforeEach(async () => {
        const c = getContainer()
        tA = (await provisionTenant(c, { handle: `cea${Date.now()}`, name: "Shop A" })).tenant.id
        tB = (await provisionTenant(c, { handle: `ceb${Date.now()}`, name: "Shop B" })).tenant.id
      })

      it("a manager edits a record the business created; the shopper's own account is refused; nothing leaks to another business", async () => {
        const mine = await held(tA, "mine@example.com", { phone: "+97335550100" })
        const m = mem(tA, "manager")
        const ok = await run(m, tA, { customer_id: mine.id, first_name: "Sara", phone: "+973 3555 0111" })
        expect(ok.ok).toBe(true)
        expect(ok.data).toMatchObject({ changed: true, fields: ["first_name", "phone"] })
        const [after] = await customers().listCustomers({ id: mine.id })
        expect(after).toMatchObject({ first_name: "Sara", phone: "+97335550111", email: "mine@example.com" })

        const [shopper] = await customers().createCustomers([{ email: "shopper@example.com", has_account: true, first_name: "Real" }])
        await link(tA, shopper.id)
        const refused = await run(m, tA, { customer_id: shopper.id, first_name: "Hacked" })
        expect(refused.error).toMatchObject({ code: "conflict", details: { reason: "customer_owns_identity" } })
        // A record another business created, with the same id guessed: 404 from tenant B's point of view, 403 for tenant A's manager acting in B.
        const crossRead = await run(mem(tB, "manager", "user_ce_b"), tB, { customer_id: mine.id, first_name: "X" })
        expect(crossRead.error.code).toBe("not_found")
        const crossTenant = await run(m, tB, { customer_id: mine.id, first_name: "X" })
        expect(crossTenant.error.code).toMatch(/forbidden/)
        expect((await customers().listCustomers({ id: mine.id }))[0].first_name).toBe("Sara")
      })

      it("vendor seats, viewers and a manager without customers.manage are refused", async () => {
        const mine = await held(tA, "mine2@example.com")
        const vendor = await run(mem(tA, "manager", "user_ce_vendor", { vendorScopes: { [tA]: "vendor_1" } }), tA, { customer_id: mine.id, first_name: "V" })
        expect(vendor.error).toMatchObject({ code: "forbidden" })
        expect(vendor.error.message).toMatch(/vendor/i)
        const viewer = await run(mem(tA, "viewer"), tA, { customer_id: mine.id, first_name: "V" })
        expect(viewer.error.code).toMatch(/forbidden/)
        const tenants: any = getContainer().resolve(TENANT_MODULE)
        const t = await tenants.retrieveTenant(tA)
        await tenants.updateTenants({ id: tA, settings: { ...(t.settings ?? {}), permission_overrides: { "customers.manage": { user_ce_nomanage: false } } } })
        const noPerm = await run(mem(tA, "manager", "user_ce_nomanage"), tA, { customer_id: mine.id, first_name: "V" })
        expect(noPerm.error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission", permission: "customers.manage" } })
        expect((await customers().listCustomers({ id: mine.id }))[0].first_name).toBe("Held")
      })

      it("an AI assistant only proposes; a person approves and the edit runs as the approver", async () => {
        const mine = await held(tA, "mine3@example.com")
        const ai = { type: "api_client" as const, id: "client_ce_1", scopes: "*" as const, platformAdmin: false, memberships: { [tA]: "manager" as const } }
        const p = await run(ai, tA, { customer_id: mine.id, last_name: "Proposed" })
        expect(p.status).toBe("pending_approval")
        expect((await customers().listCustomers({ id: mine.id }))[0].last_name).toBeNull()
        const decided: any = await decideApproval(getContainer(), mem(tA, "owner"), p.approval_id, "approve")
        expect(decided.status).toBe("executed")
        expect((await customers().listCustomers({ id: mine.id }))[0].last_name).toBe("Proposed")
      })

      it("duplicates: email case-insensitive, phone normalized, both together; the same generic 409; dry run never queries other businesses", async () => {
        const a = await held(tA, "a@example.com", { phone: "+97336000000" })
        const b = await held(tA, "taken@example.com", { phone: "+97337000000" })
        const m = mem(tA, "manager")
        const e1 = await run(m, tA, { customer_id: a.id, email: "TAKEN@Example.com" })
        const e2 = await run(m, tA, { customer_id: a.id, phone: "+973 3700 0000" })
        const e3 = await run(m, tA, { customer_id: a.id, email: "fresh@example.com", phone: "+973 (3700) 0000" })
        for (const e of [e1, e2, e3]) expect(e.error).toMatchObject({ code: "conflict", details: { reason: "contact_in_use" } })
        expect(new Set([e1, e2, e3].map((e) => e.error.message)).size).toBe(1)
        expect(e1.error.message).not.toMatch(/another|already|exists/i)
        // Another business's record holds this email: the tenant-only check passes, the database unique index (23505) refuses, same generic answer.
        await held(tB, "elsewhere@example.com")
        const other = await run(m, tA, { customer_id: a.id, email: "elsewhere@example.com" })
        expect(other.error).toMatchObject({ code: "conflict", details: { reason: "contact_in_use" } })
        expect(other.error.message).toBe(e1.error.message)
        // A dry run only previews: it reports no conflict for another business's email.
        const dry = await run(m, tA, { customer_id: a.id, email: "elsewhere@example.com" }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect((await customers().listCustomers({ id: a.id }))[0].email).toBe("a@example.com")
        // Clearing twice is idempotent: the second call changes nothing.
        const c1 = await run(m, tA, { customer_id: b.id, email: null })
        expect(c1.data.changed).toBe(true)
        const placeholder = (await customers().listCustomers({ id: b.id }))[0].email
        const c2 = await run(m, tA, { customer_id: b.id, email: null })
        expect(c2.data.changed).toBe(false)
        expect((await customers().listCustomers({ id: b.id }))[0].email).toBe(placeholder)
      })
    })
  },
})
