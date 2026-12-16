jest.mock("../../../api/store/foulad/_tenant", () => ({ storeTenant: async (req: any) => ({ tenant: req.__tenant }) }))
jest.mock("../business-modules", () => ({ activeModules: async () => new Set(["reservations"]) }))
jest.mock("../participation", () => ({ publishedServices: async () => [] }))
jest.mock("../onboarding/verification", () => ({ assertCanTransact: async () => undefined }))
jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: async () => null } }))
jest.mock("../booking/engine", () => ({
  createHold: jest.fn(async () => ({ booking: { id: "bk_new" }, access_token: null, replayed: false })),
  startPayment: jest.fn(async () => ({ payment: "started" })),
  confirmHold: jest.fn(async () => ({ booking: { id: "bk_1" } })),
  fmtMoney: (v: any) => v,
  isGuestTokenValid: (b: any, t: string) => !!t && t === b.guest_token,
}))
import { Modules } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { TENANT_MODULE } from "../../../modules/tenant"
import { createHold, startPayment, confirmHold } from "../booking/engine"
import { POST as hold } from "../../../api/store/foulad/booking/bookings/route"
import { POST as pay } from "../../../api/store/foulad/booking/bookings/[id]/payment/route"
import { POST as confirm } from "../../../api/store/foulad/booking/bookings/[id]/confirm/route"
import { assertQaBookingPaymentAllowed } from "../qa-customer"

/** QA shoppers book only at test businesses: hold, deposit payment, confirm, and the core payment-sessions route. */
const TENANTS: Record<string, any> = {
  t_real: { id: "t_real", handle: "midad-store", mode: "single", settings: { payment_providers: ["pp_sedra_sandbox"] } },
  t_qa: { id: "t_qa", handle: "qa-shop", mode: "single", settings: { payment_providers: ["pp_sedra_sandbox"] } },
}
const CUSTOMERS: Record<string, any> = {
  cus_qa: { id: "cus_qa", email: "buyer@gmail.com", metadata: { sedra_qa_identity: true } }, // flagged at a QA sign-in
  cus_test: { id: "cus_test", email: "buyer@example.com", metadata: {} }, // reserved address (production rule)
  cus_real: { id: "cus_real", email: "real.person@gmail.com", metadata: {} },
}
// The guest hold below is the legacy path (a guest reaching the QA identity rule): pin the opt-out; sign-in-first is the default now.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"
const saved = process.env.NODE_ENV
afterAll(() => { (process.env as any).NODE_ENV = saved })

function scope(tenantId: string, booking?: any) {
  const bookings = {
    listBookingServices: async () => [{ id: "svc_1", tenant_id: tenantId }],
    listAndCountBookings: async () => [[], 0],
    listBookings: async () => (booking ? [booking] : []),
  }
  return {
    resolve: (k: string) => ({
      [BOOKING_MODULE]: bookings,
      [Modules.CUSTOMER]: { retrieveCustomer: async (id: string) => CUSTOMERS[id] ?? null },
      // Website live (not taken offline): the website availability gate lets bookings through.
      foulad_website: { listWebsites: async () => [{ id: "site_1", published_version: 1, unpublished_at: null }] },
      [TENANT_MODULE]: { listTenants: async (f: any) => [TENANTS[f.id]].filter(Boolean), retrieveTenant: async (id: string) => TENANTS[id] },
    } as any)[k],
  }
}
let ip = 0
async function call(route: any, tenantId: string, customer: string | null, body: any = {}, booking?: any, token?: string) {
  let status = 200, json: any
  const res: any = { setHeader: () => res, status: (s: number) => { status = s; return res }, json: (b: any) => { json = b; return res } }
  const req: any = {
    __tenant: TENANTS[tenantId], scope: scope(tenantId, booking), body, params: { id: "bk_1" }, path: "/x",
    headers: { "x-forwarded-for": `198.51.100.${++ip % 250}`, ...(token ? { "x-booking-token": token } : {}) }, socket: { remoteAddress: "10.0.0.1" },
    auth_context: customer ? { actor_type: "customer", actor_id: customer } : undefined,
  }
  await route(req, res)
  return { status, json }
}
const holdBody = (guestEmail?: string) => ({ service_id: "svc_1", location_id: "loc_1", starts_at: "2026-12-01T10:00:00+03:00", ...(guestEmail ? { guest: { name: "G", email: guestEmail } } : {}) })
const refused = (r: any) => r.status === 403 && JSON.stringify(r.json).includes("qa_identity_test_businesses_only")

