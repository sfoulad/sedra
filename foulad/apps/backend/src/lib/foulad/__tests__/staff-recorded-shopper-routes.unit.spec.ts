/**
 * Guardian condition (owner decision 2026-12-04, option A): a staff_recorded booking (identity typed by signed-in staff, never verified) is not
 * visible, payable or completable from any storefront or shopper route, whatever the shopper presents (a customer session, or a booking token).
 */
const cartOfPaymentCollection = jest.fn(async (..._a: any[]) => null)
jest.mock("../onboarding/commercial-gate", () => ({
  ...jest.requireActual("../onboarding/commercial-gate"),
  cartOfPaymentCollection: (...a: any[]) => (cartOfPaymentCollection as any)(...a),
}))
jest.mock("../scope", () => ({ TenantScope: {} }))

import { BOOKING_MODULE } from "../../../modules/booking"
import { checkoutSignInSessionGuard } from "../checkout-sign-in-guards"
import { ownBooking } from "../../../api/store/foulad/booking/_shared"

const STAFF_RECORDED = { id: "bkg_1", tenant_id: "t1", service_id: "bsvc_1", customer_id: null, payment_collection_id: "pay_1", status: "confirmed", guest: { name: "Sara", phone: "+97333123456", email: null, identity: "staff_recorded", token_hash: null } }
const LINKED = { ...STAFF_RECORDED, id: "bkg_2", customer_id: "cus_1", guest: null }
const LEGACY_GUEST = { ...STAFF_RECORDED, id: "bkg_3", guest: { name: "Old", token_hash: "x".repeat(64) } }

const scope = (rows: any[]) => ({ resolve: (k: string) => { if (k === BOOKING_MODULE) return { listBookings: async (f: any) => rows.filter((r) => (f.id ? r.id === f.id : r.payment_collection_id === f.payment_collection_id)) }; throw new Error(`unexpected ${String(k)}`) } })
function run(guard: any, req: any) {
  const out: any = { status: 200, body: undefined, next: false }
  const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => ((out.body = b), res), setHeader: () => res }
  return Promise.resolve(guard(req, res, () => (out.next = true))).then(() => out)
}
const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

describe("a staff_recorded booking from shopper routes", () => {
  const req = (rows: any[], extra: any = {}) => ({ scope: scope(rows), booking_scope: { own: true, published: [] }, headers: {}, auth_context: undefined, ...extra }) as any

  it("ownBooking: not found for a customer session, whoever the session belongs to", async () => {
    await expect(ownBooking(req([STAFF_RECORDED], { auth_context: { actor_type: "customer", actor_id: "cus_1" } }), "t1", "bkg_1")).rejects.toMatchObject({ code: "not_found" })
  })
  it("ownBooking: not found for a presented booking token (a staff_recorded booking has no token to match)", async () => {
    for (const token of ["", "x".repeat(64), "anything"]) {
      await expect(ownBooking(req([STAFF_RECORDED], { headers: { "x-booking-token": token } }), "t1", "bkg_1")).rejects.toMatchObject({ code: "not_found" })
    }
  })
  it("ownBooking: a linked customer's own booking is still reachable (the route is unchanged for shoppers)", async () => {
    await expect(ownBooking(req([LINKED], { auth_context: { actor_type: "customer", actor_id: "cus_1" } }), "t1", "bkg_2")).resolves.toMatchObject({ id: "bkg_2" })
  })
  it.each([undefined, "qa", "1"])("payment session on its collection is refused with staff_recorded_no_online_payment (switch %s)", async (mode) => {
    if (mode === undefined) delete process.env[FLAG]; else process.env[FLAG] = mode
    const o = await run(checkoutSignInSessionGuard, { scope: scope([STAFF_RECORDED]), params: { id: "pay_1" }, auth_context: { actor_type: "customer", actor_id: "cus_1" } })
    expect(o.next).toBe(false)
    expect(o.status).toBe(409)
    expect(JSON.stringify(o.body)).toContain("staff_recorded_no_online_payment")
  })
  it("a collection of a linked customer's booking is not caught by this rule (sign-in-first switched off with 0 passes through)", async () => {
    process.env[FLAG] = "0"
    expect((await run(checkoutSignInSessionGuard, { scope: scope([LINKED]), params: { id: "pay_1" } })).next).toBe(true)
  })
  it("a legacy guest hold (token) is not mistaken for staff_recorded", async () => {
    await expect(ownBooking(req([LEGACY_GUEST], { headers: { "x-booking-token": "wrong" } }), "t1", "bkg_3")).rejects.toMatchObject({ code: "not_found" })
  })
})
