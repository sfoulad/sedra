/**
 * Owner decision 2026-12-04, option A (interim, until the next Apple build adds a customer picker and a controlled walk-in process):
 * staff-assisted bookings are never a way round the prohibition of online guest checkout.
 * - API credentials, AI connections and devices: customer_id only (a customer already linked to the business); contact and guest are staff_only.
 * - Signed-in staff: contact (guest is its alias, the shipped app sends it) resolved like orders.create; no verified linked match records the
 *   booking as staff_recorded with an identical response. A staff_recorded booking never takes an online payment and no shopper route reaches it.
 */
const mockHas = jest.fn()
jest.mock("../scope", () => ({ TenantScope: { hasCustomer: (...a: any[]) => mockHas(...a) }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
const mockProven = jest.fn()
jest.mock("../customer-auth", () => ({ ...jest.requireActual("../customer-auth"), provenHolderOf: (...a: any[]) => mockProven(...a) }))
jest.mock("../shopper-phone/merchant-country", () => ({ merchantCountryOf: async () => "BH" }))
jest.mock("../onboarding/verification", () => ({ assertCanTransact: async () => undefined }))
const mockCreateHold = jest.fn()
const mockConfirmHold = jest.fn()
jest.mock("../booking/engine", () => ({ ...jest.requireActual("../booking/engine"), createHold: (...a: any[]) => mockCreateHold(...a), confirmHold: (...a: any[]) => mockConfirmHold(...a) }))
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { listCapabilities } from "../capabilities"
import { REASON_USER_MESSAGE } from "../errors"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const actual = jest.requireActual("../booking/engine")
const cap = (name: string) => listCapabilities().find((c) => c.name === name)!
const SVC = "bsvc_" + "0".repeat(26), LOC = "bloc_" + "0".repeat(26), BKG = "bkg_" + "0".repeat(26)
const base = { service_id: SVC, location_id: LOC, starts_at: "2026-12-10T10:00:00+03:00" }

const pgRows = (rows: any[] = []) => ({ raw: jest.fn(async () => ({ rows })) })
const container = (booking: any = null) => ({
  resolve: (k: string) => {
    if (k === ContainerRegistrationKeys.PG_CONNECTION) return pgRows()
    if (k === BOOKING_MODULE) return { listBookings: async () => (booking ? [booking] : []) }
    throw new Error(`unexpected ${k}`)
  },
})
const person = { type: "user", id: "usr_1" }
const apiClient = { type: "api_client", id: "key_1", kind: "integration" }
const aiConnection = { type: "api_client", id: "key_2", kind: "ai_assistant" }
const device = { type: "device", id: "dev_1" }
const ctxOf = (actor: any, channel: string, c: any = container()) => ({ container: c, tenantId: "t1", actor, channel }) as any

beforeEach(() => {
  mockHas.mockReset(); mockHas.mockResolvedValue(true)
  mockProven.mockReset(); mockProven.mockResolvedValue(null)
  // The mocked engine returns the booking as the real one would store it.
  mockCreateHold.mockReset(); mockCreateHold.mockImplementation(async (_c: any, inp: any) => ({
    booking: { id: BKG, tenant_id: "t1", status: "hold", customer_id: inp.customerId ?? null, guest: inp.guest ? { ...inp.guest, ...(inp.staffRecorded ? { identity: "staff_recorded" } : {}), token_hash: null } : null },
    replayed: false, access_token: null,
  }))
  mockConfirmHold.mockReset(); mockConfirmHold.mockResolvedValue({ booking: { id: BKG, tenant_id: "t1", customer_id: "cus_1", status: "confirmed" } })
})

const refusal = { code: "conflict", status: 409, details: { reason: "customer_identification_required" } }
const staffOnly = { code: "forbidden", status: 403, details: { reason: "staff_only" } }

describe("bookings.hold: API credentials, AI connections and devices", () => {
  const hold = cap("bookings.hold")
  it("the schema still accepts guest and contact (additive), but not both", () => {
    expect(hold.input.safeParse({ ...base, guest: { name: "Sam" } }).success).toBe(true)
    expect(hold.input.safeParse({ ...base, contact: { phone: "33123456" } }).success).toBe(true)
    expect(hold.input.safeParse({ ...base, contact: { phone: "33123456" }, guest: { name: "Sam" } }).success).toBe(false)
  })
  it("guest or contact gets 403 staff_only, even next to a linked customer_id; nothing is held", async () => {
    for (const [actor, channel] of [[apiClient, "rest"], [aiConnection, "mcp"], [device, "device"]] as const) {
      await expect(hold.handler(ctxOf(actor, channel), { ...base, guest: { name: "Walk In", phone: "33123456" } } as any)).rejects.toMatchObject(staffOnly)
      await expect(hold.handler(ctxOf(actor, channel), { ...base, contact: { email: "sara@gmail.com" } } as any)).rejects.toMatchObject(staffOnly)
      await expect(hold.handler(ctxOf(actor, channel), { ...base, customer_id: "cus_1", guest: { name: "Walk In" } } as any)).rejects.toMatchObject(staffOnly)
    }
    expect(mockCreateHold).not.toHaveBeenCalled()
  })
  it("a linked customer_id succeeds; a customer_id that is not linked, or none, is refused (no contact fallback)", async () => {
    for (const [actor, channel] of [[apiClient, "rest"], [aiConnection, "mcp"], [device, "device"]] as const) {
      const out: any = await hold.handler(ctxOf(actor, channel), { ...base, customer_id: "cus_1" } as any)
      expect(out.booking.customer).toEqual({ customer_id: "cus_1" })
      expect(mockCreateHold).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ customerId: "cus_1", guest: null, staffRecorded: false }))
      mockHas.mockResolvedValueOnce(false)
      await expect(hold.handler(ctxOf(actor, channel), { ...base, customer_id: "cus_9" } as any)).rejects.toMatchObject(refusal)
      await expect(hold.handler(ctxOf(actor, channel), { ...base } as any)).rejects.toMatchObject(refusal)
    }
  })
})

