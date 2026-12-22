import { AsyncLocalStorage } from "async_hooks"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { BOOKING_MODULE } from "../../../modules/booking"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { cancelBooking } from "../booking/engine"
import { getCapability } from "../registry"
import { OFFLINE_PROVIDER_ID, recordRefund, reversePayment } from "../offline-payments"
import { bookingRefundKeys, orderRefundKey, refundOfKey, sumAmounts, withRefundLock } from "../refund-lock"
import "../capabilities/orders"

jest.mock("../erp/refund-ledger", () => ({ assertRefundWithinInvoice: jest.fn(async () => undefined) }))   // the money-side invoice cap has its own real-database test (erp-line-tax-class)
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => ["sc_1"], assertOrder: async () => ({}) }, assertScopedOrder: jest.fn(), vendorOrderShares: async () => null }))
const ordersList = { rows: [] as any[] }
jest.mock("@medusajs/medusa/core-flows", () => ({
  capturePaymentWorkflow: jest.fn(),
  createOrderPaymentCollectionWorkflow: jest.fn(),
  createOrderFulfillmentWorkflow: jest.fn(),
  getOrdersListWorkflow: jest.fn(() => ({ run: async () => ({ result: { rows: ordersList.rows } }) })),
  refundPaymentWorkflow: jest.fn(),
}))

/** A pg fake whose transactions are serialized by one mutex, like a held advisory lock on one key. */
const makePg = (events: string[] = []) => {
  let tail: Promise<unknown> = Promise.resolve()
  const als = new AsyncLocalStorage<boolean>()
  const trx = { raw: async (sql: string, args: any[] = []) => { events.push(/set_config/.test(sql) ? "timeout" : `lock:${args[0]}`); return { rows: [] } } }
  // A transaction opened while another is held in the same async flow (the status transition inside the lock) does not queue behind it.
  return { transaction: (fn: any) => { if (als.getStore()) return fn(trx); const run = tail.then(() => als.run(true, () => fn(trx))); tail = run.catch(() => undefined); return run } }
}

describe("orders.refund (N3 and idempotency key)", () => {
  const cap: any = getCapability("orders.refund")
  const payment = (refunds: any[] = []) => ({ id: "pay_1", amount: 10, captured_at: "2026-01-01", captures: [{ amount: 10 }], refunds })
  const setup = (refunds: any[] = []) => {
    ordersList.rows = [{ id: "ord_1", currency_code: "bhd", payment_collections: [{ payments: [payment(refunds)] }] }]
    const run = jest.fn(async () => ({ result: { id: "pay_1" } }))
    ;(refundPaymentWorkflow as any).mockReturnValue({ run })
    const container = { resolve: () => makePg() }
    return { run, ctx: { container, tenantId: "ten_1", actor: { id: "u1", type: "user" }, idempotencyKey: "approval:apr_9", approvedExecution: { approvalId: "apr_9" }, requestId: "req_1" } }
  }

  it("passes the server-derived key approval:<approval id>:<payment id> to the refund workflow", async () => {
    const s = setup()
    await cap.handler(s.ctx, { order_id: "ord_1", amount: 4 })
    expect(s.run).toHaveBeenCalledWith({ input: expect.objectContaining({ payment_id: "pay_1", amount: 4, idempotency_key: "approval:apr_9:pay_1" }) })
  })

  it("N3: a full refund (no amount) still runs the exact check, against the payment amount, and is refused when part was refunded", async () => {
    const s = setup([{ amount: 0.001 }])
    await expect(cap.handler(s.ctx, { order_id: "ord_1" })).rejects.toMatchObject({ details: { reason: "refund_exceeds_remaining" } })
    expect(s.run).not.toHaveBeenCalled()
  })

  it("N3: a full refund of an untouched payment goes through with the key", async () => {
    const s = setup()
    await cap.handler(s.ctx, { order_id: "ord_1" })
    expect(s.run).toHaveBeenCalledWith({ input: expect.objectContaining({ idempotency_key: "approval:apr_9:pay_1" }) })
  })

  it("replay: a refund already made under the same key is not counted twice (Medusa replays it, nothing new is refunded)", async () => {
    const s = setup([{ amount: 10, idempotency_key: "approval:apr_9:pay_1" }])
    await cap.handler(s.ctx, { order_id: "ord_1", amount: 10 })
    expect(s.run).toHaveBeenCalledWith({ input: expect.objectContaining({ amount: 10, idempotency_key: "approval:apr_9:pay_1" }) })
  })

  it("negative control: the same refunded total under another key is refused", async () => {
    const s = setup([{ amount: 10, idempotency_key: "approval:other:pay_1" }])
    await expect(cap.handler(s.ctx, { order_id: "ord_1", amount: 10 })).rejects.toMatchObject({ details: { reason: "refund_exceeds_remaining" } })
    expect(s.run).not.toHaveBeenCalled()
  })

  it("key derivation: approval key first, then the pipeline key, then the request id, always per payment", () => {
    expect(orderRefundKey({ approvedExecution: { approvalId: "a1" } }, "p1")).toBe("approval:a1:p1")
    expect(orderRefundKey({ idempotencyKey: "k1" }, "p1")).toBe("refund:k1:p1")
    expect(orderRefundKey({ requestId: "r1" }, "p1")).toBe("refund:r1:p1")
    expect(orderRefundKey({}, "p1")).toMatch(/^refund:.+:p1$/)
  })
})

