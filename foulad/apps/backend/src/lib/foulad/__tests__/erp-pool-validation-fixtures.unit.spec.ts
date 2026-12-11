import { ensureFixtures, FIXTURE } from "../../../migration-scripts/erp-pool-validation-fixtures"
import { TENANT_MODULE } from "../../../modules/tenant"

jest.mock("../scope", () => ({ ...jest.requireActual("../scope"), TenantScope: { tenantOfProduct: async (_c: any, id: string) => (globalThis as any).__owner[id] ?? null, productIds: async () => [] } }))
jest.mock("../production-metrics", () => ({ ...jest.requireActual("../production-metrics"), markTestIdentity: async (c: any, id: string) => { (globalThis as any).__flagged.add(id) } }))

type W = { tenants: any[]; members: any[]; users: any[]; admins: any[]; products: any[]; created: any[]; audits: any[]; emitted: string[]; productCreates: number }
function world(over: Partial<W> = {}) {
  const w: W = { tenants: [
    { id: "ten_a", handle: "qa-pool-a", settings: { test_business: true }, default_currency_code: "bhd" },
    { id: "ten_b", handle: "qa-pool-b", settings: { test_business: true }, default_currency_code: "bhd" },
  ], members: [], users: [], admins: [], products: [], created: [], audits: [], emitted: [], productCreates: 0, ...over }
  ;(globalThis as any).__owner = Object.fromEntries(w.products.map((p) => [p.id, p.owner]))
  ;(globalThis as any).__flagged = new Set()
  const c = { resolve: (k: string) => {
    if (k === TENANT_MODULE) return {
      listTenants: async (f: any) => w.tenants.filter((t) => t.handle === f.handle),
      listPlatformAdmins: async (f: any) => w.admins.filter((a) => a.user_id === f.user_id),
      listTenantMembers: async (f: any) => w.members.filter((m) => (!f.tenant_id || m.tenant_id === f.tenant_id) && (!f.actor_id || m.actor_id === f.actor_id)),
      createTenantMembers: async (x: any) => { const m = { id: `m${w.members.length}`, ...x }; w.members.push(m); w.created.push(x); return m },
      updateTenantMembers: async (x: any) => { Object.assign(w.members.find((m) => m.id === x.id), x) },
    }
    if (k === "product") return { listProducts: async (f: any) => w.products.filter((p) => p.handle === f.handle) }
    if (k === "user") return { listUsers: async (f: any) => w.users.filter((u) => u.email === f.email) }
    if (k === "__pg_connection__") return { transaction: async (fn: any) => fn({}) }
    return {}
  } }
  const deps = {
    createProduct: async () => { w.productCreates++; const p = { id: "prod_1", handle: FIXTURE.product_handle, owner: "ten_a" }; w.products.push(p); (globalThis as any).__owner[p.id] = "ten_a"; return p },
    createUser: async (_c: any, email: string) => { const u = { id: "user_1", email }; w.users.push(u); return u },
    emit: async (_c: any, id: string) => { w.emitted.push(id); return [{ status: "exists" }] },
    readPrice: async () => [{ sku: FIXTURE.sku, amounts: [{ currency_code: "bhd", amount: 300 }] }],
    insertAudit: async (_t: any, row: any) => { w.audits.push(row) },
  }
  return { w, c, deps }
}

describe("erp pool validation fixtures (qa-pool-a only)", () => {
  it("creates one product and one manager identity, and a second run changes nothing", async () => {
    const { w, c, deps } = world()
    const first: any = await ensureFixtures(c, {}, deps)
    expect(first).toMatchObject({ outcome: "ensured", product: { outcome: "created", price_ok: true }, identity: { outcome: "created", seat: "seated" } })
    const second: any = await ensureFixtures(c, {}, deps)
    expect(second).toMatchObject({ product: { outcome: "exists", product_id: "prod_1" }, identity: { outcome: "exists", seat: "already_seated" } })
    expect(w.productCreates).toBe(1)
    expect(w.users).toHaveLength(1)
    expect(w.members).toEqual([expect.objectContaining({ tenant_id: "ten_a", actor_id: "user_1", role: "manager" })])
    expect(w.audits).toHaveLength(1)
    expect(w.audits[0].result_summary.platform_admin_changed).toBe(false)
    expect(w.emitted).toEqual(["prod_1", "prod_1"])
  })
  it("uses a reserved test email, never touches qa-pool-b, and grants nothing platform-wide", async () => {
    const { w, c, deps } = world()
    await ensureFixtures(c, {}, deps)
    expect(FIXTURE.identity_email).toMatch(/@fixtures\.example\.test$/)
    expect(w.members.every((m) => m.tenant_id !== "ten_b")).toBe(true)
    expect(w.admins).toHaveLength(0)
    expect((globalThis as any).__flagged.has("user_1")).toBe(true)
  })
  it("refuses a wrong currency and an absent business, without creating anything", async () => {
    const usd = world({ tenants: [{ id: "ten_a", handle: "qa-pool-a", settings: { test_business: true }, default_currency_code: "usd" }] })
    expect((await ensureFixtures(usd.c, {}, usd.deps) as any).outcome).toBe("refused_currency")
    expect(usd.w.productCreates).toBe(0)
    const absent = world({ tenants: [] })
    expect((await ensureFixtures(absent.c, {}, absent.deps) as any).outcome).toBe("absent")
  })
  it("refuses a product handle owned by another business, a platform admin, a configured super admin and a user seated elsewhere", async () => {
    const taken = world({ products: [{ id: "prod_x", handle: FIXTURE.product_handle, owner: "ten_b" }] })
    expect((await ensureFixtures(taken.c, {}, taken.deps) as any).product).toMatchObject({ outcome: "refused", reason: "handle_taken_elsewhere" })
    expect(taken.w.productCreates).toBe(0)

    const admin = world({ users: [{ id: "user_9", email: FIXTURE.identity_email }], admins: [{ user_id: "user_9" }] })
    expect((await ensureFixtures(admin.c, {}, admin.deps) as any).identity).toMatchObject({ outcome: "refused", reason: "platform_admin" })
    expect(admin.w.members).toHaveLength(0)

    const sup = world()
    expect((await ensureFixtures(sup.c, { FOULAD_SUPERADMIN_EMAILS: FIXTURE.identity_email }, sup.deps) as any).identity).toMatchObject({ reason: "configured_super_admin" })

    const elsewhere = world({ users: [{ id: "user_9", email: FIXTURE.identity_email }], members: [{ id: "m0", tenant_id: "ten_b", actor_type: "user", actor_id: "user_9", role: "viewer" }] })
    expect((await ensureFixtures(elsewhere.c, {}, elsewhere.deps) as any).identity).toMatchObject({ outcome: "refused", reason: "seated_in_other_business" })
    expect(elsewhere.w.members).toHaveLength(1)
    expect(elsewhere.w.members[0].role).toBe("viewer")
  })
  it("lowers an over-privileged seat to manager and never leaves owner", async () => {
    const { w, c, deps } = world({ users: [{ id: "user_9", email: FIXTURE.identity_email }], members: [{ id: "m0", tenant_id: "ten_a", actor_type: "user", actor_id: "user_9", role: "owner" }] })
    expect(((await ensureFixtures(c, {}, deps)) as any).identity.seat).toBe("role_set")
    expect(w.members[0].role).toBe("manager")
  })
})
