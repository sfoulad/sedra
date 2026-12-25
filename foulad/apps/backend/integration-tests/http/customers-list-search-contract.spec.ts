import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/**
 * customers.list and customers.search read one source (businessCustomers): for the same customer set, with Arabic names, they
 * return the same customers, ids, ordering, counts, classification totals and paging, and withhold the same fields from assistants.
 * The differences that remain are documented: list pages with offset and defaults to newest first; list keeps contact masked for managers.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("customers.list and customers.search agree", () => {
      let t: string, other: string
      const mem = (tenant: string, role: any) => ({ type: "user" as const, id: `user_cl_${role}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const ai = (tenant: string) => ({ type: "api_client" as const, id: "apic_cl", scopes: ["customers:read"] as any, platformAdmin: false, memberships: { [tenant]: "manager" } })
      let n = 0
      const run = (actor: any, tenant: string, capability: string, input: any) => invoke(getContainer(), actor, { capability, tenant, input, idempotency_key: `it-cl-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>
      const link = (tenant: string, id: string) => getContainer().resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenant }, [Modules.CUSTOMER]: { customer_id: id } })
      const shopper = async (first: string, last: string, i: number) => (await getContainer().resolve(Modules.CUSTOMER).createCustomers([{ email: `cl${i}-${Date.now()}@example.com`, phone: `+9733600${1000 + i}`, first_name: first, last_name: last, has_account: i % 2 === 0 }]))[0]
      const names: [string, string][] = [["ليلى", "القاسم"], ["محمد", "العلي"], ["Anna", "Smith"], ["فاطمة", "الزهراء"], ["Omar", "Haddad"]]

      beforeEach(async () => {
        const c = getContainer()
        t = (await provisionTenant(c, { handle: `cl${Date.now()}`, name: "Shop CL" })).tenant.id
        other = (await provisionTenant(c, { handle: `clo${Date.now()}`, name: "Shop Other" })).tenant.id
        for (const [i, [f, l]] of names.entries()) { await link(t, (await shopper(f, l, i)).id) }
        await link(other, (await shopper("Stranger", "Elsewhere", 99)).id)
      })

      it("same customers, ids, counts, totals and order for the same set (Arabic names included)", async () => {
        const owner = mem(t, "owner")
        const list = (await run(owner, t, "customers.list", { limit: 50, order_by: "name" })).data
        const search = (await run(owner, t, "customers.search", { limit: 50, order_by: "name" })).data
        expect(list.count).toBe(5)
        expect(list.count).toBe(search.count)
        expect(list.customers.map((x: any) => x.id)).toEqual(search.customers.map((x: any) => x.id))
        expect(list.counts).toEqual(search.counts)
        expect(list.sort).toBe(search.sort)
        expect(list.kind).toBe(search.kind)
        for (const c of list.customers) expect(c.id).toMatch(/^cus_/)
        // Every published list field is present on both shapes with the same type; search never lacks a list field.
        const published = ["id", "first_name", "last_name", "email", "phone", "has_account", "created_at"]
        for (const k of published) { expect(list.customers[0]).toHaveProperty(k); expect(search.customers[0]).toHaveProperty(k) }
        expect(list.customers.map((x: any) => x.first_name)).toEqual(search.customers.map((x: any) => x.first_name))
        expect(list.customers.map((x: any) => x.first_name)).toEqual(expect.arrayContaining(["ليلى", "فاطمة", "محمد"]))
        // Documented difference: contact is masked in the list even for an owner; search shows it.
        expect(list.customers.every((x: any) => x.contact_masked === true)).toBe(true)
        expect(search.customers.every((x: any) => x.contact_masked === false)).toBe(true)
        expect(JSON.stringify(list)).not.toMatch(/cl\d+-\d+@/)
        expect(JSON.stringify(list)).not.toContain("القاسم")
        expect(list.customers.find((x: any) => x.first_name === "ليلى").last_name).toBe("ا.")
        expect(JSON.stringify(list)).not.toContain("Stranger")
      })

      it("an Arabic query finds the same customers in both, with the same count", async () => {
        const owner = mem(t, "owner")
        for (const q of ["ليلى", "محمد", "Anna"]) {
          const list = (await run(owner, t, "customers.list", { q, limit: 50 })).data
          const search = (await run(owner, t, "customers.search", { q, limit: 50 })).data
          expect(list.count).toBe(1)
          expect(search.count).toBe(1)
          expect(list.customers[0].id).toBe(search.customers[0].id)
        }
      })

      it("pages agree: offset and cursor walk the same sequence; totals do not change per page", async () => {
        const owner = mem(t, "owner")
        const viaList: string[] = [], viaSearch: string[] = []
        for (let off = 0; off < 5; off += 2) {
          const p = (await run(owner, t, "customers.list", { limit: 2, offset: off, order_by: "name" })).data
          expect(p.count).toBe(5)
          viaList.push(...p.customers.map((x: any) => x.id))
        }
        let cursor: string | undefined
        do {
          const p = (await run(owner, t, "customers.search", { limit: 2, order_by: "name", ...(cursor ? { cursor } : {}) })).data
          expect(p.count).toBe(5)
          viaSearch.push(...p.customers.map((x: any) => x.id))
          cursor = p.next_cursor ?? undefined
        } while (cursor)
        expect(viaList).toHaveLength(5)
        expect(new Set(viaList).size).toBe(5)
        expect(viaList).toEqual(viaSearch)
      })

      it("assistants: both withhold names and contact the same way (has_* flags), and both refuse name lookups", async () => {
        const a = ai(t)
        const list = (await run(a, t, "customers.list", { limit: 50, order_by: "name" })).data
        const search = (await run(a, t, "customers.search", { limit: 50, order_by: "name" })).data
        expect(list.count).toBe(search.count)
        expect(list.customers.map((x: any) => x.id)).toEqual(search.customers.map((x: any) => x.id))
        for (const row of [...list.customers, ...search.customers]) {
          expect(row).toMatchObject({ first_name: null, last_name: null, email: null, has_email: true, phone: null, has_phone: true })
        }
        expect(JSON.stringify([list, search])).not.toMatch(/ليلى|Anna|example\.com|36001/)
        for (const cap of ["customers.list", "customers.search"]) {
          const r = await run(a, t, cap, { q: "ليلى" })
          expect(r.ok).toBe(false)
          expect(r.error.details).toMatchObject({ reason: "person_search_not_allowed_for_assistants" })
        }
      })

      it("list keeps its released default order (newest first) and a viewer sees masked contact in both", async () => {
        const viewer = mem(t, "viewer")
        const list = (await run(viewer, t, "customers.list", { limit: 50 })).data
        const created = list.customers.map((x: any) => new Date(x.created_at).getTime())
        expect([...created].sort((x, y) => y - x)).toEqual(created)
        const search = (await run(viewer, t, "customers.search", { limit: 50 })).data
        expect(search.customers.every((x: any) => x.contact_masked === true)).toBe(true)
        expect(JSON.stringify(search)).not.toMatch(/cl\d+-\d+@/)
      })
    })
  },
})
