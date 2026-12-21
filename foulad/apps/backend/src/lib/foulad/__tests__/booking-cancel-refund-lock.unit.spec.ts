import { Modules } from "@medusajs/framework/utils"
import { BOOKING_MODULE } from "../../../modules/booking"
import { cancelBooking } from "../booking/engine"

/**
 * cancelBooking refunds through the same per-payment advisory lock and exact minor-unit check as orders.refund and
 * offline refunds (refund-lock.ts): the totals are re-read under the lock and the refund runs inside it.
 */
const booking = (over: any = {}) => ({
  id: "book_1", tenant_id: "ten_1", reference: "BK-1", status: "confirmed", currency_code: "bhd", price: "5", paid_amount: "5", payment_collection_id: "pc_1",
  starts_at: new Date(Date.now() + 72 * 3_600_000).toISOString(), policy_snapshot: {}, ...over,
})

const setup = (opts: { captured: number; refunded: number; bk?: any }) => {
  const events: string[] = []
  const trx = { raw: async (sql: string, args: any[] = []) => { events.push(/set_config/.test(sql) ? "timeout" : `lock:${args[0]}`); return { rows: [] } } }
  const pg = { transaction: async (fn: any) => { events.push("begin"); try { return await fn(trx) } finally { events.push("end") } } }
  const pay = {
    listPaymentCollections: async () => [{ payments: [{ id: "pay_1" }] }],
    retrievePayment: async () => { events.push("reread"); return { captures: [{ amount: opts.captured }], refunds: opts.refunded ? [{ amount: opts.refunded }] : [] } },
    // Stops the flow right after the refund: the status transition needs a database and is not under test here.
    refundPayment: jest.fn(async () => { events.push("refund"); throw new Error("stop-after-refund") }),
  }
  const svc = { listBookings: async () => [opts.bk ?? booking()] }
  const container = { resolve: (k: any) => (k === BOOKING_MODULE ? svc : k === Modules.PAYMENT ? pay : pg) }
  return { events, pay, c: { container, tenantId: "ten_1" } }
}

describe("cancelBooking refund lock", () => {
  it("re-reads totals and refunds inside one lock transaction (booking key, then sedra:refund:<payment_id>)", async () => {
    const s = setup({ captured: 5, refunded: 0 })
    await expect(cancelBooking(s.c, "book_1", "user_1", { byMerchant: true })).rejects.toThrow("stop-after-refund")
    expect(s.events).toEqual(["begin", "timeout", "lock:sedra:refund:booking:book_1", "lock:sedra:refund:pay_1", "reread", "refund", "end"])
    expect(s.pay.refundPayment).toHaveBeenCalledWith(expect.objectContaining({ payment_id: "pay_1", amount: 5, idempotency_key: "booking-cancel:book_1" }))
  })

  it("refuses with refund_exceeds_remaining when part of the payment was already refunded, and does not refund", async () => {
    const s = setup({ captured: 5, refunded: 2.5 })
    await expect(cancelBooking(s.c, "book_1", "user_1", { byMerchant: true })).rejects.toMatchObject({ code: "conflict", details: { reason: "refund_exceeds_remaining" } })
    expect(s.pay.refundPayment).not.toHaveBeenCalled()
  })

  it("compares exactly in minor units: 0.001 BHD over what is left is refused", async () => {
    const s = setup({ captured: 4.999, refunded: 0 })
    await expect(cancelBooking(s.c, "book_1", "user_1", { byMerchant: true })).rejects.toMatchObject({ details: { reason: "refund_exceeds_remaining" } })
    expect(s.pay.refundPayment).not.toHaveBeenCalled()
  })
})
