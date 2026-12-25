/**
 * What a shopper may put in a payment session's `data`. The Payment module copies the request data into the stored
 * session next to what the provider returns, and Sedra reads server-side state from that record, so shopper requests
 * keep only the inputs the providers ask a shopper for. Server code is not affected.
 */
const SHOPPER_DATA_KEYS = ["method", "return_url", "email", "scenario", "capture"] as const

export function shopperPaymentData(data: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!data || typeof data !== "object") return out
  for (const k of SHOPPER_DATA_KEYS) {
    const v = (data as Record<string, unknown>)[k]
    if (typeof v === "string") out[k] = v
  }
  return out
}

/** The manual system provider: it authorizes without any money and is for the business's own admin use. */
export const SYSTEM_PAYMENT_PROVIDER_ID = "pp_system_default"
