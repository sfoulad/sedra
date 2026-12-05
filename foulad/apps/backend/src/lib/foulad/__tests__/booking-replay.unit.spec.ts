/** An idempotent booking replay returns the booking only to the same customer (or a guest request for a guest booking). */
jest.mock("../onboarding/verification", () => ({ assertCanTransact: async () => undefined }))
jest.mock("../scope", () => ({ TenantScope: {} }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { createHold } from "../booking/engine"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const startsAt = new Date("2026-12-01T10:00:00Z")
const REPLAYED = "same-request-1"
const prev = { id: "bk_1", service_id: "svc_1", starts_at: startsAt, customer_id: "cus_owner", idempotency_key: REPLAYED }
const ctx = (booking: any) => ({ tenantId: "t_1", container: { resolve: (k: string) => (k === BOOKING_MODULE ? { listBookings: async () => [booking] } : k === ContainerRegistrationKeys.PG_CONNECTION ? {} : undefined) } }) as any
const input = (customerId: string | null) => ({ serviceId: "svc_1", locationId: "loc_1", startsAt, customerId, channel: "website", createdBy: "x", idempotencyKey: REPLAYED })

describe("booking idempotent replay", () => {
  it("replays for the same customer", async () => {
    await expect(createHold(ctx(prev), input("cus_owner"))).resolves.toMatchObject({ booking: { id: "bk_1" }, replayed: true })
  })
  it("refuses another customer, and a guest, replaying a customer's key (no booking returned)", async () => {
    await expect(createHold(ctx(prev), input("cus_other"))).rejects.toMatchObject({ code: "idempotency_conflict" })
    await expect(createHold(ctx(prev), input(null))).rejects.toMatchObject({ code: "idempotency_conflict" })
  })
  it("refuses a customer replaying a guest booking's key", async () => {
    await expect(createHold(ctx({ ...prev, customer_id: null }), input("cus_owner"))).rejects.toMatchObject({ code: "idempotency_conflict" })
  })
})
