/**
 * D15 (owner 2026-12-02), extended by the owner decision of 2026-12-04 (guest checkout is prohibited): every ONLINE booking step
 * (hold, confirm, payment, reschedule), free bookings included, needs a signed-in customer. Behind SEDRA_CUSTOMER_AUTH_V2:
 * off, guests act with their booking token as before (rollback, ADR 0016).
 */
jest.mock("../onboarding/verification", () => ({ assertCanTransact: async () => undefined }))
jest.mock("../sandbox-only", () => ({ assertSandboxProviderAllowed: async () => undefined }))
jest.mock("../checkout-policy", () => ({
  liveSignInMethods: () => ({ email: false, apple: false, google: true, phone: true }),
  signInRefusal: (reason: string, methods: any) => ({ status: 401, body: { ok: false, code: "sign_in_required", message: "Please sign in to complete your order.", error: { details: { reason, sign_in_methods: methods }, user_message: { en: "Sign in to place your order", ar: "سجّل الدخول لإتمام طلبك" } } } }),
}))
jest.mock("../onboarding/commercial-gate", () => ({ cartOfPaymentCollection: async (_c: any, id: string) => (id === "pc_cart" ? "cart_1" : null) }))
import crypto from "crypto"
import { BOOKING_MODULE } from "../../../modules/booking"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { assertBookingCustomer, attachGuestBookingForCustomer, needsPayment } from "../booking/payment-sign-in"
import { confirmHold, createHold, startPayment } from "../booking/engine"
import { checkoutSignInSessionGuard } from "../checkout-sign-in-guards"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
beforeEach(() => { delete process.env[FLAG] })
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const guestBooking = (over: any = {}) => ({ id: "bkg_1", tenant_id: "ten_1", status: "hold", payment_mode: "deposit", customer_id: null, guest: { name: "Sam", token_hash: sha("tok") }, payment_collection_id: "pc_book", deposit_amount: "5", currency_code: "bhd", ...over })

describe("assertBookingCustomer", () => {
  it("flag off: nobody is required", async () => {
    await expect(assertBookingCustomer({}, guestBooking(), null)).resolves.toBeUndefined()
  })
  it("flag on: any online booking (deposit, full or free) needs the signed-in owner; a guest booking never proceeds", async () => {
    process.env[FLAG] = "1"
    await expect(assertBookingCustomer({}, guestBooking(), null)).rejects.toMatchObject({ code: "unauthenticated", details: expect.objectContaining({ reason: "sign_in_required" }) })
    await expect(assertBookingCustomer({}, guestBooking({ payment_mode: "full" }), null)).rejects.toBeDefined()
    await expect(assertBookingCustomer({}, guestBooking({ customer_id: "cus_1" }), "cus_1")).resolves.toBeUndefined()
    await expect(assertBookingCustomer({}, guestBooking({ customer_id: "cus_1" }), "cus_2")).rejects.toMatchObject({ code: "not_found" })
    await expect(assertBookingCustomer({}, guestBooking({ payment_mode: "none" }), null)).rejects.toMatchObject({ code: "unauthenticated", details: expect.objectContaining({ reason: "sign_in_required" }) })
    await expect(assertBookingCustomer({}, guestBooking({ payment_mode: "none", customer_id: "cus_1" }), "cus_1")).resolves.toBeUndefined()
    expect(needsPayment({ payment_mode: "none" })).toBe(false)
  })
})

describe("a guest hold follows the person who signs in", () => {
  // pg fake: the update is a compare-and-set on customer_id IS NULL; `taken` simulates another request winning the race.
  const container = (taken = false) => { const updates: any[] = []; return { updates, resolve: (k: string) => { if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async (sql: string, p: any[]) => { updates.push({ sql, p }); return { rows: taken || !/customer_id is null/.test(sql) ? [] : [{ id: p[2] }] } } }; throw new Error(k) } } }
  it("flag on: the booking token plus a signed-in customer attach the hold; a wrong token, or no customer, do not", async () => {
    process.env[FLAG] = "1"
    const c = container()
    await expect(attachGuestBookingForCustomer(c, guestBooking(), null, "tok")).rejects.toMatchObject({ code: "unauthenticated" })
    await expect(attachGuestBookingForCustomer(c, guestBooking(), "cus_1", "wrong")).rejects.toMatchObject({ code: "not_found" })
    expect(c.updates).toEqual([])
    const b = await attachGuestBookingForCustomer(c, guestBooking(), "cus_1", "tok")
    expect(b.customer_id).toBe("cus_1")
    expect(c.updates).toHaveLength(1)
    expect(c.updates[0].sql).toMatch(/where id = \? and customer_id is null/)
    expect(c.updates[0].p).toEqual(["cus_1", "customer:cus_1", "bkg_1"])
  })
  it("another customer's booking is never taken over, even with a token", async () => {
    process.env[FLAG] = "1"
    await expect(attachGuestBookingForCustomer(container(), guestBooking({ customer_id: "cus_9" }), "cus_1", "tok")).rejects.toMatchObject({ code: "not_found" })
  })
  it("a lost race (the booking was taken between the read and the update) is refused, not overwritten", async () => {
    process.env[FLAG] = "1"
    await expect(attachGuestBookingForCustomer(container(true), guestBooking(), "cus_1", "tok")).rejects.toMatchObject({ code: "not_found" })
  })
  it("flag off: nothing is attached", async () => {
    const c = container()
    expect((await attachGuestBookingForCustomer(c, guestBooking(), "cus_1", "tok")).customer_id).toBeNull()
    expect(c.updates).toEqual([])
  })
})

