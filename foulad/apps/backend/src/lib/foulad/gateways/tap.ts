import crypto from "crypto"
import { type Gateway, type GatewayStatus, type Mode, GatewayError, fixed, http, localStandIn, safeEqual } from "./types"

/**
 * Tap Payments (https://developers.tap.company), checked against Tap's public API reference and Tap's own
 * WooCommerce plugin (github.com/Tap-Payments/Tap-WooCommerce-V2):
 * - Hosted payment page: POST /v2/charges with source.id src_all (or src_card / src_bh.benefit) returns
 *   transaction.url. The shopper pays there and is sent to redirect.url with ?tap_id=chg_…
 * - The result is always read server-side: GET /v2/charges/{id}. A charge completes only when CAPTURED with
 *   the session's exact amount and currency (checked by the payment runtime).
 * - reference.idempotent (Tap's documented idempotency; 24 hours) is the Sedra session id for charges and a
 *   key derived from Medusa's refund idempotency key for refunds, so retries never charge or refund twice.
 *   Tap documents no idempotency header.
 * - Webhooks (post.url) are verified with the `hashstring` header: HMAC-SHA256(secret key) over
 *   x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{reference.gateway}x_payment_reference
 *   {reference.payment}x_status{status}x_created{created}, amount rounded to the currency's decimals (BHD, KWD,
 *   OMR, JOD: 3). created is transaction.created for charges and created for refunds.
 * - One API host for both environments; sk_test_ keys are sandbox and sk_live_ keys are live.
 * Status: aligned with the public documentation; pending confirmation with Tap test keys.
 */
// Local stand-in only (loopback host, local development): otherwise credentials always go to Tap.
const BASE = () => localStandIn(process.env.TAP_API_URL) ?? "https://api.tap.company"
const auth = (creds: Record<string, string>) => ({ authorization: `Bearer ${creds.secret_key}`, "content-type": "application/json", accept: "application/json" })

/** Tap charge statuses (API reference, "Post Payment Response Details") plus AUTHORIZED for authorizations. */
export const TAP_STATUS: Record<string, GatewayStatus> = {
  CAPTURED: "captured", AUTHORIZED: "authorized",
  INITIATED: "pending", IN_PROGRESS: "pending", PENDING: "pending",
  // UNKNOWN means Tap could not determine the outcome yet: never complete it, never treat it as final either.
  UNKNOWN: "pending",
  ABANDONED: "canceled", CANCELLED: "canceled", VOID: "canceled",
  FAILED: "failed", DECLINED: "failed", RESTRICTED: "failed", TIMEDOUT: "failed", NOT_CAPTURED: "failed",
}
const norm = (s: unknown) => String(s ?? "").trim().toUpperCase().replace(/\s+/g, "_")
/** Unrecognized statuses stay pending (re-checked later) rather than completing or failing a payment. */
export const tapStatus = (raw: unknown): GatewayStatus => TAP_STATUS[norm(raw)] ?? "pending"

/** Secret key must match the account mode: a live key never runs a sandbox payment and the reverse. */
function assertKeyMode(creds: Record<string, string>, mode: Mode) {
  const k = String(creds.secret_key ?? "")
  if (!/^sk_(test|live)_/.test(k)) throw new GatewayError("Tap secret key is missing or malformed", "invalid_credentials")
  if ((mode === "live") !== k.startsWith("sk_live_")) throw new GatewayError(mode === "live" ? "A live Tap account needs an sk_live_ key" : "A sandbox Tap account needs an sk_test_ key", "invalid_credentials")
}

const SOURCES = ["src_all", "src_card", "src_bh.benefit"]
function sourceFor(creds: Record<string, string>, currency: string) {
  const s = creds.payment_source || "src_all"
  if (!SOURCES.includes(s)) throw new GatewayError("Unsupported Tap payment source", "invalid_credentials")
  // Tap: "Benefit only supports payments in BHD".
  if (s === "src_bh.benefit" && currency.toLowerCase() !== "bhd") throw new GatewayError("BENEFIT through Tap accepts BHD only", "unsupported_currency")
  return s
}

