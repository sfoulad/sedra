/**
 * Guest checkout audit (owner G1, 2026-12-03): the platform admin sees, in one read-only report, the production businesses
 * that explicitly allow guest checkout, before customer authentication v2 is switched on for every business.
 */
// The capability catalog loads every capability module; these are not under test here (as in mcp-merchant-only).
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => [], stockLocationIds: async () => [] }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../push", () => ({ notifyUsers: jest.fn(async () => ({ sent: 0 })) }))
jest.mock("../onboarding/policy", () => ({ getPolicy: async () => ({ phone_requirement: "off" }) }))
const actorFromUser = jest.fn()
jest.mock("../actor", () => ({ ...jest.requireActual("../actor"), actorFromUser: (...a: any[]) => actorFromUser(...a) }))
import { guestCheckoutAudit } from "../guest-checkout-audit"
import { listCapabilities } from "../capabilities"
import { TENANT_MODULE } from "../../../modules/tenant"
import { GET as adminGET } from "../../../api/admin/foulad/checkout/guest-audit/route"

// No database in this fixture: the deletion marker lookup (real SQL, covered by the real-PostgreSQL account-deletion specs) is stubbed to "not deleted".
jest.mock("../account-deleted", () => ({ isAccountDeleted: async () => false, assertAccountActive: async () => undefined, markedAmong: async () => new Set() }))

const tenants = [
  { id: "ten_b", handle: "bakery", name: "Bakery", status: "active", settings: { checkout: { guest_checkout: true } } },
  { id: "ten_a", handle: "atelier", name: "Atelier", status: "suspended", settings: JSON.stringify({ checkout: { guest_checkout: true } }) },
  { id: "ten_c", handle: "cafe", name: "Cafe", status: "active", settings: { checkout: { guest_checkout: false } } },
  { id: "ten_d", handle: "deli", name: "Deli", status: "active", settings: {} },
  { id: "ten_e", handle: "electro", name: "Electro", status: "active", settings: null },
  { id: "ten_q", handle: "qa-shop", name: "QA Shop", status: "active", settings: { checkout: { guest_checkout: true } } },
  { id: "ten_t", handle: "demo", name: "Demo", status: "active", settings: { test_business: true, checkout: { guest_checkout: true } } },
  { id: "ten_s", handle: "stringy", name: "Stringy", status: "active", settings: { checkout: { guest_checkout: "true" } } },
]
const container = () => ({ resolve: (k: string) => { if (k === TENANT_MODULE) return { listTenants: async () => tenants }; throw new Error(`no ${k}`) } })

describe("guest checkout audit", () => {
  it("lists only production businesses whose guest checkout is explicitly true, sorted by handle; QA and test businesses are excluded", async () => {
    const r = await guestCheckoutAudit(container(), new Date("2026-12-03T20:00:00Z"))
    expect(r.businesses).toEqual([
      { id: "ten_a", handle: "atelier", name: "Atelier", status: "suspended" },
      { id: "ten_b", handle: "bakery", name: "Bakery", status: "active" },
    ])
    expect(r).toMatchObject({ generated_at: "2026-12-03T20:00:00.000Z", truncated: false, checked: 6, count: 2, sign_in_required_explicitly: 1, platform_default: 3 })
  })
  it("is a read-only, platform-admin-only capability (never offered to merchants or AI connections)", () => {
    const cap: any = listCapabilities().find((c: any) => c.name === "platform.guest_checkout_audit")
    expect(cap).toMatchObject({ action: "read", platformOnly: true, tenantScoped: false })
  })
})

describe("web admin (api.sedra.one/app, Sedra page, Guest checkout tab)", () => {
  const call = async (auth: any) => {
    let status = 200, body: any
    const res: any = { status(s: number) { status = s; return res }, json(b: any) { body = b; return res }, setHeader() {} }
    await adminGET({ auth_context: auth, scope: container() } as any, res)
    return { status, body }
  }
  it("serves the same report to a platform administrator", async () => {
    actorFromUser.mockResolvedValue({ platformAdmin: true, memberships: {} })
    const r = await call({ actor_type: "user", actor_id: "user_admin" })
    expect(r.status).toBe(200)
    expect(r.body.businesses.map((b: any) => b.handle)).toEqual(["atelier", "bakery"])
  })
  it("refuses a merchant admin user and any non-user session", async () => {
    actorFromUser.mockResolvedValue({ platformAdmin: false, memberships: { ten_b: "owner" } })
    const merchant = await call({ actor_type: "user", actor_id: "user_m" })
    expect(merchant.status).toBe(403); expect(merchant.body.businesses).toBeUndefined()
    const other = await call({ actor_type: "api_client", actor_id: "apic_1" })
    expect(other.status).toBe(401); expect(other.body.businesses).toBeUndefined()
  })
})
