/**
 * Why a vending transaction has no order reference (devices.vends.list `order_reference_reason`), instead of a silent null.
 * A vend only gets its order when payment is confirmed (devices.ts confirmVendPayment), so an unpaid vend has none by design;
 * a vend in a paid-or-later state with no visible order is order_not_found.
 */
export type VendOrderReason = "not_paid_yet" | "cancelled_before_payment" | "order_not_found"

/** Statuses a vend only reaches after its order was created. */
export const VEND_AFTER_PAYMENT = new Set(["paid", "dispensed", "dispense_failed", "refund_requested", "refunded"])

export function vendOrderReason(status: string, hasVisibleOrder: boolean): VendOrderReason | null {
  if (hasVisibleOrder) return null
  if (status === "created") return "not_paid_yet"
  if (status === "cancelled") return "cancelled_before_payment"
  return VEND_AFTER_PAYMENT.has(status) ? "order_not_found" : "not_paid_yet"
}