describe("cancelBooking (N1 re-read under the lock, N2 lock order, idempotency key)", () => {
  type St = { status: string; paid: string; refunds: any[]; refundCalls: any[]; transitions: number }
  const make = (over: Partial<St> = {}) => {
    const st: St = { status: "confirmed", paid: "10", refunds: [], refundCalls: [], transitions: 0, ...over }
    const events: string[] = []
    const row = () => ({
      id: "book_1", tenant_id: "ten_1", reference: "BK-1", status: st.status, currency_code: "bhd", price: "10", paid_amount: st.paid, deposit_amount: "0", payment_collection_id: "pc_1", payment_status: "paid",
      starts_at: new Date(Date.now() + 3_600_000).toISOString(), policy_snapshot: { cancellation: { free_until_hours: 24, fee_type: "fixed", fee_value: 7 } },
    })
    const pg: any = makePg(events)
    const baseTx = pg.transaction
    // The status transition runs on the same fake: row lock and status check (a second cancel of a cancelled booking would throw there, after money moved); advisory locks go to the recorder.
    pg.transaction = (fn: any) => baseTx((trx: any) => fn(Object.assign(
      (table: string) => ({ where: () => ({ update: async () => { if (table === "foulad_booking") { st.status = "cancelled"; st.transitions += 1 } } }), insert: async () => undefined }),
      { raw: async (sql: string, args: any[] = []) => (/from foulad_booking where id/.test(sql) ? { rows: [{ id: "book_1", status: st.status }] } : trx.raw(sql, args)) })))
    const pay = {
      listPaymentCollections: async () => [{ payments: [{ id: "pay_1" }] }],
      retrievePayment: async () => ({ captures: [{ amount: 10 }], refunds: st.refunds.slice() }),
      refundPayment: jest.fn(async (i: any) => {
        events.push("refund")
        st.refundCalls.push(i)
        if (!st.refunds.some((r) => r.idempotency_key === i.idempotency_key)) st.refunds.push({ amount: i.amount, idempotency_key: i.idempotency_key })
        return {}
      }),
    }
    const svc = { listBookings: async () => [row()] }
    const emitter = { emit: async () => undefined }
    const container = { resolve: (k: any) => (k === BOOKING_MODULE ? svc : k === Modules.PAYMENT ? pay : k === Modules.EVENT_BUS ? emitter : k === "logger" ? undefined : pg) }
    return { st, events, pay, c: { container, tenantId: "ten_1" } as any }
  }

  it("N1: two concurrent partial-refund cancels (paid 10, fee 7, refund 3) refund once; the second is refused before any money moves", async () => {
    const s = make()
    const results = await Promise.allSettled([
      cancelBooking(s.c, "book_1", "user_1", { byMerchant: false }),
      cancelBooking(s.c, "book_1", "user_2", { byMerchant: false }),
    ])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult
    expect(rejected.reason).toMatchObject({ code: "conflict", details: { reason: "booking_not_cancellable" } })
    expect(s.pay.refundPayment).toHaveBeenCalledTimes(1)
    expect(s.pay.refundPayment).toHaveBeenCalledWith(expect.objectContaining({ payment_id: "pay_1", amount: 3, idempotency_key: "booking-cancel:book_1" }))
    expect(s.st.transitions).toBe(1)
  })

  it("N1: a booking that was cancelled between the first read and the lock is refused under the lock, with no refund", async () => {
    const s = make()
    const svc: any = s.c.container.resolve(BOOKING_MODULE)
    const base = svc.listBookings
    let reads = 0
    svc.listBookings = async (...a: any[]) => { const [b] = await base(...a); reads += 1; return [reads === 1 ? b : { ...b, status: "cancelled" }] }
    await expect(cancelBooking(s.c, "book_1", "user_1", { byMerchant: false })).rejects.toMatchObject({ details: { reason: "booking_not_cancellable" } })
    expect(s.pay.refundPayment).not.toHaveBeenCalled()
  })

  it("N1: terms are recomputed from the booking read under the lock (paid amount changed meanwhile)", async () => {
    const s = make()
    const svc: any = s.c.container.resolve(BOOKING_MODULE)
    const base = svc.listBookings
    let reads = 0
    svc.listBookings = async (...a: any[]) => { const [b] = await base(...a); reads += 1; return [reads === 1 ? b : { ...b, paid_amount: "8" }] }
    await cancelBooking(s.c, "book_1", "user_1", { byMerchant: false })
    expect(s.pay.refundPayment).toHaveBeenCalledWith(expect.objectContaining({ amount: 1 }))
  })

  it("replay: a refund already made under booking-cancel:<id> (died before the transition) is re-used, not recomputed, and not counted twice", async () => {
    const s = make({ refunds: [{ amount: 3, idempotency_key: "booking-cancel:book_1" }] })
    await cancelBooking(s.c, "book_1", "user_1", { byMerchant: false })
    expect(s.pay.refundPayment).toHaveBeenCalledWith(expect.objectContaining({ amount: 3, idempotency_key: "booking-cancel:book_1" }))
    expect(s.st.refunds).toHaveLength(1) // the fake (like Medusa) records one refund per key
    expect(s.st.transitions).toBe(1)
  })

  it("negative control: the same refunded total under another key is refused (the exact check still runs)", async () => {
    const s = make({ refunds: [{ amount: 8, idempotency_key: "other" }] })
    await expect(cancelBooking(s.c, "book_1", "user_1", { byMerchant: false })).rejects.toMatchObject({ details: { reason: "refund_exceeds_remaining" } })
    expect(s.pay.refundPayment).not.toHaveBeenCalled()
  })

  it("N2: takes the booking key first, then the payment key, in one transaction", async () => {
    const s = make()
    await cancelBooking(s.c, "book_1", "user_1", { byMerchant: false })
    const locks = s.events.filter((e) => e.startsWith("lock:"))
    expect(locks).toEqual(["lock:sedra:refund:booking:book_1", "lock:sedra:refund:pay_1"])
    expect(bookingRefundKeys("b", "p")).toEqual(["sedra:refund:booking:b", "sedra:refund:p"])
    expect(bookingRefundKeys("b")).toEqual(["sedra:refund:booking:b"])
  })

  it("N2: an offline booking refund (booking key only) and a cancel (booking then payment key) share the booking key, so they exclude each other", async () => {
    const events: string[] = []
    const container = { resolve: () => makePg(events) }
    let inCancel = false, overlap = false
    const cancel = withRefundLock(container, bookingRefundKeys("b1", "p1"), async () => { inCancel = true; await new Promise((r) => setTimeout(r, 20)); inCancel = false })
    const offline = withRefundLock(container, bookingRefundKeys("b1"), async () => { if (inCancel) overlap = true })
    await Promise.all([cancel, offline])
    expect(overlap).toBe(false)
    const locks = events.filter((e) => e.startsWith("lock:"))
    expect(locks.filter((e) => e === "lock:sedra:refund:booking:b1")).toHaveLength(2)
    expect(locks.indexOf("lock:sedra:refund:p1")).toBeGreaterThan(locks.indexOf("lock:sedra:refund:booking:b1"))
  })
})

