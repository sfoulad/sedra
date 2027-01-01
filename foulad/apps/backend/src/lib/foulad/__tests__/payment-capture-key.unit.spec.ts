import { amountWithin, captureAttemptId, captureAttemptKey, capturedSum, remainingToCapture } from "../payment-capture-key"
import { isDefiniteRefusal, paymentCaptureKey } from "../payment-capture-guard"
import { FouladError } from "../errors"
import { orderCreditKeys } from "../order-credit-lock"
import { bookingRefundKeys, refundLockKey } from "../refund-lock"
import { MedusaError } from "@medusajs/framework/utils"

const base = { tenantId: "ten_a", paymentId: "pay_1" }

describe("captureAttemptKey (idempotency key derivation)", () => {
  it("every request for the rest of the payment is one intent: the key is `full`, whatever key or entry point it came with", () => {
    expect(captureAttemptKey({ ...base })).toBe("full")
    expect(captureAttemptKey({ ...base, idempotencyKey: "k1" })).toBe("full")
    expect(captureAttemptKey({ ...base, natural: "vend:9" })).toBe("full")
    expect(captureAttemptKey({ ...base, amount: null })).toBe("full")
    expect(captureAttemptKey({ ...base, amount: "" })).toBe("full")
  })

  it("a fixed amount with the same caller key is the same key; another key, payment or tenant is another key", () => {
    const k = (o: object) => captureAttemptKey({ ...base, amount: "4.000", ...o })
    expect(k({ idempotencyKey: "rec-1" })).toBe(k({ idempotencyKey: "rec-1" }))
    expect(k({ idempotencyKey: "rec-1" })).toBe(k({ idempotencyKey: " rec-1 " }))
    expect(k({ idempotencyKey: "rec-1" })).not.toBe(k({ idempotencyKey: "rec-2" }))
    expect(k({ idempotencyKey: "rec-1" })).not.toBe(k({ idempotencyKey: "rec-1", paymentId: "pay_2" }))
    expect(k({ idempotencyKey: "rec-1" })).not.toBe(k({ idempotencyKey: "rec-1", tenantId: "ten_b" }))
    expect(k({ idempotencyKey: "rec-1" })).toMatch(/^key:[0-9a-f]{64}$/)
    expect(k({ natural: "booking:b1:deposit" })).toBe(k({ idempotencyKey: "booking:b1:deposit" }))
  })

  it("a fixed amount with no key has an identity only when it is the whole authorised amount; any other is refused", () => {
    expect(captureAttemptKey({ ...base, amount: "11", authorised: "11.000" })).toBe("full")
    expect(captureAttemptKey({ ...base, amount: 11, authorised: { value: "11", precision: 20 } })).toBe("full")
    for (const i of [{ amount: "4.000", authorised: "11" }, { amount: "10.999", authorised: "11" }, { amount: "11.001", authorised: "11" }, { amount: 1 }, { amount: "4", authorised: "11", idempotencyKey: "   " }]) {
      expect(() => captureAttemptKey({ ...base, ...i })).toThrow(expect.objectContaining({ details: { reason: "capture_key_required" } }))
    }
  })
})

describe("captureAttemptId", () => {
  it("is deterministic from payment id and attempt number, and distinct otherwise", () => {
    expect(captureAttemptId("pay_1", 1)).toBe(captureAttemptId("pay_1", 1))
    expect(captureAttemptId("pay_1", 1)).not.toBe(captureAttemptId("pay_1", 2))
    expect(captureAttemptId("pay_1", 1)).not.toBe(captureAttemptId("pay_2", 1))
    expect(captureAttemptId("pay_1", 1)).toMatch(/^capatt_[0-9a-f]{26}$/)
  })
})

describe("amounts (exact decimals, BHD 3)", () => {
  it("sums captures and never goes below zero remaining", () => {
    expect(capturedSum([{ amount: "4.000" }, { raw_amount: { value: "3.500", precision: 20 } }])).toBe("7.5")
    expect(capturedSum([])).toBe("0")
    expect(remainingToCapture("11.000", "7.5")).toBe("3.5")
    expect(remainingToCapture("11", "11")).toBe("0")
    expect(remainingToCapture("11", "12")).toBe("0")
  })
  it("compares exactly: a thousandth over is refused, equal passes, and 0.1 + 0.2 is not float noise", () => {
    expect(amountWithin("3.500", "3.5")).toBe(true)
    expect(amountWithin("3.501", "3.5")).toBe(false)
    expect(amountWithin("10.0004", "10")).toBe(false)
    expect(amountWithin(0.3, remainingToCapture("0.6", "0.3"))).toBe(true)
  })
})

describe("guard helpers", () => {
  it("the capture lock is the canonical per-payment key, not a second one", () => {
    expect(paymentCaptureKey("pay_1")).toBe("sedra:refund:pay_1")
    expect(paymentCaptureKey("pay_1")).toBe(refundLockKey("pay_1"))
    expect(paymentCaptureKey("pay_2")).not.toBe(paymentCaptureKey("pay_1"))
  })
  it("lock order: order credit keys (sorted), then booking/refund keys, then the per-payment key (the capture lock is the refund key), in every call", () => {
    const cap = paymentCaptureKey("pay_1")
    expect(orderCreditKeys("ten_a", ["ord_b", "ord_a"], [cap])).toEqual(["sedra:order-credit:ten_a:ord_a", "sedra:order-credit:ten_a:ord_b", cap])
    expect(orderCreditKeys("ten_a", [], [...bookingRefundKeys("bk_1"), cap])).toEqual(["sedra:refund:booking:bk_1", cap])
  })
  it("only a definite refusal is a failed attempt; a lost or unclear answer is uncertain", () => {
    expect(isDefiniteRefusal(new MedusaError(MedusaError.Types.NOT_ALLOWED, "declined"))).toBe(true)
    expect(isDefiniteRefusal(new MedusaError(MedusaError.Types.INVALID_DATA, "bad"))).toBe(true)
    expect(isDefiniteRefusal(new FouladError("conflict", "x"))).toBe(true)
    expect(isDefiniteRefusal(new Error("ETIMEDOUT"))).toBe(false)
    expect(isDefiniteRefusal(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toBe(false)
    expect(isDefiniteRefusal(new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "unclear"))).toBe(false)
    expect(isDefiniteRefusal(undefined)).toBe(false)
  })
})