describe("bookings.hold: signed-in staff (the rule of orders.create)", () => {
  const hold = cap("bookings.hold")
  const appGuest = { name: "Sara K", phone: "33123456", email: "sara@gmail.com" }
  it("an app-style guest that matches no verified customer is recorded as staff_recorded with the typed contact; no customer, no link", async () => {
    const out: any = await hold.handler(ctxOf(person, "app"), { ...base, guest: appGuest } as any)
    expect(mockCreateHold).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ customerId: null, staffRecorded: true, createdBy: "user:usr_1", guest: { name: "Sara K", email: "sara@gmail.com", phone: "+97333123456" } }))
    expect(out.booking).toMatchObject({ identity: "staff_recorded", payment_collection_id: undefined })
    expect(mockHas).not.toHaveBeenCalled() // no customer was even looked up: nothing to link
  })
  it("a contact matching ANOTHER business's customer gives a response identical to no match, and nothing is linked", async () => {
    const run = async (holder: string | null) => {
      mockProven.mockResolvedValue(holder); mockHas.mockResolvedValue(false)
      mockCreateHold.mockClear()
      const out = await hold.handler(ctxOf(person, "app"), { ...base, guest: appGuest } as any)
      return { out: JSON.stringify(out), call: JSON.stringify(mockCreateHold.mock.calls[0][1]) }
    }
    const noMatch = await run(null)
    const otherBusiness = await run("cus_9")
    expect(otherBusiness).toEqual(noMatch)
    expect(JSON.parse(noMatch.out).booking.identity).toBe("staff_recorded")
  })
  it("a contact (or its guest alias) matching the business's own customer links to it, with no guest stored", async () => {
    mockProven.mockResolvedValue("cus_1")
    for (const input of [{ contact: { email: "sara@gmail.com" } }, { guest: appGuest }]) {
      mockCreateHold.mockClear()
      const out: any = await hold.handler(ctxOf(person, "app"), { ...base, ...input } as any)
      expect(mockCreateHold).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ customerId: "cus_1", guest: null, staffRecorded: false }))
      expect(out.booking).toMatchObject({ identity: "customer", customer: { customer_id: "cus_1" } })
    }
  })
  it("a phone or an email is required (staff_identification_required), also in dry_run", async () => {
    await expect(hold.handler(ctxOf(person, "app"), { ...base, guest: { name: "Sam" } } as any)).rejects.toMatchObject({ details: { reason: "staff_identification_required" } })
    await expect(hold.handler(ctxOf(person, "app"), { ...base } as any)).rejects.toMatchObject({ details: { reason: "staff_identification_required" } })
    await expect(hold.preview!(ctxOf(person, "app"), { ...base, guest: { name: "Sam" } } as any)).rejects.toMatchObject({ details: { reason: "staff_identification_required" } })
  })
  it("a customer_id that is not linked to this business is refused", async () => {
    mockHas.mockResolvedValue(false)
    await expect(hold.handler(ctxOf(person, "app"), { ...base, customer_id: "cus_9" } as any)).rejects.toMatchObject(refusal)
  })
  it("the refusal carries en and ar messages", () => {
    expect(REASON_USER_MESSAGE.customer_identification_required.en).toMatch(/customer/)
    expect(REASON_USER_MESSAGE.staff_recorded_no_online_payment.ar).toMatch(/عبر الإنترنت/)
  })
})

