/**
 * Payment gateway adapters (merchant commerce payments). Each adapter talks to ONE provider with the merchant's
 * own credentials. Sedra never trusts a browser redirect: every payment is confirmed server-to-server
 * (status lookup, signed webhook, or the provider's encrypted response) before an order is completed.
 */
import crypto from "crypto"
import { isLocalDevelopment } from "../runtime-env"

export type Mode = "sandbox" | "live"
export type Creds = Record<string, string>
export type GatewayStatus = "pending" | "authorized" | "captured" | "failed" | "canceled" | "refunded" | "partially_refunded"

export type CheckoutInput = {
  reference: string // Sedra payment session id (unique per attempt)
  amount: number // major units
  currency: string // ISO lower-case
  return_url: string // provider sends the shopper back here (Sedra backend return route)
  webhook_url?: string
  description?: string
  customer?: { first_name?: string; last_name?: string; email?: string; phone?: string }
  merchant_name?: string
  metadata?: Record<string, string>
}
export type CheckoutResult = { provider_ref: string; redirect_url: string; extra?: Record<string, unknown> }
export type StatusResult = { status: GatewayStatus; provider_ref: string; amount?: number; captured?: number; refunded?: number; currency?: string; raw_status?: string; detail?: Record<string, unknown> }
export type RefundResult = { refund_ref: string; status: "refunded" | "pending" | "failed"; raw_status?: string }

export interface Gateway {
  id: "tap" | "credimax" | "benefit"
  /** Cheap authenticated call proving the credentials work (no money moves). */
  testConnection(creds: Creds, mode: Mode): Promise<{ ok: boolean; message?: string }>
  createCheckout(creds: Creds, mode: Mode, i: CheckoutInput): Promise<CheckoutResult>
  /** Server-side truth for one payment. `returned` carries what the provider sent back on return (if any). */
  fetchStatus(creds: Creds, mode: Mode, providerRef: string, ctx: { reference: string; returned?: Record<string, string>; extra?: Record<string, unknown> }): Promise<StatusResult>
  refund(creds: Creds, mode: Mode, providerRef: string, amount: number, currency: string, ctx: { reference: string; note?: string; refund_reference: string }): Promise<RefundResult>
  /** Server-side status of one refund (reconciliation uses it when the payment lookup does not report refunds). */
  fetchRefund?(creds: Creds, mode: Mode, providerRef: string, refundRef: string): Promise<RefundResult & { amount?: number }>
  /** Verifies a webhook and returns which payment it is about, or null when it is not authentic. */
  verifyWebhook?(creds: Creds, headers: Record<string, any>, body: any): WebhookResult | null
}
export type WebhookResult = {
  provider_ref: string
  reference?: string
  status: GatewayStatus
  amount?: number
  /** "refund" when the notification is about a refund of the payment (provider_ref is still the payment). */
  kind?: "payment" | "refund"
  /** The provider's notification id when it sends one (duplicate deliveries share it). */
  event_id?: string
  refund_ref?: string
}

/** Provider amount precision. Deliberately NOT the platform precision table: signed provider strings and charge amounts must not change with it. */
export const DECIMALS = (cur: string) => (["bhd", "kwd", "omr", "jod", "tnd", "lyd", "iqd"].includes(cur.toLowerCase()) ? 3 : 2)
export const fixed = (amount: number, cur: string) => Number(amount).toFixed(DECIMALS(cur))

/** Largest provider response Sedra reads (bytes); larger answers are refused while streaming. */
export const MAX_RESPONSE_BYTES = 1_000_000

/**
 * Every provider call. Requests carry credentials (Basic auth, Bearer keys, the BENEFIT tranportal password in the
 * body), so redirects are never followed: a 307/308 would re-send them to wherever it points (QA V1). A redirect is
 * a provider_unavailable error. Responses are read as a stream and capped at maxBytes (QA V5).
 */
