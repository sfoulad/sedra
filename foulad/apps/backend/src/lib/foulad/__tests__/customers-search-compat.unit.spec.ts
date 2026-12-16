/**
 * customers.search stays additive: the released input (sort is free text up to 30 characters) keeps validating and keeps
 * working; the new, validated ordering is the separate order_by field. A narrowed sort is a breaking change for agent clients.
 */
const seen: any[] = []
jest.mock("../customers", () => ({
  businessCustomer: async () => ({}),
  businessCustomers: async (_c: unknown, _a: unknown, _t: unknown, q: any) => { seen.push(q); return { customers: [], count: 0, next_cursor: null } },
  updateRelationship: async () => ({}),
}))
import { Modules } from "@medusajs/framework/utils"

function search() {
  require("../capabilities/merchant-ops")
  return require("../registry").getCapability("customers.search")
}
const person = { type: "user", id: "user_1", scopes: "*", memberships: { ten_1: "manager" }, platformAdmin: false }
const call = async (input: any) => {
  const cap = search()
  const parsed = cap.input.parse(input)
  await cap.handler({ container: { resolve: (k: string) => (k === Modules.CUSTOMER ? {} : {}) }, tenantId: "ten_1", vendorId: null, actor: person } as any, parsed)
  return seen[seen.length - 1]
}

describe("customers.search input is additive", () => {
  it("accepts every input the released contract accepted, including any sort text up to 30 characters", () => {
    const cap = search()
    for (const input of [{}, { q: "layla" }, { sort: "recent" }, { sort: "spent_desc", limit: 100 }, { sort: "x".repeat(30), cursor: "c" }, { sort: "name" }]) {
      expect(() => cap.input.parse(input)).not.toThrow()
    }
    expect(() => cap.input.parse({ sort: "x".repeat(31) })).toThrow()
  })

  it("still rejects unknown properties, and refuses an unknown order_by", () => {
    const cap = search()
    expect(() => cap.input.parse({ sorting: "name" })).toThrow()
    expect(() => cap.input.parse({ order_by: "recent" })).toThrow()
  })

  it("an unknown legacy sort value is ignored (activity order), as before", async () => {
    expect((await call({ sort: "recent" })).sort).toBeUndefined()
    expect((await call({ sort: "spent_desc" })).sort).toBeUndefined()
  })

  it("a legacy sort value that names a supported order still orders", async () => {
    expect((await call({ sort: "name" })).sort).toBe("name")
  })

  it("order_by orders, and wins over sort", async () => {
    expect((await call({ order_by: "company" })).sort).toBe("company")
    expect((await call({ order_by: "created", sort: "name" })).sort).toBe("created")
  })
})
