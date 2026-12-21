import crypto from "crypto"
import { derivedKeys } from "./secret-box"
import { EXTERNAL_REFUND_KEY_PREFIX } from "./offline-payments"

/**
 * The record-only marker of an external refund (money already returned at the provider's own portal).
 * Medusa's refund route accepts a caller-supplied idempotency_key, so a bare prefix proves nothing: the key carries an
 * HMAC-SHA256 over (tenant, provider, provider refund reference, payment) made with a key derived from the server's
 * sealing key. Only server code can build it; the gateway provider skips the provider call only when it verifies.
 *
 * Key: external_refund:<provider>:<provider refund reference>:<64 hex>. Same inputs give the same key (replays stay idempotent).
 * The payment binding is the payment session reference stored in the payment's data (the gateway provider is not given the payment id).
 */
const PURPOSE = "external-refund-key:v1"
const SIG_RE = /^[0-9a-f]{64}$/

const mac = (key: Buffer, tenantId: string, provider: string, reference: string, paymentRef: string) =>
  crypto.createHmac("sha256", key).update(JSON.stringify([tenantId, provider, reference, paymentRef])).digest("hex")

export function buildExternalRefundKey(i: { tenantId: string; provider: string; reference: string; paymentRef: string }): string {
  const [key] = derivedKeys(PURPOSE)
  if (!key) throw new Error("Secure secret storage is not configured on this server")
  return `${EXTERNAL_REFUND_KEY_PREFIX}${i.provider}:${i.reference}:${mac(key, i.tenantId, i.provider, i.reference, i.paymentRef)}`
}

/** The provider and reference a valid key was signed for in this tenant and payment; null for anything else (never throws). */
export function verifyExternalRefundKey(key: unknown, ctx: { tenantId: unknown; paymentRef: unknown }): { provider: string; reference: string } | null {
  try {
    if (typeof key !== "string" || !key.startsWith(EXTERNAL_REFUND_KEY_PREFIX)) return null
    if (typeof ctx.tenantId !== "string" || !ctx.tenantId || typeof ctx.paymentRef !== "string" || !ctx.paymentRef) return null
    const body = key.slice(EXTERNAL_REFUND_KEY_PREFIX.length)
    const cut = body.lastIndexOf(":")
    const sig = body.slice(cut + 1)
    const head = body.slice(0, cut)
    const i = head.indexOf(":")
    if (cut < 0 || i < 1 || i === head.length - 1 || !SIG_RE.test(sig)) return null
    const provider = head.slice(0, i), reference = head.slice(i + 1)
    const given = Buffer.from(sig, "hex")
    let ok = false
    for (const k of derivedKeys(PURPOSE)) {
      const want = Buffer.from(mac(k, ctx.tenantId, provider, reference, ctx.paymentRef), "hex")
      if (crypto.timingSafeEqual(given, want)) ok = true
    }
    return ok ? { provider, reference } : null
  } catch {
    return null
  }
}
