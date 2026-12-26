import { VEND_AFTER_PAYMENT, vendOrderReason } from "../vend-reference"

describe("vend order reference reason", () => {
  it("says why there is no order instead of a silent null", () => {
    expect(vendOrderReason("created", false)).toBe("not_paid_yet")
    expect(vendOrderReason("cancelled", false)).toBe("cancelled_before_payment")
    for (const s of VEND_AFTER_PAYMENT) expect(vendOrderReason(s, false)).toBe("order_not_found")
  })
  it("has no reason when a visible order exists, in any status", () => {
    for (const s of ["created", "paid", "dispensed", "dispense_failed", "refund_requested", "refunded", "cancelled"]) expect(vendOrderReason(s, true)).toBeNull()
  })
  it("covers exactly the states reached after payment", () => {
    expect([...VEND_AFTER_PAYMENT].sort()).toEqual(["dispense_failed", "dispensed", "paid", "refund_requested", "refunded"])
  })
})
