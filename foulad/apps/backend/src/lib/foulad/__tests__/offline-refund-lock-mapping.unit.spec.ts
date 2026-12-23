import { Modules, ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { recordRefund, reversePayment, OFFLINE_PROVIDER_ID } from "../offline-payments"

jest.mock("../erp/refund-ledger", () => ({ assertRefundWithinInvoice: jest.fn(async () => undefined) }))   // the money-side invoice cap has its own real-database test (erp-line-tax-class)
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => ["sc_1"] } }))
jest.mock("@medusajs/medusa/core-flows", () => ({
  capturePaymentWorkflow: jest.fn(),
  createOrderPaymentCollectionWorkflow: jest.fn(),
  refundPaymentWorkflow: jest.fn(),
}))

/**
 * A lock timeout (55P03) raised by a write AFTER the refund committed must not become the retryable 409
 * refund_in_progress: the outcome is uncertain, and a retry or an approval released to pending could refund again.
 */
const lockTimeout = () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })
const wrappedLockTimeout = () => Object.assign(new Error("write failed"), { cause: new Error("canceling statement due to lock timeout") })

const order = {
  id: "ord_1", status: "completed", currency_code: "bhd", is_draft_order: false, sales_channel_id: "sc_1", summary: {},
  payment_collections: [{ id: "pc_1", payments: [{ id: "pay_1", provider_id: OFFLINE_PROVIDER_ID, amount: 10, data: { method: "cash_in_store" }, captures: [{ amount: 10 }], refunds: [] }] }],
}

const setup = (writeError: () => Error) => {
  const events: string[] = []
  const trx = { raw: async (sql: string, args: any[] = []) => { events.push(/set_config/.test(sql) ? "timeout" : `lock:${args[0]}`); return { rows: [] } } }
  const pg = { transaction: async (fn: any) => fn(trx) }
  const records = {
    listPaymentRecords: async (f: any) => (f.id ? [{ id: "rec_1", kind: "payment", target_type: "order", target_id: "ord_1", medusa_payment_id: "pay_1", amount: 10, currency_code: "bhd", method: "cash_in_store" }] : []),
    createPaymentRecords: jest.fn(async () => { events.push("write-record"); throw writeError() }),
  }
  const payment = { refundPayment: jest.fn(async () => { events.push("refund"); return { refunds: [{ id: "ref_1", created_at: new Date() }] } }) }
  const orders = { addOrderTransactions: jest.fn(async () => { events.push("order-tx") }) }
  const query = { graph: async () => ({ data: [order] }) }
  const container: any = {
    resolve: (k: any) => {
      if (k === MERCHANT_PAYMENTS_MODULE) return records
      if (k === Modules.PAYMENT) return payment
      if (k === Modules.ORDER) return orders
      if (k === ContainerRegistrationKeys.QUERY) return query
      return pg
    },
  }
  ;(refundPaymentWorkflow as any).mockReturnValue({ run: async () => { events.push("refund-workflow"); return { result: { refunds: [{ id: "ref_1", created_at: new Date() }] } } } })
  return { events, container, ctx: { container, tenantId: "ten_1", actor: { id: "u1", type: "api", name: "Tester" } } }
}

describe("refund lock mapping around money-moving steps", () => {
  for (const [label, make] of [["55P03", lockTimeout], ["a lock timeout in the cause chain", wrappedLockTimeout]] as const) {
    it(`recordRefund: ${label} after the refund workflow is not refund_in_progress`, async () => {
      const s = setup(make)
      const err: any = await recordRefund(s.ctx, { target: { type: "order", id: "ord_1" }, amount: 2, method: "cash_in_store" as any, note: "n" }).catch((e) => e)
      expect(s.events).toContain("refund-workflow")
      expect(s.events).toContain("write-record")
      expect(err?.details?.reason).not.toBe("refund_in_progress")
      expect(err?.details?.retryable).not.toBe(true)
    })

    it(`reversePayment: ${label} after Modules.PAYMENT.refundPayment is not refund_in_progress`, async () => {
      const s = setup(make)
      const err: any = await reversePayment(s.ctx, "rec_1", "mistake").catch((e) => e)
      expect(s.events).toEqual(expect.arrayContaining(["refund", "order-tx", "write-record"]))
      expect(err?.details?.reason).not.toBe("refund_in_progress")
      expect(err?.details?.retryable).not.toBe(true)
    })
  }

  it("a lock timeout while acquiring the advisory lock is still refund_in_progress and nothing is refunded", async () => {
    const s = setup(lockTimeout)
    const pg = s.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    pg.transaction = async (fn: any) => fn({ raw: async (sql: string) => { if (/pg_advisory_xact_lock/.test(sql)) throw lockTimeout(); return { rows: [] } } })
    const err: any = await reversePayment(s.ctx, "rec_1", "mistake").catch((e) => e)
    expect(err.details).toEqual({ reason: "refund_in_progress", retryable: true })
    expect(s.events).not.toContain("refund")
  })
})
