import { type Gateway, type GatewayStatus, type Mode, GatewayError, fixed, http, localStandIn, safeEqual, sha256 } from "./types"

/**
 * CrediMax (Mastercard Gateway, Hosted Checkout), checked against the Mastercard Gateway API reference for
 * version 100 (Initiate Checkout, Retrieve Order, Refund) and the webhook notification guide:
 * - POST /api/rest/version/100/merchant/{merchantId}/session with apiOperation INITIATE_CHECKOUT,
 *   interaction.operation PURCHASE, interaction.merchant.name (required, max 40), returnUrl and cancelUrl,
 *   order.id (unique, max 40), order.amount, order.currency, order.description (max 127) and
 *   order.notificationUrl (webhooks, when enabled in Merchant Administration). Basic auth merchant.{id}:{password}.
 * - The shopper is sent to a small Sedra page that opens the hosted payment page (the gateway's Checkout script,
 *   which Sedra storefronts never load). The gateway returns to returnUrl with ?resultIndicator.
 * - The gateway returns resultIndicator equal to the session's successIndicator for successful payments only.
 *   Sedra keeps only a SHA-256 of successIndicator (payment session data is visible to the shopper) and treats it
 *   as a signal; the authoritative result is the server-side order lookup (GET …/order/{id}): only CAPTURED with
 *   the session's amount and currency completes a payment.
 * - Refunds: PUT …/order/{id}/transaction/{transactionId} with apiOperation REFUND. The transaction id is derived
 *   from Medusa's refund idempotency key, so a retried refund reuses the same transaction id.
 * - Webhooks carry X-Notification-Secret (32 characters, from Merchant Administration); duplicate deliveries share
 *   X-Notification-ID. A webhook only triggers a fresh order lookup.
 * The merchant's former WooCommerce plugin (API version 73, PURCHASE, successIndicator compared on return, no order
 * lookup, no refunds, no webhooks) needed nothing beyond this. Status: aligned with the public documentation;
 * pending confirmation with a CrediMax TEST merchant profile.
 */
const VERSION = () => process.env.CREDIMAX_API_VERSION || "100"
// Only Mastercard Gateway hosts: the merchant-supplied host never sends credentials anywhere else.
const host = (creds: Record<string, string>) => {
  const h = (creds.gateway_host || "credimax.gateway.mastercard.com").toLowerCase()
  if (!/^[a-z0-9-]+\.gateway\.mastercard\.com$/.test(h)) throw new GatewayError("Gateway host must be a Mastercard Gateway host", "invalid_credentials")
  return h
}
/**
 * Owner rule: sandbox credentials must never allow real transactions. Sandbox and live share the gateway host, so
 * the merchant id decides: Mastercard Gateway test profiles start with "TEST" (case-insensitive). A sandbox account
 * must use a TEST merchant id and a live account must not. Checked before every outbound call.
 */
export function assertMerchantMode(creds: Record<string, string>, mode: Mode) {
  const id = String(creds.merchant_id ?? "")
  if (!id) throw new GatewayError("CrediMax merchant id is missing", "invalid_credentials")
  const test = /^test/i.test(id)
  if (mode === "sandbox" && !test) throw new GatewayError("A sandbox CrediMax account needs a TEST merchant id (Mastercard Gateway test profile); this id would reach the live merchant", "invalid_credentials")
  if (mode === "live" && test) throw new GatewayError("A live CrediMax account cannot use a TEST merchant id", "invalid_credentials")
}
// Tests may point at a local stand-in (loopback host, local development only; see localStandIn).
const root = (creds: Record<string, string>) => localStandIn(process.env.CREDIMAX_API_BASE) ?? `https://${host(creds)}`
// Every outbound call builds its URL here, so the sandbox/live merchant-id rule runs before any request.
const base = (creds: Record<string, string>, mode: Mode) => {
  assertMerchantMode(creds, mode)
  return `${root(creds)}/api/rest/version/${VERSION()}/merchant/${encodeURIComponent(creds.merchant_id)}`
}
const auth = (creds: Record<string, string>) => ({ authorization: `Basic ${Buffer.from(`merchant.${creds.merchant_id}:${creds.api_password}`).toString("base64")}`, "content-type": "application/json" })
// The order id must be unique per payment attempt and at most 40 characters.
const orderId = (reference: string) => reference.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)

/** Order statuses of Retrieve Order (v100). Amounts decide refunds; status decides whether money was taken. */
const PAID = ["CAPTURED", "PARTIALLY_CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED", "EXCESSIVELY_REFUNDED", "REFUND_REQUESTED", "DISPUTED", "CHARGEBACK_PROCESSED"]
const FAILED = ["FAILED", "DECLINED", "AUTHENTICATION_UNSUCCESSFUL", "EXPIRED"]
const CANCELED = ["CANCELLED", "VOIDED"]
export function mpgsStatus(raw: string): GatewayStatus {
  const s = String(raw ?? "").toUpperCase()
  if (PAID.includes(s)) return "captured"
  if (s === "AUTHORIZED") return "authorized"
  if (FAILED.includes(s)) return "failed"
  if (CANCELED.includes(s)) return "canceled"
  // INITIATED, AUTHENTICATION_INITIATED, AUTHENTICATED, VERIFIED, unknown: not paid (yet).
  return "pending"
}
const refundResult = (result: string) => (result === "SUCCESS" ? "refunded" : result === "PENDING" ? "pending" : "failed") as "refunded" | "pending" | "failed"