describe("createHold: the last stop for every merchant-side caller", () => {
  const input = (over: any = {}) => ({ serviceId: "svc_1", locationId: "loc_1", startsAt: new Date("2026-12-10T07:00:00Z"), createdBy: "user:u", customerId: null, guest: null, ...over })
  const c = () => ({ tenantId: "t1", container: container() }) as any
  it("refuses guest details that are not a staff_recorded booking of a signed-in staff member, on every non-online channel", async () => {
    for (const channel of ["app", "rest", "mcp", "sedra_ai", "workflow", "device", "admin", "test"]) {
      await expect(actual.createHold(c(), input({ channel, guest: { name: "Walk In", phone: "+97333123456" } }))).rejects.toMatchObject(refusal)
      await expect(actual.createHold(c(), input({ channel, staffRecorded: true, createdBy: "api_client:k", guest: { name: "x", phone: "+97333123456" } }))).rejects.toMatchObject(refusal)
      await expect(actual.createHold(c(), input({ channel, staffRecorded: true, guest: { name: "x" } }))).rejects.toMatchObject(refusal)
    }
  })
  it("refuses no customer, and a customer not linked to the business", async () => {
    await expect(actual.createHold(c(), input({ channel: "rest" }))).rejects.toMatchObject(refusal)
    mockHas.mockResolvedValue(false)
    await expect(actual.createHold(c(), input({ channel: "rest", customerId: "cus_9", createdBy: "api_client:k" }))).rejects.toMatchObject(refusal)
  })
  it("an idempotent replay for a linked customer still replays", async () => {
    const prev = { id: "bk_1", service_id: "svc_1", starts_at: new Date("2026-12-10T07:00:00Z"), customer_id: "cus_1" }
    const out = await actual.createHold({ tenantId: "t1", container: container(prev) }, input({ channel: "rest", customerId: "cus_1", idempotencyKey: "k" }))
    expect(out).toMatchObject({ replayed: true, booking: { id: "bk_1" } })
  })
})