describe("offline refunds and reversals (idempotency keys, O1)", () => {
  const mk = (opts: { refunds?: any[]; record?: any } = {}) => {
    const events: string[] = []
    const order = {
      id: "ord_1", status: "completed", currency_code: "bhd", is_draft_order: false, sales_channel_id: "sc_1", summary: {},
      payment_collections: [{ id: "pc_1", payments: [{ id: "pay_1", provider_id: OFFLINE_PROVIDER_ID, amount: 10, data: { method: "cash_in_store" }, captures: [{ amount: 10 }], refunds: opts.refunds ?? [] }] }],
    }
    const rec = { id: "rec_1", kind: "payment", target_type: "order", target_id: "ord_1", medusa_payment_id: "pay_1", amount: 4, currency_code: "bhd", method: "cash_in_store", ...(opts.record ?? {}) }
    const records = {
      listPaymentRecords: async (f: any) => (f.id ? [rec] : []),
      createPaymentRecords: jest.fn(async (r: any) => ({ id: "rec_new", ...r, created_at: new Date() })),
      updatePaymentRecords: jest.fn(async () => ({})),
    }
    const payment = { refundPayment: jest.fn(async (i: any) => ({ refunds: [{ id: "ref_old", created_at: new Date(1) }, { id: "ref_1", idempotency_key: i.idempotency_key, created_at: new Date(0) }] })) }
    const orders = { addOrderTransactions: jest.fn(async () => undefined) }
    const query = { graph: async () => ({ data: [order] }) }
    const pg = makePg(events)
    const container: any = { resolve: (k: any) => (k === MERCHANT_PAYMENTS_MODULE ? records : k === Modules.PAYMENT ? payment : k === Modules.ORDER ? orders : k === ContainerRegistrationKeys.QUERY ? query : k === "logger" ? { error: () => undefined, warn: () => undefined, info: () => undefined } : pg) }
    const run = jest.fn(async (x: any) => ({ result: { refunds: [{ id: "ref_old", created_at: new Date(1) }, { id: "ref_1", idempotency_key: x.input.idempotency_key, created_at: new Date(0) }] } }))
    ;(refundPaymentWorkflow as any).mockReturnValue({ run })
    return { events, records, payment, orders, run, ctx: { container, tenantId: "ten_1", actor: { id: "u1", type: "api", name: "T" } } }
  }

  it("recordRefund passes offline-refund:<caller key> and records the refund made under that key", async () => {
    const s = mk()
    await recordRefund(s.ctx, { target: { type: "order", id: "ord_1" }, amount: 2, method: "cash_in_store" as any, note: "n", idempotency_key: "idem_7" })
    expect(s.run).toHaveBeenCalledWith({ input: expect.objectContaining({ payment_id: "pay_1", amount: 2, idempotency_key: "offline-refund:idem_7" }) })
    expect(s.records.createPaymentRecords).toHaveBeenCalledWith(expect.objectContaining({ medusa_refund_id: "ref_1" }))
  })

  it("recordRefund without a caller key still passes a fresh key (a lost response cannot silently double the provider call of a replayed workflow run)", async () => {
    const s = mk()
    await recordRefund(s.ctx, { target: { type: "order", id: "ord_1" }, amount: 2, method: "cash_in_store" as any, note: "n" })
    expect(s.run.mock.calls[0][0].input.idempotency_key).toMatch(/^offline-refund:[0-9a-f-]{36}$/)
  })

  it("recordRefund replay: a refund already made under the caller key is not counted twice against the remaining", async () => {
    const s = mk({ refunds: [{ amount: 10, idempotency_key: "offline-refund:idem_7" }] })
    await recordRefund(s.ctx, { target: { type: "order", id: "ord_1" }, amount: 10, method: "cash_in_store" as any, note: "n", idempotency_key: "idem_7" })
    expect(s.run).toHaveBeenCalled()
  })

  it("negative control: the same total under another key is refused as exceeds_refundable", async () => {
    const s = mk({ refunds: [{ amount: 10, idempotency_key: "someone-else" }] })
    await expect(recordRefund(s.ctx, { target: { type: "order", id: "ord_1" }, amount: 10, method: "cash_in_store" as any, note: "n", idempotency_key: "idem_7" })).rejects.toMatchObject({ details: { reason: "exceeds_refundable" } })
    expect(s.run).not.toHaveBeenCalled()
  })

  it("reversePayment passes reversal:<record id> and uses the refund made under it", async () => {
    const s = mk()
    await reversePayment(s.ctx, "rec_1", "mistake")
    expect(s.payment.refundPayment).toHaveBeenCalledWith(expect.objectContaining({ payment_id: "pay_1", amount: 4, idempotency_key: "reversal:rec_1" }))
    expect(s.orders.addOrderTransactions).toHaveBeenCalledWith([expect.objectContaining({ reference_id: "ref_1" })])
  })

  it("reversePayment replay: its own earlier refund (key reversal:<record id>) is not counted twice", async () => {
    const s = mk({ refunds: [{ amount: 10, idempotency_key: "reversal:rec_1" }], record: { amount: 10 } })
    await reversePayment(s.ctx, "rec_1", "mistake")
    expect(s.payment.refundPayment).toHaveBeenCalled()
  })

  it("O1: a record with no linked Medusa payment is refused clearly and never takes the global sedra:refund:null lock", async () => {
    const s = mk({ record: { medusa_payment_id: null } })
    await expect(reversePayment(s.ctx, "rec_1", "mistake")).rejects.toMatchObject({ code: "conflict", details: { reason: "payment_not_linked" } })
    expect(s.events).toContain("lock:sedra:refund:record:rec_1")
    expect(s.events.join()).not.toMatch(/refund:null/)
    expect(s.payment.refundPayment).not.toHaveBeenCalled()
  })
})