export const credimax: Gateway = {
  id: "credimax",
  async testConnection(creds, mode) {
    host(creds)
    try { assertMerchantMode(creds, mode) } catch (e: any) { return { ok: false, message: e.message } }
    // A harmless lookup of an order that does not exist: 401/403 means the credentials are wrong.
    const o = await http(`${base(creds, mode)}/order/sedra-connection-check`, { headers: auth(creds) })
    if (o.status === 401 || o.status === 403) return { ok: false, message: "CrediMax rejected the merchant id or API password" }
    return o.status === 404 || o.status === 400 || o.ok ? { ok: true } : { ok: false, message: `CrediMax answered HTTP ${o.status}` }
  },
  async createCheckout(creds, mode, i) {
    const id = orderId(i.reference)
    const body = {
      apiOperation: "INITIATE_CHECKOUT",
      interaction: {
        operation: "PURCHASE", returnUrl: i.return_url, cancelUrl: i.return_url,
        merchant: { name: (i.merchant_name || "Sedra merchant").slice(0, 40) }, displayControl: { billingAddress: "HIDE", shipping: "HIDE" },
      },
      order: {
        id, amount: fixed(i.amount, i.currency), currency: i.currency.toUpperCase(), description: (i.description || `Order ${id}`).slice(0, 127),
        ...(i.webhook_url?.startsWith("https://") ? { notificationUrl: i.webhook_url } : {}),
      },
    }
    const r = await http(`${base(creds, mode)}/session`, { method: "POST", headers: auth(creds), body: JSON.stringify(body) })
    if (!r.ok || !r.json?.session?.id) throw new GatewayError(r.json?.error?.explanation ?? `CrediMax answered HTTP ${r.status}`, "provider_error", r.status)
    const si = r.json.successIndicator ? String(r.json.successIndicator) : null
    return { provider_ref: id, redirect_url: "", extra: { session_id: r.json.session.id, success_indicator_hash: si ? sha256(si) : null, gateway_host: host(creds) } }
  },
  async fetchStatus(creds, mode, providerRef, ctx) {
    const r = await http(`${base(creds, mode)}/order/${encodeURIComponent(providerRef)}`, { headers: auth(creds) })
    if (r.status === 404 || r.json?.error?.cause === "INVALID_REQUEST") return { status: "pending", provider_ref: providerRef, raw_status: "NOT_FOUND" }
    if (!r.ok) throw new GatewayError(r.json?.error?.explanation ?? `CrediMax answered HTTP ${r.status}`, "provider_error", r.status)
    const o = r.json
    if (o.id && String(o.id) !== providerRef) return { status: "failed", provider_ref: providerRef, raw_status: "REFERENCE_MISMATCH" }
    const raw = String(o.status ?? "").toUpperCase()
    const captured = Number(o.totalCapturedAmount ?? 0)
    const refunded = Number(o.totalRefundedAmount ?? 0)
    let status = mpgsStatus(raw)
    if (status === "captured" && !(captured > 0)) status = "pending"
    if (status === "captured" && refunded > 0) status = refunded >= captured - 0.0005 ? "refunded" : "partially_refunded"
    // resultIndicator vs successIndicator: a signal recorded for review; the order lookup above stays authoritative.
    const x: any = ctx.extra ?? {}
    const want = x.success_indicator_hash ?? (x.success_indicator ? sha256(String(x.success_indicator)) : null)
    const ri = ctx.returned?.resultIndicator
    const indicator = !ri || !want ? "none" : safeEqual(sha256(ri), want) ? "match" : "mismatch"
    return { status, provider_ref: providerRef, amount: Number(o.amount ?? 0), captured, refunded, currency: String(o.currency ?? "").toLowerCase(), raw_status: raw, detail: { result: o.result ?? null, indicator } }
  },
  async refund(creds, mode, providerRef, amount, currency, ctx) {
    const txn = ctx.refund_reference.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)
    const r = await http(`${base(creds, mode)}/order/${encodeURIComponent(providerRef)}/transaction/${encodeURIComponent(txn)}`, { method: "PUT", headers: auth(creds), body: JSON.stringify({ apiOperation: "REFUND", transaction: { amount: fixed(amount, currency), currency: currency.toUpperCase() } }) })
    if (!r.ok) throw new GatewayError(r.json?.error?.explanation ?? `CrediMax answered HTTP ${r.status}`, "provider_error", r.status)
    const result = String(r.json?.result ?? "").toUpperCase()
    return { refund_ref: txn, status: refundResult(result), raw_status: result }
  },
  async fetchRefund(creds, mode, providerRef, refundRef) {
    const r = await http(`${base(creds, mode)}/order/${encodeURIComponent(providerRef)}/transaction/${encodeURIComponent(refundRef)}`, { headers: auth(creds) })
    if (!r.ok) throw new GatewayError(r.json?.error?.explanation ?? `CrediMax answered HTTP ${r.status}`, "provider_error", r.status)
    const result = String(r.json?.result ?? "").toUpperCase()
    return { refund_ref: refundRef, status: refundResult(result), raw_status: result, amount: Number(r.json?.transaction?.amount ?? 0) }
  },
  verifyWebhook(creds, headers, body) {
    if (!safeEqual(headers?.["x-notification-secret"], creds.webhook_secret)) return null
    const id = body?.order?.id
    if (!id) return null
    const nid = headers?.["x-notification-id"]
    return { kind: "payment", provider_ref: String(id), reference: String(id), status: mpgsStatus(body?.order?.status), amount: Number(body?.order?.amount ?? 0), ...(nid ? { event_id: String(nid).slice(0, 100) } : {}) }
  },
}
