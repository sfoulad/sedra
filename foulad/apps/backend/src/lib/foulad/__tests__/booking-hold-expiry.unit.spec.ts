/**
 * confirmHold on an overdue hold, deterministic (no clock waits, no scheduled job): the deadline is back-dated in the
 * fake row, as the booking acceptance suite does against the database. Two paths exist, and only the first carries
 * details.reason:
 *  1. the hold is still "hold": confirmHold itself expires it and refuses with 409 reason "hold_expired";
 *  2. the sedra-booking-holds job already expired it: confirmHold refuses with 409 "Booking is expired" and NO details
 *     (the acceptance suite accepts either outcome because the production-mode server runs that job every minute).
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { confirmHold } from "../booking/engine"

const TENANT = "ten_1"
const past = () => new Date(Date.now() - 60_000)

function world(status: string, holdExpiresAt: Date | null) {
  const row: any = { id: "bkg_1", tenant_id: TENANT, status, hold_expires_at: holdExpiresAt, payment_mode: "none", policy_snapshot: {} }
  const events: any[] = []
  const payment = { listPaymentCollections: jest.fn(), authorizePaymentSession: jest.fn(), capturePayment: jest.fn() }
  // Just enough of knex for transition(): a transaction with row lock read, row update, allocation update and event insert.
  const trx: any = (table: string) => ({
    where: () => ({ update: async (set: any) => { if (table === "foulad_booking") Object.assign(row, set) } }),
    insert: async (r: any) => { events.push(r) },
  })
  trx.raw = async () => ({ rows: [{ id: row.id, status: row.status }] })
  const knex = { transaction: async (fn: (t: any) => Promise<void>) => fn(trx) }
  const container = {
    resolve: (k: string) => {
      if (k === BOOKING_MODULE) return { listBookings: async () => [{ ...row }] }
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return knex
      if (k === Modules.EVENT_BUS) return { emit: async () => undefined }
      if (k === Modules.PAYMENT) return payment
      if (k === "logger") return { warn: () => undefined }
      throw new Error(`unexpected resolve ${k}`)
    },
  }
  return { row, events, payment, c: { container, tenantId: TENANT } as any }
}

describe("confirmHold on an overdue hold", () => {
  it("a hold still in status hold: expired by confirm itself, refused with 409 hold_expired, nothing paid", async () => {
    const w = world("hold", past())
    await expect(confirmHold(w.c, "bkg_1", "guest", { acceptPolicy: true })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "hold_expired" },
    })
    expect(w.row.status).toBe("expired")
    expect(w.row.hold_expires_at).toBeNull()
    expect(w.events).toEqual([expect.objectContaining({ type: "status", from_status: "hold", to_status: "expired", actor: "system:hold-expiry" })])
    expect(w.payment.authorizePaymentSession).not.toHaveBeenCalled()
    expect(w.payment.capturePayment).not.toHaveBeenCalled()
  })

  it("a hold the job already expired: refused with 409 'Booking is expired' and no details", async () => {
    const w = world("expired", null)
    const err: any = await confirmHold(w.c, "bkg_1", "guest", { acceptPolicy: true }).catch((e) => e)
    expect(err.code).toBe("conflict")
    expect(err.message).toBe("Booking is expired")
    expect(err.details).toBeUndefined()
    expect(w.events).toEqual([])
  })

  it("a hold inside its deadline is not expired by confirm", async () => {
    const w = world("hold", new Date(Date.now() + 10 * 60_000))
    const out = await confirmHold(w.c, "bkg_1", "guest", { acceptPolicy: true })
    expect(out.booking.status).toBe("confirmed")
  })
})
