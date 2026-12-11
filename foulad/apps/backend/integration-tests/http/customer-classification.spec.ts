import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { businessCustomers } from "../../src/lib/foulad/customers"
import { reconcileCustomerKinds } from "../../src/lib/foulad/customer-business"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * Customer classification (retail | business | both), per merchant: server-side filters, search, sort and paging; business
 * customers created without an order; enabling a retail customer adds no second profile; business details never cross
 * merchants; shopper company data stays an unverified suggestion; only owners and managers classify.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("customer classification", () => {
      let tA: string, tB: string
      const mem = (t: string, role: any) => ({ type: "user" as const, id: `user_cc_${role}`, scopes: "*" as const, platformAdmin: false, memberships: { [t]: role } })
      let n = 0
      const run = (actor: any, tenant: string, capability: string, input: any) => invoke(getContainer(), actor, { capability, tenant, input, idempotency_key: `it-cc-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>
      const link = (tenant: string, customerId: string) => getContainer().resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenant }, [Modules.CUSTOMER]: { customer_id: customerId } })
      const shopper = async (name: string, extra: any = {}) => (await getContainer().resolve(Modules.CUSTOMER).createCustomers([{ email: `${name}-${Date.now()}@example.com`, first_name: name, has_account: true, ...extra }]))[0]

      beforeEach(async () => {
        const c = getContainer()
        tA = (await provisionTenant(c, { handle: `cca${Date.now()}`, name: "Shop A" })).tenant.id
        tB = (await provisionTenant(c, { handle: `ccb${Date.now()}`, name: "Shop B" })).tenant.id
      })

      it("filters, counts, sorts and pages on the server; a missing row is retail", async () => {
        const c = getContainer()
        const people = [] as any[]
        for (const nm of ["Anna", "Bilal", "Carla", "Dana"]) { const cu = await shopper(nm); await link(tA, cu.id); people.push(cu) }
        const owner = mem(tA, "owner")
        expect((await run(owner, tA, "customers.kind.set", { customer_id: people[1].id, kind: "business", business: { company_name: "Bilal Trading WLL", vat_number: "200000000000003" } })).ok).toBe(true)
        expect((await run(owner, tA, "customers.kind.set", { customer_id: people[2].id, kind: "both", business: { company_name: "Carla Co" } })).ok).toBe(true)

        const all = await businessCustomers(c, owner as any, tA, { limit: 50 })
        expect(all.count).toBe(4)
        expect(all.counts).toMatchObject({ retail: 2, business: 1, both: 1, all: 4, business_or_both: 2, retail_or_both: 3 })
        const biz = await businessCustomers(c, owner as any, tA, { kind: "business" })
        expect(biz.customers.map((x: any) => x.first_name).sort()).toEqual(["Bilal", "Carla"])
        const retail = await businessCustomers(c, owner as any, tA, { kind: "retail" })
        expect(retail.customers.map((x: any) => x.first_name).sort()).toEqual(["Anna", "Carla", "Dana"])
        expect((await businessCustomers(c, owner as any, tA, { kind: "business_only" })).count).toBe(1)
        // Search by company name, VAT number; sort by name; paging with the cursor.
        expect((await businessCustomers(c, owner as any, tA, { q: "Bilal Trading" })).customers).toHaveLength(1)
        expect((await businessCustomers(c, owner as any, tA, { q: "200000000000003" })).customers[0].first_name).toBe("Bilal")
        const p1 = await businessCustomers(c, owner as any, tA, { sort: "name", limit: 2 })
        expect(p1.customers.map((x: any) => x.first_name)).toEqual(["Anna", "Bilal"])
        expect(p1.next_cursor).toBeTruthy()
        const p2 = await businessCustomers(c, owner as any, tA, { sort: "name", limit: 2, cursor: p1.next_cursor })
        expect(p2.customers.map((x: any) => x.first_name)).toEqual(["Carla", "Dana"])
        expect(p2.next_cursor).toBeNull()
        await expect(businessCustomers(c, owner as any, tA, { kind: "nonsense" })).rejects.toMatchObject({ details: { reason: "invalid_kind_filter" } })
        // Capability filter on the legacy list.
        const lst = await run(owner, tA, "customers.list", { kind: "business" })
        expect(lst.data.count).toBe(2)
      })

      it("creates a business customer without an order; the same CR or VAT is never duplicated; details stay private to the merchant", async () => {
        const owner = mem(tA, "owner")
        const made = await run(owner, tA, "customers.business.create", { business: { company_name: "Gulf Supplies WLL", cr_number: "12345-1", vat_number: "200 000 000 000 004", billing_address: { line1: "Building 1, Road 2", city: "Manama" }, payment_terms: "net_30" }, contact: { first_name: "Ali", phone: "+97333123456" } })
        expect(made.ok).toBe(true)
        expect(made.data).toMatchObject({ created: true, kind: "business", business: { company_name: "Gulf Supplies WLL", vat_number: "200000000000004", payment_terms: "net_30", payment_terms_days: 30, complete: true } })
        const again = await run(owner, tA, "customers.business.create", { business: { company_name: "Gulf Supplies (duplicate attempt)", vat_number: "200000000000004" } })
        expect(again.data).toMatchObject({ created: false, existing: true, customer_id: made.data.customer_id })
        // Invalid VAT is refused with a reason.
        const bad = await run(owner, tA, "customers.business.create", { business: { company_name: "Bad VAT Co", vat_number: "123" } })
        expect(bad.ok).toBe(false)
        expect(bad.error.details).toMatchObject({ reason: "invalid_vat_number" })

        // Business B links the same global customer: it sees no business details and treats the customer as retail.
        await link(tB, made.data.customer_id)
        const ownerB = mem(tB, "owner")
        const seenByB = await businessCustomers(getContainer(), ownerB as any, tB, {})
        expect(seenByB.customers[0]).toMatchObject({ id: made.data.customer_id, kind: "retail", business: null })
        expect(JSON.stringify(seenByB)).not.toContain("Gulf Supplies")
        expect(JSON.stringify(seenByB)).not.toContain("200000000000004")
        const detailB = await run(ownerB, tB, "customers.get", { customer_id: made.data.customer_id })
        expect(JSON.stringify(detailB.data)).not.toContain("Gulf Supplies")
        // B classifies it independently: A is untouched.
        expect((await run(ownerB, tB, "customers.kind.set", { customer_id: made.data.customer_id, kind: "both", business: { company_name: "Gulf Supplies (B account)" } })).ok).toBe(true)
        expect((await businessCustomers(getContainer(), owner as any, tA, {})).customers[0].business.company_name).toBe("Gulf Supplies WLL")
      })

      it("enabling a retail customer keeps one identity; only owners and managers classify; shopper company data is an unverified suggestion", async () => {
        const cu = await shopper("Hassan", { company_name: "Hassan Garage (self-declared)", metadata: { vat_number: "200000000000005" } })
        await link(tA, cu.id)
        const owner = mem(tA, "owner")
        const before = await businessCustomers(getContainer(), owner as any, tA, {})
        // Self-declared company data is never the classification.
        expect(before.customers[0]).toMatchObject({ kind: "retail", business: null, business_suggestion: { company_name: "Hassan Garage (self-declared)", vat_number: "200000000000005", verified: false } })
        // An operator cannot classify.
        const op = await run(mem(tA, "operator"), tA, "customers.kind.set", { customer_id: cu.id, kind: "business", business: { company_name: "Hassan Garage" } })
        expect(op.ok).toBe(false)
        // A company name is required to enable business use.
        const noName = await run(mem(tA, "manager"), tA, "customers.kind.set", { customer_id: cu.id, kind: "business" })
        expect(noName.ok).toBe(false)
        expect(noName.error.details).toMatchObject({ reason: "company_name_required" })
        const ok = await run(mem(tA, "manager"), tA, "customers.kind.set", { customer_id: cu.id, kind: "both", business: { company_name: "Hassan Garage WLL", payment_terms: "net_14" } })
        expect(ok.data).toMatchObject({ customer_id: cu.id, kind: "both", kind_source: "merchant" })
        const customers = await getContainer().resolve(Modules.CUSTOMER).listCustomers({ email: cu.email }, { take: 5 })
        expect(customers).toHaveLength(1) // no duplicate global profile
        const after = await businessCustomers(getContainer(), owner as any, tA, {})
        expect(after.count).toBe(1)
        expect(after.customers[0]).toMatchObject({ id: cu.id, kind: "both" })
        // Idempotent: the same call changes nothing further.
        const rows = await (getContainer().resolve(TENANT_MODULE) as any).listCustomerRelationships({ tenant_id: tA, customer_id: cu.id }, { take: 5 })
        expect(rows).toHaveLength(1)
        // An unrelated customer is not found, not leaked.
        const stranger = await shopper("Stranger")
        const miss = await run(mem(tA, "owner"), tA, "customers.kind.set", { customer_id: stranger.id, kind: "business", business: { company_name: "X Co" } })
        expect(miss.ok).toBe(false)
        expect(miss.error.code).toBe("not_found")
      })

      it("migration proposes only customers with company evidence and never touches classified ones", async () => {
        const c = getContainer()
        const owner = mem(tA, "owner")
        const retail = await shopper("Retail"); await link(tA, retail.id)
        const withCompany = await shopper("Faisal", { company_name: "Faisal Contracting" }); await link(tA, withCompany.id)
        const classified = await shopper("Layla", { company_name: "Layla Trading" }); await link(tA, classified.id)
        await run(owner, tA, "customers.kind.set", { customer_id: classified.id, kind: "retail", business: { company_name: "Layla Trading" } })
        const dry = await reconcileCustomerKinds(c, owner as any, tA, true)
        expect(dry).toMatchObject({ dry_run: true, proposed_business: 1, applied: 0 })
        expect((await businessCustomers(c, owner as any, tA, { kind: "business" })).count).toBe(0)
        const real = await reconcileCustomerKinds(c, owner as any, tA, false)
        expect(real.applied).toBe(1)
        const biz = await businessCustomers(c, owner as any, tA, { kind: "business" })
        expect(biz.customers).toHaveLength(1)
        expect(biz.customers[0]).toMatchObject({ id: withCompany.id, kind: "business", kind_source: "migrated" })
        // Layla was classified by a person (retail) and stays so; the plain retail customer stays retail.
        expect((await businessCustomers(c, owner as any, tA, { kind: "retail_only" })).count).toBe(2)
      })
    })
  },
})