describe("bookings by QA shoppers", () => {
  beforeEach(() => { (process.env as any).NODE_ENV = "production"; jest.clearAllMocks() })

  it("are refused at a real business on hold, payment and confirm", async () => {
    for (const cus of ["cus_qa", "cus_test"]) {
      const booking = { id: "bk_1", tenant_id: "t_real", service_id: "svc_1", customer_id: cus }
      expect(refused(await call(hold, "t_real", cus, holdBody()))).toBe(true)
      expect(refused(await call(pay, "t_real", cus, {}, booking))).toBe(true)
      expect(refused(await call(confirm, "t_real", cus, {}, booking))).toBe(true)
    }
    // A guest with a reserved address on production, and a guest booking token for a QA guest booking.
    expect(refused(await call(hold, "t_real", null, holdBody("guest@example.com")))).toBe(true)
    const guestBooking = { id: "bk_1", tenant_id: "t_real", service_id: "svc_1", customer_id: null, guest: { name: "G", email: "guest@example.com" } }
    expect(refused(await call(pay, "t_real", null, {}, { ...guestBooking, guest_token: "tok" }, "tok"))).toBe(true)
    expect(refused(await call(confirm, "t_real", null, {}, { ...guestBooking, guest_token: "tok" }, "tok"))).toBe(true)
    expect(createHold).not.toHaveBeenCalled()
    expect(startPayment).not.toHaveBeenCalled()
    expect(confirmHold).not.toHaveBeenCalled()
  })

  it("go through at a test business", async () => {
    const booking = { id: "bk_1", tenant_id: "t_qa", service_id: "svc_1", customer_id: "cus_qa" }
    expect((await call(hold, "t_qa", "cus_qa", holdBody())).status).toBe(200)
    expect((await call(pay, "t_qa", "cus_qa", {}, booking)).status).toBe(200)
    expect((await call(confirm, "t_qa", "cus_qa", {}, booking)).status).toBe(200)
  })

  it("real customers are unaffected at real businesses", async () => {
    const booking = { id: "bk_1", tenant_id: "t_real", service_id: "svc_1", customer_id: "cus_real" }
    expect((await call(hold, "t_real", "cus_real", holdBody())).status).toBe(200)
    expect((await call(pay, "t_real", "cus_real", {}, booking)).status).toBe(200)
    expect((await call(confirm, "t_real", "cus_real", {}, booking)).status).toBe(200)
  })
})

describe("core payment-sessions route for a booking deposit (no cart)", () => {
  beforeEach(() => { (process.env as any).NODE_ENV = "production" })
  it("refuses a QA or reserved-test customer's booking at a real business", async () => {
    for (const customer_id of ["cus_qa", "cus_test"]) {
      await expect(assertQaBookingPaymentAllowed(scope("t_real", { id: "bk_1", tenant_id: "t_real", customer_id }), "pay_col_1")).rejects.toThrow(/test businesses/)
    }
    await expect(assertQaBookingPaymentAllowed(scope("t_real", { id: "bk_2", tenant_id: "t_real", customer_id: null, guest: { email: "guest@example.com" } }), "pay_col_2")).rejects.toThrow(/test businesses/)
  })
  it("leaves real customers, test businesses and non-booking collections alone", async () => {
    await expect(assertQaBookingPaymentAllowed(scope("t_real", { id: "bk_1", tenant_id: "t_real", customer_id: "cus_real" }), "pay_col_1")).resolves.toBeUndefined()
    await expect(assertQaBookingPaymentAllowed(scope("t_qa", { id: "bk_1", tenant_id: "t_qa", customer_id: "cus_qa" }), "pay_col_1")).resolves.toBeUndefined()
    await expect(assertQaBookingPaymentAllowed(scope("t_real"), "pay_col_9")).resolves.toBeUndefined()
  })
})