describe("bookings.confirm", () => {
  const confirm = cap("bookings.confirm")
  const hold = (over: any = {}) => ({ id: BKG, tenant_id: "t1", status: "hold", customer_id: "cus_1", ...over })
  const recorded = (over: any = {}) => hold({ customer_id: null, guest: { name: "Sara", phone: "+97333123456", identity: "staff_recorded", token_hash: null }, ...over })
  it("the schema is unchanged: only id and accept_policy", () => {
    expect(confirm.input.safeParse({ id: BKG, accept_policy: true }).success).toBe(true)
    expect(confirm.input.safeParse({ id: BKG, guest: { name: "x" } }).success).toBe(false)
  })
  it("a hold of a linked customer confirms for staff, an API credential, an AI connection and a device", async () => {
    for (const [actor, channel] of [[person, "app"], [apiClient, "rest"], [aiConnection, "mcp"], [device, "device"]] as const) {
      await confirm.handler(ctxOf(actor, channel, container(hold())), { id: BKG } as any)
    }
    expect(mockConfirmHold).toHaveBeenCalledTimes(4)
    expect(mockConfirmHold).toHaveBeenLastCalledWith(expect.anything(), BKG, expect.any(String), expect.objectContaining({ staff: true }))
  })
  it("a hold whose customer is no longer linked is refused", async () => {
    mockHas.mockResolvedValue(false)
    await expect(confirm.handler(ctxOf(person, "app", container(hold())), { id: BKG } as any)).rejects.toMatchObject(refusal)
    expect(mockConfirmHold).not.toHaveBeenCalled()
  })
  it("a staff_recorded booking is confirmed by signed-in staff only", async () => {
    await confirm.handler(ctxOf(person, "app", container(recorded())), { id: BKG } as any)
    expect(mockConfirmHold).toHaveBeenCalledTimes(1)
    for (const [actor, channel] of [[apiClient, "rest"], [aiConnection, "mcp"], [device, "device"]] as const) {
      await expect(confirm.handler(ctxOf(actor, channel, container(recorded())), { id: BKG } as any)).rejects.toMatchObject(refusal)
    }
    expect(mockConfirmHold).toHaveBeenCalledTimes(1)
  })
  it("a guest hold made before this rule (no identity marker) is refused for everyone, and nothing is attached to a customer", async () => {
    const legacy = () => container(hold({ customer_id: null, guest: { name: "Old guest", phone: "+97333123456", token_hash: "x" } }))
    for (const [actor, channel] of [[person, "app"], [apiClient, "rest"]] as const) {
      await expect(confirm.handler(ctxOf(actor, channel, legacy()), { id: BKG } as any)).rejects.toMatchObject(refusal)
    }
    expect(mockConfirmHold).not.toHaveBeenCalled()
  })
})

describe("a staff_recorded booking never takes an online payment, and is not reachable online", () => {
  const recorded = { id: BKG, tenant_id: "t1", status: "hold", customer_id: null, payment_mode: "deposit", payment_collection_id: "pc_1", deposit_amount: "2.5", guest: { name: "Sara", phone: "+97333123456", identity: "staff_recorded", token_hash: null } }
  const noPay = { code: "conflict", status: 409, details: { reason: "staff_recorded_no_online_payment" } }
  it("startPayment (deposit checkout) is refused before anything else, with the reason", async () => {
    const spy = { tenantId: "t1", container: { resolve: (k: string) => { throw new Error(`touched ${k}`) } } } as any
    await expect(actual.startPayment(spy, recorded, "pp_x", ["pp_x"])).rejects.toMatchObject(noPay)
    const err: any = await actual.startPayment(spy, recorded, "pp_x", ["pp_x"]).catch((e: any) => e)
    expect(err.toJSON().user_message.en).toMatch(/cannot be paid online/)
  })
  it("the shopper's own (online) confirmation is refused", async () => {
    const c = { tenantId: "t1", container: container(recorded) } as any
    await expect(actual.confirmHold(c, BKG, "customer:cus_1", { online: true, acceptPolicy: true })).rejects.toMatchObject(noPay)
  })
  it("a staff confirmation of a deposit booking never touches the payment module (no online money)", async () => {
    const c = { tenantId: "t1", container: { resolve: (k: string) => {
      if (k === BOOKING_MODULE) return { listBookings: async () => [{ ...recorded, hold_expires_at: null, policy_snapshot: {} }] }
      if (k === Modules.PAYMENT) throw new Error("payment module used")
      throw new Error(`stop:${k}`)
    } } } as any
    await expect(actual.confirmHold(c, BKG, "user:usr_1", { staff: true })).rejects.toThrow(/^stop:/) // past the payment branch, into the transition
  })
})
