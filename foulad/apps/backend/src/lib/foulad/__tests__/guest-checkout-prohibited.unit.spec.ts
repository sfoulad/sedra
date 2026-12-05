/**
 * Owner decision 2026-12-04 (ADR 0019 point 2, ADR 0016 superseded): guest checkout is prohibited across Sedra.
 * - checkout.settings.set refuses guest_checkout=true (preview and handler), whoever calls it (person, assistant, API client).
 * - checkout.settings.get reports guest_checkout=false and policy "sign_in_required" under v2.
 * - Offline and assisted sales: staff identification (ADR 0019 point 6) is for authenticated human staff only.
 */
const mockHas = jest.fn()
jest.mock("../scope", () => ({ TenantScope: { hasCustomer: (...a: any[]) => mockHas(...a) }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
const mockProven = jest.fn()
jest.mock("../customer-auth", () => ({ ...jest.requireActual("../customer-auth"), provenHolderOf: (...a: any[]) => mockProven(...a) }))
jest.mock("../shopper-phone/merchant-country", () => ({ merchantCountryOf: async () => "BH" }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { listCapabilities } from "../capabilities"
import { identifyStaffContact, requireStaffActor } from "../staff-identification"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
beforeEach(() => { delete process.env[FLAG]; mockProven.mockReset(); mockProven.mockResolvedValue(null); mockHas.mockReset(); mockHas.mockResolvedValue(true) })

const cap = (name: string) => listCapabilities().find((c) => c.name === name)!

const tenantContainer = (settings: any = { checkout: { guest_checkout: true } }, extra: Record<string, any> = {}) => {
  const updates: any[] = []
  const tenants = { retrieveTenant: async () => ({ id: "t1", settings, default_currency_code: "bhd" }), updateTenants: async (u: any) => { updates.push(u) } }
  return { updates, resolve: (k: string) => { if (k === TENANT_MODULE) return tenants; if (k in extra) return extra[k]; throw new Error(`unexpected ${k}`) } }
}
const ctxOf = (container: any, actor: any = { type: "user", id: "u1" }) => ({ container, tenantId: "t1", actor })

describe("checkout.settings.set refuses guest checkout (guest_checkout_prohibited)", () => {
  const set = cap("checkout.settings.set")
  it("the schema still accepts true, false, null and absence (additive); the handler decides", () => {
    for (const v of [true, false, null, undefined]) expect(set.input.safeParse(v === undefined ? {} : { guest_checkout: v }).success).toBe(true)
  })
  it("preview and handler refuse true in every mode, with the reason and the en/ar message; nothing is stored", async () => {
    for (const flag of [undefined, "qa", "1"]) {
      if (flag) process.env[FLAG] = flag; else delete process.env[FLAG]
      const c = tenantContainer()
      await expect(set.preview!(ctxOf(c) as any, { guest_checkout: true } as any)).rejects.toMatchObject({ code: "forbidden", details: { reason: "guest_checkout_prohibited" } })
      const err: any = await set.handler(ctxOf(c) as any, { guest_checkout: true } as any).catch((e: any) => e)
      expect(err.details.reason).toBe("guest_checkout_prohibited")
      const j = err.toJSON()
      expect(j.user_message.en).toMatch(/Guest checkout is not allowed on Sedra/); expect(j.user_message.ar).toMatch(/الشراء كضيف غير مسموح/)
      expect(c.updates).toEqual([])
    }
  })
  it("an AI connection or API client has no other way in: the refusal does not depend on the actor", async () => {
    process.env[FLAG] = "1"
    for (const actor of [{ type: "api_client", id: "k1" }, { type: "system", id: "ai" }, { type: "device", id: "d1" }]) {
      await expect(set.handler(ctxOf(tenantContainer(), actor) as any, { guest_checkout: true } as any)).rejects.toMatchObject({ details: { reason: "guest_checkout_prohibited" } })
    }
    expect(set.humanApproval).toBe(true)
  })
  it("omitting guest_checkout returns the current policy and changes nothing", async () => {
    process.env[FLAG] = "1"
    const c = tenantContainer()
    const out: any = await set.handler(ctxOf(c) as any, {} as any)
    expect(out).toMatchObject({ guest_checkout: false, sign_in_required: true, policy: "sign_in_required", stored_guest_setting_ignored: true })
    expect(c.updates).toEqual([])
  })
})

describe("checkout.settings.get reports the prohibition", () => {
  const get = cap("checkout.settings.get")
  it("v2: guest_checkout false and policy sign_in_required, even over a stored true", async () => {
    process.env[FLAG] = "1"
    const out: any = await get.handler(ctxOf(tenantContainer()) as any, {} as any)
    expect(out).toMatchObject({ guest_checkout: false, sign_in_required: true, policy: "sign_in_required", guest_checkout_prohibited: true, source: "platform" })
  })
  it("flag off keeps today's answer (rollback), plus the additive fields: the prohibition takes effect when the flag is 1", async () => {
    const out: any = await get.handler(ctxOf(tenantContainer()) as any, {} as any)
    expect(out).toMatchObject({ guest_checkout: true, policy: "guest_allowed_until_v2", guest_checkout_prohibited: true })
  })
})

describe("staff identification (offline and assisted sales)", () => {
  it("requireStaffActor: only an authenticated person (user); never an API client, device, system actor or nothing", () => {
    expect(() => requireStaffActor({ type: "user" })).not.toThrow()
    for (const a of [{ type: "api_client" }, { type: "device" }, { type: "system" }, {}, null, undefined]) {
      expect(() => requireStaffActor(a as any)).toThrow(expect.objectContaining({ details: { reason: "staff_only" } }))
    }
  })
  const pg = (rows: any[]) => ({ resolve: (k: string) => { if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async () => ({ rows }) }; throw new Error(k) } })
  it("needs a phone or an email: with neither it refuses with staff_identification_required", async () => {
    for (const contact of [undefined, null, {}, { name: "Sam" }, { email: "  ", phone: " " }]) {
      await expect(identifyStaffContact(pg([]), "t1", contact as any)).rejects.toMatchObject({ details: { reason: "staff_identification_required" } })
    }
  })
  it("an unverified contact is recorded as staff_recorded and linked to nobody", async () => {
    const out = await identifyStaffContact(pg([]), "t1", { name: "Sam K", email: "Sam@Example.com", phone: "+973 3600 1234" })
    expect(out).toMatchObject({ identity: "staff_recorded", customer_id: null, matched_by: null, email: "sam@example.com", name: "Sam K" })
  })
  it("an email that is a PROVEN contact of a customer links the order to that customer", async () => {
    mockProven.mockResolvedValue("cus_1")
    expect(await identifyStaffContact(pg([]), "t1", { email: "sara@gmail.com" })).toMatchObject({ identity: "customer", customer_id: "cus_1", matched_by: "email" })
  })
  it("a phone that is a VERIFIED production number of one customer links; an unverified or test-number row does not; two holders are ambiguous", async () => {
    const verified = (cid: string) => ({ provider: "sedra_phone", customer_id: cid, user_metadata: { phone_e164: "+97333123456", phone_verified_at: "2026-12-01T00:00:00Z", phone_production: true } })
    expect(await identifyStaffContact(pg([verified("cus_2")]), "t1", { phone: "33123456" })).toMatchObject({ identity: "customer", customer_id: "cus_2", matched_by: "phone", phone: "+97333123456" })
    const unverified = { provider: "sedra_phone", customer_id: "cus_3", user_metadata: { phone_e164: "+97333123456" } }
    expect(await identifyStaffContact(pg([unverified]), "t1", { phone: "33123456" })).toMatchObject({ identity: "staff_recorded", customer_id: null })
    expect(await identifyStaffContact(pg([verified("cus_2"), verified("cus_4")]), "t1", { phone: "33123456" })).toMatchObject({ identity: "staff_recorded", customer_id: null })
  })
  it("two contacts that point at DIFFERENT customers are ambiguous: nothing is linked", async () => {
    mockProven.mockResolvedValue("cus_1")
    const row = { provider: "sedra_phone", customer_id: "cus_2", user_metadata: { phone_e164: "+97333123456", phone_verified_at: "2026-12-01T00:00:00Z", phone_production: true } }
    expect(await identifyStaffContact(pg([row]), "t1", { email: "sara@gmail.com", phone: "33123456" })).toMatchObject({ identity: "staff_recorded", customer_id: null })
  })
  it("Guardian B1: a verified customer of ANOTHER business is not linked, and the result is indistinguishable from no match", async () => {
    const row = { provider: "sedra_phone", customer_id: "cus_other", user_metadata: { phone_e164: "+97333123456", phone_verified_at: "2026-12-01T00:00:00Z", phone_production: true } }
    const contact = { name: "Sam K", email: "sara@gmail.com", phone: "33123456" }
    // No match at all.
    const none = await identifyStaffContact(pg([]), "t1", contact)
    // A verified match (by email and by phone) of a customer this business does NOT have.
    mockProven.mockResolvedValue("cus_other"); mockHas.mockResolvedValue(false)
    const other = await identifyStaffContact(pg([row]), "t1", contact)
    expect(other).toEqual(none)
    expect(other).toMatchObject({ identity: "staff_recorded", customer_id: null, matched_by: null })
    expect(mockHas).toHaveBeenCalledWith(expect.anything(), "t1", "cus_other")
    const phoneOnly = await identifyStaffContact(pg([row]), "t1", { name: "Sam K", phone: "33123456" })
    expect(phoneOnly).toEqual(await identifyStaffContact(pg([]), "t1", { name: "Sam K", phone: "33123456" }))
  })
  it("Guardian B1: a verified customer of THIS business is linked", async () => {
    mockProven.mockResolvedValue("cus_mine"); mockHas.mockResolvedValue(true)
    expect(await identifyStaffContact(pg([]), "t1", { email: "sara@gmail.com" })).toMatchObject({ identity: "customer", customer_id: "cus_mine", matched_by: "email" })
    expect(mockHas).toHaveBeenCalledWith(expect.anything(), "t1", "cus_mine")
  })
  it("a phone that does not parse is kept as typed and never matches", async () => {
    expect(await identifyStaffContact(pg([]), "t1", { phone: "call me" })).toMatchObject({ identity: "staff_recorded", phone: "call me" })
  })
})

describe("orders.create: the offline path is for authenticated staff", () => {
  const create = cap("orders.create")
  const items = [{ variant_id: "v1", quantity: 1 }]
  it("a typed contact from an API client, a device or an AI connection is refused (staff_only); preview too", async () => {
    for (const actor of [{ type: "api_client", id: "k1" }, { type: "device", id: "d1" }, { type: "system", id: "ai" }]) {
      await expect(create.preview!(ctxOf(tenantContainer(), actor) as any, { items, contact: { phone: "33123456" } } as any)).rejects.toMatchObject({ details: { reason: "staff_only" } })
    }
  })
  it("staff with neither phone nor email: staff_identification_required at proposal time", async () => {
    await expect(create.preview!(ctxOf(pgTenant()) as any, { items, contact: { name: "Sam" } } as any)).rejects.toMatchObject({ details: { reason: "staff_identification_required" } })
    await expect(create.preview!(ctxOf(pgTenant()) as any, { items } as any)).rejects.toMatchObject({ details: { reason: "staff_identification_required" } })
  })
  it("staff with a contact, or any actor selecting an existing customer_id, gets a preview; sending contact and guest together is invalid", async () => {
    expect(await create.preview!(ctxOf(pgTenant()) as any, { items, contact: { email: "a@example.com" } } as any)).toMatchObject({ items: 1 })
    expect(await create.preview!(ctxOf(pgTenant(), { type: "api_client", id: "k1" }) as any, { items, customer_id: "cus_1" } as any)).toMatchObject({ customer: "cus_1" })
    expect(create.input.safeParse({ items, contact: { phone: "1" }, guest: { phone: "1" } }).success).toBe(false)
    expect(create.input.safeParse({ items, guest: { phone: "33123456" } }).success).toBe(true) // deprecated alias still accepted
  })
  function pgTenant() { return { resolve: (k: string) => { if (k === TENANT_MODULE) return { retrieveTenant: async () => ({ id: "t1" }) }; if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async () => ({ rows: [] }) }; throw new Error(k) } } }
})