describe("engine: the last stop for any caller", () => {
  it("flag on: starting a payment on a guest booking is refused before a payment session is created", async () => {
    process.env[FLAG] = "1"
    const createPaymentSession = jest.fn()
    const c = { tenantId: "ten_1", container: { resolve: (k: string) => { if (k === Modules.PAYMENT) return { createPaymentSession }; throw new Error(k) } } }
    await expect(startPayment(c as any, guestBooking(), "pp_sandbox", ["pp_sandbox"])).rejects.toMatchObject({ details: { reason: "sign_in_required" } })
    expect(createPaymentSession).not.toHaveBeenCalled()
  })
  it("flag on: confirming a guest deposit booking never authorises or captures a payment", async () => {
    process.env[FLAG] = "1"
    const authorize = jest.fn(), capture = jest.fn()
    const c = { tenantId: "ten_1", container: { resolve: (k: string) => {
      if (k === BOOKING_MODULE) return { listBookings: async () => [guestBooking({ hold_expires_at: null, policy_snapshot: {} })] }
      if (k === Modules.PAYMENT) return { listPaymentCollections: async () => [{ payment_sessions: [{ id: "ps_1" }] }], authorizePaymentSession: authorize, capturePayment: capture }
      throw new Error(k)
    } } }
    await expect(confirmHold(c as any, "bkg_1", "guest", { acceptPolicy: true })).rejects.toMatchObject({ details: { reason: "sign_in_required" } })
    expect(authorize).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled()
  })
})

describe("engine: online holds and confirmations need a customer (owner 2026-12-04), free bookings included", () => {
  const hold = (channel: string, customerId: string | null) => ({ serviceId: "svc_1", startsAt: new Date("2027-01-01T10:00:00Z"), channel, customerId, guest: customerId ? undefined : { name: "Sam" } })
  const spyContainer = () => { const resolved: string[] = []; return { resolved, c: { tenantId: "ten_1", container: { resolve: (k: string) => { resolved.push(k); throw new Error(`stop:${k}`) } } } } }
  it("flag on: a website or marketplace hold with no customer is refused before any booking work; staff channels need an identified linked customer (no guest path)", async () => {
    process.env[FLAG] = "1"
    for (const channel of ["website", "marketplace"]) {
      const { c, resolved } = spyContainer()
      await expect(createHold(c as any, hold(channel, null) as any)).rejects.toMatchObject({ code: "unauthenticated", details: { reason: "sign_in_required" } })
      expect(resolved).toEqual([])
    }
    for (const channel of ["app", "mcp", "api"]) {
      const { c, resolved } = spyContainer()
      // Owner decision 2026-12-04: not the sign-in rule (it is for shoppers) but the staff rule, which has no guest path for any channel.
      await expect(createHold(c as any, hold(channel, null) as any)).rejects.toMatchObject({ code: "conflict", details: { reason: "customer_identification_required" } })
      expect(resolved).toEqual([])
    }
  })
  it("flag on: an online hold with a customer is not refused by the sign-in rule", async () => {
    process.env[FLAG] = "1"
    await expect(createHold(spyContainer().c as any, hold("website", "cus_1") as any)).rejects.toThrow(/^stop:/)
  })
  it("flag off: today's behaviour, a guest website hold is not refused by the sign-in rule", async () => {
    await expect(createHold(spyContainer().c as any, hold("website", null) as any)).rejects.toThrow(/^stop:/)
  })
  it("flag on: the shopper's own confirmation (online) of a guest FREE booking is refused; the staff confirmation is not", async () => {
    process.env[FLAG] = "1"
    const mk = () => ({ tenantId: "ten_1", container: { resolve: (k: string) => { if (k === BOOKING_MODULE) return { listBookings: async () => [guestBooking({ payment_mode: "none", hold_expires_at: null, policy_snapshot: {} })] }; throw new Error(`stop:${k}`) } } })
    await expect(confirmHold(mk() as any, "bkg_1", "guest", { acceptPolicy: true, online: true })).rejects.toMatchObject({ details: { reason: "sign_in_required" } })
    await expect(confirmHold(mk() as any, "bkg_1", "app", { acceptPolicy: true })).rejects.not.toMatchObject({ details: { reason: "sign_in_required" } })
  })
})

describe("payment sessions on a collection without a cart (the booking deposit bypass)", () => {
  const run = async (who: string | null, bookings: any[]) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn() }
    const next = jest.fn()
    const req: any = { params: { id: "pc_book" }, auth_context: who ? { actor_type: "customer", actor_id: who } : undefined, scope: { resolve: (k: string) => { if (k === BOOKING_MODULE) return { listBookings: async () => bookings }; throw new Error(k) } } }
    await checkoutSignInSessionGuard(req, res, next)
    return { res, next }
  }
  it("flag off: unchanged (passes)", async () => {
    expect((await run(null, [guestBooking()])).next).toHaveBeenCalled()
  })
  it("flag on: a guest is refused 401 sign_in_required", async () => {
    process.env[FLAG] = "1"
    const { res, next } = await run(null, [guestBooking()])
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(401)
    expect(JSON.stringify(res.json.mock.calls[0][0])).toContain("sign_in_required")
  })
  it("flag on: a cartless collection with no matching booking is denied by default (404), even for a signed-in customer", async () => {
    process.env[FLAG] = "1"
    const r = await run("cus_1", [])
    expect(r.res.status).toHaveBeenCalledWith(404); expect(r.next).not.toHaveBeenCalled()
  })
  it("flag on: another customer gets 404; the booking's own customer passes", async () => {
    process.env[FLAG] = "1"
    const other = await run("cus_2", [guestBooking({ customer_id: "cus_1" })])
    expect(other.res.status).toHaveBeenCalledWith(404); expect(other.next).not.toHaveBeenCalled()
    expect((await run("cus_1", [guestBooking({ customer_id: "cus_1" })])).next).toHaveBeenCalled()
  })
})
