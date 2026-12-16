import { approvalScope, seesTestBusinesses, TEST_TENANTS_SQL } from "../qa-visibility"

const actor = (o: any = {}) => ({ type: "user", id: "u1", scopes: "*", platformAdmin: false, memberships: {}, ...o }) as any

describe("qa-visibility", () => {
  it("only QA actors see test businesses", async () => {
    expect(await seesTestBusinesses({}, actor({ qaSession: true }))).toBe(true)
    expect(await seesTestBusinesses({}, actor({ testConfined: true }))).toBe(true)
    expect(await seesTestBusinesses({}, actor({ devSession: true }))).toBe(true)
    expect(await seesTestBusinesses({}, actor({ platformAdmin: true }))).toBe(false)
    expect(await seesTestBusinesses({}, actor({ memberships: { t1: "owner" } }))).toBe(false)
    expect(await seesTestBusinesses({}, null)).toBe(false)
    // Living Workforce specialists (system actors of one business) monitor a test business; other system actors do not.
    expect(await seesTestBusinesses({}, actor({ type: "system", id: "sedra_workforce:tenant_1:manager" }))).toBe(true)
    expect(await seesTestBusinesses({}, actor({ type: "system", id: "sedra" }))).toBe(false)
    expect(await seesTestBusinesses({}, actor({ type: "api_client", qaCredential: true }))).toBe(true)
    expect(await seesTestBusinesses({}, actor({ type: "api_client", qaCredential: false }))).toBe(false)
  })

  it("an API credential lookup that fails counts as not QA (test businesses stay hidden)", async () => {
    const c = { resolve: () => ({ listApiClients: async () => { throw new Error("down") } }) }
    expect(await seesTestBusinesses(c, actor({ type: "api_client" }))).toBe(false)
  })

  it("scope SQL: an administrator is limited to real businesses, a QA session sees its memberships, vendors their own", async () => {
    const admin = await approvalScope({}, actor({ platformAdmin: true }), { platformWide: true })
    expect(admin.sql).toContain(TEST_TENANTS_SQL)
    expect(admin.bindings).toEqual([])
    // P0: outside the platform admin API an administrator sees only the businesses they are a member of.
    expect((await approvalScope({}, actor({ platformAdmin: true }))).none).toBe(true)
    expect((await approvalScope({}, actor({ platformAdmin: true, memberships: { t1: "owner" } }))).bindings).toEqual(["t1"])
    const qa = await approvalScope({}, actor({ qaSession: true, memberships: { t1: "owner" } }))
    expect(qa.sql).not.toContain("foulad_tenant")
    expect(qa.bindings).toEqual(["t1"])
    const none = await approvalScope({}, actor())
    expect(none.none).toBe(true)
    const vendor = await approvalScope({}, actor({ memberships: { t1: "manager", t2: "manager" }, vendorScopes: { t2: "ven_1" } }))
    expect(vendor.bindings).toEqual(["t1", "t2", "ven_1"])
    expect(vendor.sql).toContain("r.vendor_id = ?")
  })
})