describe("helpers", () => {
  it("sumAmounts leaves out the refund made under the excluded key", () => {
    expect(sumAmounts([{ amount: 2, idempotency_key: "a" }, { amount: 3 }], "a")).toBe(3)
    expect(sumAmounts([{ amount: 2, idempotency_key: "a" }, { amount: 3 }])).toBe(5)
  })
  it("refundOfKey prefers the refund with the key, else the newest", () => {
    expect(refundOfKey([{ id: "n", created_at: new Date(5) }, { id: "k", idempotency_key: "x", created_at: new Date(1) }], "x").id).toBe("k")
    expect(refundOfKey([{ id: "o", created_at: new Date(1) }, { id: "n", created_at: new Date(5) }], "x").id).toBe("n")
  })
  it("the holder cap never drops below the pool floor of 4 (1 holder), whatever DB_POOL_MAX says", async () => {
    const prev = process.env.DB_POOL_MAX
    process.env.DB_POOL_MAX = "2"
    try {
      const pg = makePg()
      let open = 0, max = 0
      const container = { resolve: () => ({ transaction: (fn: any) => pg.transaction(async (t: any) => { open += 1; max = Math.max(max, open); try { return await fn(t) } finally { open -= 1 } }) }) }
      await Promise.all([1, 2, 3].map((i) => withRefundLock(container, `k${i}`, async () => { await new Promise((r) => setTimeout(r, 5)) })))
      expect(max).toBe(1)
    } finally { if (prev === undefined) delete process.env.DB_POOL_MAX; else process.env.DB_POOL_MAX = prev }
  })
})