/** Tap wants phone.country_code (no "+") and phone.number (without the country code). */
const CODES = ["973", "966", "971", "965", "974", "968", "962", "20", "44", "1"]
export function tapPhone(raw?: string): { country_code: string; number: string } | undefined {
  if (!raw) return undefined
  const intl = /^\s*(\+|00)/.test(raw)
  let d = raw.replace(/\D/g, "")
  if (raw.trim().startsWith("00")) d = d.slice(2)
  if (d.length < 7) return undefined
  if (intl || d.length > 8) {
    const cc = CODES.find((c) => d.startsWith(c) && d.length - c.length >= 7)
    if (cc) return { country_code: cc, number: d.slice(cc.length) }
    if (intl) return undefined
  }
  // A local 8-digit number: Sedra businesses are in Bahrain.
  return d.length === 8 ? { country_code: "973", number: d } : undefined
}

/** The exact string Tap signs for a charge or refund notification. */
export function tapHashString(body: any) {
  const cur = String(body?.currency ?? "")
  const created = body?.object === "refund" || String(body?.id ?? "").startsWith("re_") ? body?.created : body?.transaction?.created
  return `x_id${body?.id ?? ""}x_amount${fixed(Number(body?.amount), cur)}x_currency${cur}x_gateway_reference${body?.reference?.gateway ?? ""}x_payment_reference${body?.reference?.payment ?? ""}x_status${body?.status ?? ""}x_created${created ?? ""}`
}

const refundStatus = (raw: string) => (raw === "REFUNDED" ? "refunded" : ["FAILED", "DECLINED", "CANCELLED", "REJECTED"].includes(raw) ? "failed" : "pending") as "refunded" | "pending" | "failed"