export async function http(url: string, init: RequestInit & { timeoutMs?: number; maxBytes?: number } = {}) {
  const { timeoutMs, maxBytes, ...rest } = init
  const limit = maxBytes ?? MAX_RESPONSE_BYTES
  let res: Response
  try {
    res = await fetch(url, { ...rest, redirect: "error", signal: AbortSignal.timeout(timeoutMs ?? 20_000) })
  } catch (e: any) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e
    // undici rejects a redirect under redirect: "error" with a TypeError; network failures land here too.
    throw new GatewayError("The provider could not be reached (redirects are refused)", "provider_unavailable")
  }
  if (res.status >= 300 && res.status < 400) throw new GatewayError(`The provider answered with a redirect (HTTP ${res.status}); refused`, "provider_unavailable", res.status)
  const text = await readCapped(res, limit)
  let json: any = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: res.status, ok: res.ok, json, text }
}

async function readCapped(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers?.get?.("content-length") ?? NaN)
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel?.().catch(() => {})
    throw new GatewayError(`The provider response is too large (${declared} bytes)`, "provider_error", res.status)
  }
  const reader = (res.body as any)?.getReader?.()
  if (!reader) {
    // Non-streaming responses (test doubles): still capped.
    const t = await res.text()
    if (Buffer.byteLength(t) > limit) throw new GatewayError("The provider response is too large", "provider_error", res.status)
    return t
  }
  const chunks: Buffer[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      throw new GatewayError("The provider response is too large", "provider_error", res.status)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString("utf8")
}

export class GatewayError extends Error {
  constructor(message: string, public reason: string, public status?: number) { super(redact(String(message ?? "")).slice(0, 300)) }
}

/**
 * Removes anything that looks like a credential from text that may be stored or shown (provider error messages,
 * event details, reconciliation errors). Belt and braces: adapters never put credentials in these places.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|pk)_(?:test|live)_[A-Za-z0-9]+/g, // Tap keys
  /\b(?:basic|bearer)\s+[A-Za-z0-9+/=._-]{8,}/gi, // authorization header values
  /\b(?:merchant\.[A-Za-z0-9_-]+):[^\s"'@]+/g, // user:password pairs for the Mastercard Gateway
]
const SECRET_ASSIGNMENT = /\b(password|passwd|pwd|secret|api_password|apiPassword|secret_key|resource_key|tranportal_password|webhook_secret|authorization|hashstring)(["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi
export function redact(text: string): string {
  let out = String(text ?? "")
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]")
  return out.replace(SECRET_ASSIGNMENT, (_m, k, sep) => `${k}${sep}[redacted]`)
}
/** Keys whose values are never stored in events or returned by APIs. */
const SECRET_KEY = /(secret|secret_key|password|passwd|resource_key|api_key|authorization|hashstring|card_number|cvv|cvc|success_indicator)$/i
/** Deep copy of an event detail with secret-looking keys dropped and strings redacted. */
export function sanitizeDetail<T>(v: T, depth = 0): T {
  if (depth > 6) return null as any
  if (typeof v === "string") return redact(v) as any
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => sanitizeDetail(x, depth + 1)) as any
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as any)) if (!SECRET_KEY.test(k)) out[k] = sanitizeDetail(x, depth + 1)
    return out as any
  }
  return v
}
/** Constant-time comparison of two non-empty strings. */
export function safeEqual(a: unknown, b: unknown) {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""))
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y)
}
export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
/** Stable provider-safe id derived from an idempotency key (same key, same id: retries never refund twice). */
export const stableRef = (prefix: string, key: string, len = 24) => `${prefix}${sha256(key).slice(0, len)}`

/**
 * A provider-host override (TAP_API_URL, CREDIMAX_API_BASE, BENEFIT_SANDBOX_HOST, BENEFIT_LIVE_HOST) is honoured
 * only for a local stand-in: in positively identified local development, and only when it points at a loopback
 * host (localhost, *.localhost, 127.0.0.1, ::1). Anything else (a production process, a live or third-party host,
 * an unparsable value) returns null and the caller uses the provider's own host. Credentials therefore never
 * reach a host chosen through the environment, and a sandbox account can never be pointed at a live endpoint.
 */
export function localStandIn(raw: string | undefined): string | null {
  if (!raw || !isLocalDevelopment()) return null
  let u: URL
  try { u = new URL(raw) } catch { return null }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (!(h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "::1")) return null
  return raw.replace(/\/$/, "")
}