export const tap: Gateway = {
  id: "tap",
  async testConnection(creds, mode) {
    try { assertKeyMode(creds, mode) } catch (e: any) { return { ok: false, message: e.message } }
    const r = await http(`${BASE()}/v2/charges/list`, { method: "POST", headers: auth(creds), body: JSON.stringify({ limit: 1 }) })
    if (r.status === 401 || r.status === 403) return { ok: false, message: "Tap rejected the secret key" }
    return r.ok ? { ok: true } : { ok: false, message: `Tap answered HTTP ${r.status}` }
  },
  async createCheckout(creds, mode, i) {
    assertKeyMode(creds, mode)
    const phone = tapPhone(i.customer?.phone)
    const body = {
      amount: Number(fixed(i.amount, i.currency)), currency: i.currency.toUpperCase(), customer_initiated: true, threeDSecure: true, save_card: false,
      description: i.description?.slice(0, 200), metadata: { sedra_reference: i.reference, ...(i.metadata ?? {}) },
      reference: { transaction: i.reference, order: i.reference, idempotent: i.reference },
      customer: { first_name: i.customer?.first_name || "Customer", last_name: i.customer?.last_name, email: i.customer?.email, ...(phone ? { phone } : {}) },
      ...(creds.merchant_id ? { merchant: { id: creds.merchant_id } } : {}),
      source: { id: sourceFor(creds, i.currency) }, redirect: { url: i.return_url }, ...(i.webhook_url ? { post: { url: i.webhook_url } } : {}),
    }
    const r = await http(`${BASE()}/v2/charges`, { method: "POST", headers: { ...auth(creds), lang_code: "en" }, body: JSON.stringify(body) })
    if (!r.ok || !r.json?.id || !r.json?.transaction?.url) throw new GatewayError(r.json?.errors?.[0]?.description ?? `Tap answered HTTP ${r.status}`, "provider_error", r.status)
    return { provider_ref: r.json.id, redirect_url: r.json.transaction.url }
  },
  async fetchStatus(creds, mode, providerRef, ctx) {
    assertKeyMode(creds, mode)
    const r = await http(`${BASE()}/v2/charges/${encodeURIComponent(providerRef)}`, { headers: auth(creds) })
    if (!r.ok || !r.json?.id) throw new GatewayError(`Tap answered HTTP ${r.status}`, "provider_error", r.status)
    const c = r.json
    const raw = norm(c.status) || "UNKNOWN"
    let status = tapStatus(raw)
    // The charge must be the one this session created (Tap echoes reference.transaction).
    const ref = c.reference?.transaction ?? c.metadata?.sedra_reference
    if (c.id !== providerRef || (ref && ctx.reference && ref !== ctx.reference)) return { status: "failed", provider_ref: providerRef, raw_status: "REFERENCE_MISMATCH" }
    // Tap's charge object does not document a refund total: only report one when Tap includes it.
    const refunded = c.refunds == null ? undefined : Number(c.refunds?.amount ?? 0) || (Array.isArray(c.refunds) ? c.refunds.filter((x: any) => norm(x.status) !== "FAILED").reduce((s: number, x: any) => s + Number(x.amount ?? 0), 0) : 0)
    if (status === "captured" && refunded && refunded > 0) status = refunded >= Number(c.amount) - 0.0005 ? "refunded" : "partially_refunded"
    const captured = status === "captured" || status.endsWith("refunded") ? Number(c.amount) : 0
    return {
      status, provider_ref: c.id, amount: Number(c.amount), captured, refunded, currency: String(c.currency ?? "").toLowerCase(), raw_status: raw,
      detail: { reference: ref ?? null, gateway_reference: c.reference?.gateway ?? null, payment_reference: c.reference?.payment ?? null, payment_method: c.source?.payment_method ?? null, response_code: c.response?.code ?? null },
    }
  },
  async refund(creds, mode, providerRef, amount, currency, ctx) {
    assertKeyMode(creds, mode)
    const body = {
      charge_id: providerRef, amount: Number(fixed(amount, currency)), currency: currency.toUpperCase(), reason: "requested_by_customer",
      reference: { merchant: ctx.refund_reference, idempotent: ctx.refund_reference }, metadata: { sedra_reference: ctx.reference, note: ctx.note?.slice(0, 100) ?? "" },
    }
    const r = await http(`${BASE()}/v2/refunds`, { method: "POST", headers: auth(creds), body: JSON.stringify(body) })
    if (!r.ok || !r.json?.id) throw new GatewayError(r.json?.errors?.[0]?.description ?? `Tap answered HTTP ${r.status}`, "provider_error", r.status)
    const raw = norm(r.json.status)
    return { refund_ref: r.json.id, status: refundStatus(raw), raw_status: raw }
  },
  async fetchRefund(creds, mode, _providerRef, refundRef) {
    assertKeyMode(creds, mode)
    const r = await http(`${BASE()}/v2/refunds/${encodeURIComponent(refundRef)}`, { headers: auth(creds) })
    if (!r.ok || !r.json?.id) throw new GatewayError(`Tap answered HTTP ${r.status}`, "provider_error", r.status)
    const raw = norm(r.json.status)
    return { refund_ref: r.json.id, status: refundStatus(raw), raw_status: raw, amount: Number(r.json.amount) }
  },
  verifyWebhook(creds, headers, body) {
    const given = String(headers?.["hashstring"] ?? "")
    if (!body?.id || !given || !creds.secret_key) return null
    const want = crypto.createHmac("sha256", creds.secret_key).update(tapHashString(body)).digest("hex")
    if (!safeEqual(want, given.toLowerCase())) return null
    const isRefund = body.object === "refund" || String(body.id).startsWith("re_")
    if (isRefund) {
      if (!body.charge_id) return null
      return { kind: "refund", provider_ref: String(body.charge_id), refund_ref: String(body.id), reference: body.metadata?.sedra_reference, status: refundStatus(norm(body.status)) === "refunded" ? "refunded" : "pending", amount: Number(body.amount), event_id: `${body.id}:${norm(body.status)}` }
    }
    return { kind: "payment", provider_ref: body.id, reference: body.reference?.transaction ?? body.metadata?.sedra_reference, status: tapStatus(body.status), amount: Number(body.amount), event_id: `${body.id}:${norm(body.status)}` }
  },
}
