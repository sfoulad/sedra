import crypto from "crypto"
import { type Gateway, type StatusResult, GatewayError, fixed, http, localStandIn } from "./types"

/**
 * BENEFIT Payment Gateway (Bahrain debit cards) through the merchant "tranportal".
 *
 * Two message formats, chosen per account (`protocol`):
 * - payment_init (default): the classic tranportal flow used by BENEFIT's merchant kit (and Foulad's 2020 integration):
 *   the shopper is sent to PaymentHTTP.htm?param=paymentInit with `trandata` = AES-256-CBC(terminal resource key,
 *   IV "PGKEYENCDECIVSPC", PKCS#7) of a URL-encoded parameter string, hex encoded. BENEFIT posts the result back to
 *   the response URL as encrypted `trandata` (a parameter string: paymentid, result, auth, ref, tranid, trackid, amt,
 *   udf1-5) or `ErrorText`.
 * - hosted_json: the newer hosted API (payment/API/hosted.htm) with JSON trandata.
 *
 * SECURITY (QA security review, finding B1): the response trandata is NOT authenticated. It is AES-256-CBC with a
 * fixed, public IV and no MAC, and the shopper sees their own encrypted request in the redirect URL, so CBC
 * malleability lets a shopper forge a decryptable "result=CAPTURED" for their own session without the resource key.
 * Therefore nothing delivered through the browser (trandata, ErrorText) can complete, fail or refund a payment:
 * fetchStatus reports every browser-delivered result as "pending" with one and the same raw status, whether it
 * decrypts, matches, or not (no padding or matching oracle). A capture can only come from Sedra's own
 * server-to-server inquiry (action 8, see `inquire` below).
 * Status: checkout request and inquiry implemented from the merchant kit; both PENDING CONFIRMATION on BENEFIT's
 * test terminal. Sandbox checkout is open for authorized testing; live checkout stays closed until the owner
 * approves (BENEFIT_CHECKOUT); refunds are
 * refused (API refunds are a separate BENEFIT certification).
 */
const IV = Buffer.from("PGKEYENCDECIVSPC")
const TEST_HOST = "https://www.test.benefit-gateway.bh"
const LIVE_HOST = "https://www.benefit-gateway.bh"
// Host overrides are for local stand-ins only (loopback host, local development; see localStandIn). Production,
// and any override naming a real host (BENEFIT's live host included), always uses BENEFIT's own host for the mode:
// a sandbox account can only ever reach the test host or a local stand-in.
export const hostFor = (mode: string) =>
  mode === "live" ? localStandIn(process.env.BENEFIT_LIVE_HOST) ?? LIVE_HOST : localStandIn(process.env.BENEFIT_SANDBOX_HOST) ?? TEST_HOST
/** The one answer for any result delivered through the shopper's browser (see SECURITY above). */
export const BENEFIT_UNVERIFIED = "AWAITING_SERVER_CONFIRMATION"
const initUrl = (mode: string) => `${hostFor(mode)}/payment/PaymentHTTP.htm?param=paymentInit`
const hostedUrl = (mode: string) => `${hostFor(mode)}/payment/API/hosted.htm`
const protocolOf = (creds: Record<string, string>) => (creds.protocol === "hosted_json" ? "hosted_json" : "payment_init")

const key = (creds: Record<string, string>) => {
  const k = Buffer.from(creds.resource_key ?? "", "utf8")
  if (k.length !== 32) throw new GatewayError("The terminal resource key must be 32 characters", "invalid_credentials")
  return k
}
function encrypt(creds: Record<string, string>, text: string) {
  const c = crypto.createCipheriv("aes-256-cbc", key(creds), IV)
  return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex")
}
function decrypt(creds: Record<string, string>, hex: string) {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 32 !== 0) throw new GatewayError("Unreadable BENEFIT response", "invalid_response")
  const d = crypto.createDecipheriv("aes-256-cbc", key(creds), IV)
  return Buffer.concat([d.update(Buffer.from(hex, "hex")), d.final()]).toString("utf8")
}
/** hosted_json format (kept for accounts configured that way). */
export const encryptTrandata = (creds: Record<string, string>, payload: unknown) => encrypt(creds, encodeURIComponent(JSON.stringify(payload)))
export const decryptTrandata = (creds: Record<string, string>, hex: string) => JSON.parse(decodeURIComponent(decrypt(creds, hex)))

/** Classic parameter string, in the merchant kit's order. Values are URL-encoded. */
export function paramString(fields: Array<[string, string]>) {
  return fields.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&") + "&"
}
/** Decrypts a response in either format into lower-case keys. Decryption is NOT authentication: never decide a payment from it. */
export function readResponse(creds: Record<string, string>, hex: string): Record<string, string> {
  const text = decrypt(creds, hex.trim())
  let out: Record<string, any>
  const t = text.trim()
  if (t.startsWith("%5B") || t.startsWith("%7B") || t.startsWith("[") || t.startsWith("{")) {
    const j = JSON.parse(t.startsWith("%") ? decodeURIComponent(t) : t)
    out = Array.isArray(j) ? j[0] ?? {} : j
  } else {
    out = Object.fromEntries(new URLSearchParams(t))
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k.toLowerCase(), String(v ?? "")]))
}
const trackId = (reference: string) => reference.replace(/[^A-Za-z0-9]/g, "").slice(-20)

export const benefit: Gateway = {
  id: "benefit",
  async testConnection(creds) {
    // BENEFIT has no read-only API for merchants: prove the credentials are well-formed and encrypt locally.
    try {
      encrypt(creds, "t=1&")
    } catch (e: any) {
      return { ok: false, message: e.message }
    }
    return creds.tranportal_id && creds.tranportal_password ? { ok: true, message: "Credentials are well-formed. BENEFIT confirms them on the first test payment." } : { ok: false, message: "Tranportal id and password are required" }
  },
  async createCheckout(creds, mode, i) {
    // Two independent gates (see BENEFIT_CHECKOUT): sandbox is open for authorized testing, live stays closed
    // until the owner approves live BENEFIT. Neither depends on the environment.
    const blocked = benefitCheckoutBlocked(mode)
    if (blocked) throw new GatewayError(blocked === BENEFIT_LIVE_NOT_APPROVED ? "Live BENEFIT checkout is not approved" : "BENEFIT checkout is unavailable", blocked)
    return buildBenefitCheckout(creds, mode, i)
  },
  async fetchStatus(creds, mode, providerRef, ctx) {
    // Browser-delivered results (trandata, ErrorText) are unauthenticated and play no part here: they are never
    // decrypted or interpreted. The only source of truth is Sedra's own server-to-server inquiry to BENEFIT.
    const x: any = ctx.extra ?? {}
    const amount = Number(x.amount)
    if (!(Number.isFinite(amount) && amount > 0) || String(x.currency_code ?? "").toLowerCase() !== "bhd") return { status: "pending", provider_ref: providerRef, raw_status: "INQUIRY_NOT_POSSIBLE", refunded: undefined }
    return inquire(creds, mode, providerRef, { reference: ctx.reference, amount })
  },
  async refund() {
    // B5: a refund needs the original transaction id confirmed server-to-server, which needs the inquiry.
    throw new GatewayError("BENEFIT refunds need a server-confirmed transaction (pending BENEFIT inquiry support)", "not_supported")
  },
}

/** Reason codes while a BENEFIT checkout mode is closed. */
export const BENEFIT_CHECKOUT_PENDING = "benefit_server_confirmation_pending"
export const BENEFIT_LIVE_NOT_APPROVED = "benefit_live_not_approved"

/**
 * The two gates that open BENEFIT at checkout, per account mode. The adapter's createCheckout, Medusa
 * initiatePayment and the storefront provider list all follow them. Changing either is a reviewed code change,
 * never an environment toggle.
 * - sandbox: open (owner policy, TestFlight-first: implemented sandbox modes are enabled for authorized testing).
 *   Sandbox talks only to BENEFIT's test host, and a capture still comes only from the server-side inquiry.
 * - live: closed until the owner approves live BENEFIT (after the inquiry is confirmed on the test terminal).
 *   Live collection additionally needs a verified live account and SEDRA_LIVE_PAYMENTS_ENABLED=1.
 */
export const BENEFIT_CHECKOUT: { readonly sandbox: boolean; readonly live: boolean } = { sandbox: true, live: false }
/** Why checkout is closed for this mode, or null when it is open. */
export function benefitCheckoutBlocked(mode: string): string | null {
  if (mode === "live") return BENEFIT_CHECKOUT.live ? null : BENEFIT_LIVE_NOT_APPROVED
  if (mode === "sandbox") return BENEFIT_CHECKOUT.sandbox ? null : BENEFIT_CHECKOUT_PENDING
  return BENEFIT_CHECKOUT_PENDING
}

/** Results BENEFIT reports for a payment that did not go through (from the merchant kit's result codes). */
const FAILED_RESULTS = new Set(["NOT CAPTURED", "NOT APPROVED", "DENIED BY RISK", "HOST TIMEOUT", "FAILURE(SUSPECT)", "DECLINED", "FAILED"])
const CANCELED_RESULTS = new Set(["CANCELED", "CANCELLED", "VOIDED"])
const PAID_RESULTS = new Set(["CAPTURED", "APPROVED"])

const xmlEscape = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;")
/** The merchant kit's flat XML: <tag>value</tag> pairs. Unknown structure yields an empty map. */
export function parseTranPipeXml(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  const body = String(text ?? "").slice(0, 65536)
  for (const m of body.matchAll(/<([A-Za-z0-9_]{1,40})>([^<]{0,512})<\/\1>/g)) out[m[1].toLowerCase()] = m[2].trim()
  return out
}
const inquiryUrl = (mode: string) => `${hostFor(mode)}/payment/tranPipe.htm?param=tranInit`

/**
 * Server-to-server inquiry (action 8) for one track id, as the BENEFIT merchant kit's performTransaction sends it:
 * plain XML <request>…</request> POSTed over HTTPS to {gateway}/payment/tranPipe.htm?param=tranInit, answered with
 * flat XML (result, tranid, trackid, amt, paymentid, ref, auth, udf1-5, or error_code_tag / error_text).
 * The answer is trusted because Sedra made the request to BENEFIT's own host over verified TLS (host overrides are
 * local-only); nothing the shopper's browser carried is used. A capture needs result CAPTURED or APPROVED with the
 * same track id, the session amount (±0.0005), BHD when a currency is echoed, and the session reference when udf1
 * is echoed; any mismatch fails closed.
 * PENDING CONFIRMATION on BENEFIT's test terminal: the endpoint, the inquiry fields (transid = track id with
 * udf5 = "TrackID") and the response tags follow the merchant kit and the FSS iPay convention, not a BENEFIT
 * document Sedra holds. Sandbox checkout is open for authorized testing; live stays closed (BENEFIT_CHECKOUT.live).
 * Still to confirm (QA V2, V3, V4): whether the inquiry echoes the amount for every result, which attempt BENEFIT
 * answers when a track id was tried more than once, and whether udf1 is always echoed (then it becomes mandatory).
 */
export async function inquire(creds: Record<string, string>, mode: string, trackid: string, want: { reference: string; amount: number }): Promise<StatusResult> {
  if (!creds.tranportal_id || !creds.tranportal_password) throw new GatewayError("Tranportal id and password are required", "invalid_credentials")
  const amt = fixed(want.amount, "bhd")
  const xml = `<request><id>${xmlEscape(creds.tranportal_id)}</id><password>${xmlEscape(creds.tranportal_password)}</password><action>8</action><amt>${amt}</amt><currencycode>048</currencycode><trackid>${xmlEscape(trackid)}</trackid><transid>${xmlEscape(trackid)}</transid><udf5>TrackID</udf5></request>`
  // No redirects (the body carries the password) and at most 64 KB read (http() enforces both).
  const r = await http(inquiryUrl(mode), { method: "POST", headers: { "content-type": "application/xml", accept: "application/xml" }, body: xml, maxBytes: 65536 })
  if (!r.ok) throw new GatewayError(`BENEFIT answered HTTP ${r.status}`, "provider_error", r.status)
  const res = parseTranPipeXml(r.text)
  const base = { provider_ref: trackid, refunded: undefined, currency: "bhd" as const }
  const err = res.error_code_tag || res.error || ""
  if (err || res.error_text) {
    // IPAY0100263: transaction not found (shopper has not paid, or not yet). Anything else: unknown, re-check later.
    const notFound = /IPAY0100263/i.test(`${err} ${res.error_text ?? ""}`)
    return { ...base, status: "pending", raw_status: notFound ? "INQUIRY_NOT_FOUND" : "INQUIRY_ERROR", detail: { source: "server_inquiry", error: String(err).slice(0, 40) || null } }
  }
  const result = String(res.result ?? "").toUpperCase()
  const detail = { source: "server_inquiry", payment_id: res.paymentid ?? null, trans_id: res.tranid ?? null, ref: res.ref ?? null, auth: res.auth ?? null, post_date: res.postdate ?? null }
  if (!result) return { ...base, status: "pending", raw_status: "INQUIRY_NO_RESULT", detail }
  // The answer must be about this payment.
  const sameTrack = (res.trackid ?? "") === trackid
  const cur = (res.currencycode ?? res.currency ?? "").toUpperCase()
  const sameCurrency = !cur || cur === "048" || cur === "BHD"
  const sameRef = !res.udf1 || res.udf1 === want.reference
  if (!sameTrack || !sameCurrency || !sameRef) return { ...base, status: "failed", raw_status: "INQUIRY_REFERENCE_MISMATCH", detail }
  const paid = Number(res.amt)
  if (PAID_RESULTS.has(result)) {
    if (!(Number.isFinite(paid) && paid > 0 && Math.abs(paid - want.amount) <= 0.0005)) {
      return { ...base, status: "failed", raw_status: "INQUIRY_AMOUNT_MISMATCH", amount: Number.isFinite(paid) ? paid : undefined, detail }
    }
    return { ...base, status: "captured", raw_status: result, amount: paid, captured: paid, detail }
  }
  if (CANCELED_RESULTS.has(result)) return { ...base, status: "canceled", raw_status: result, detail }
  if (FAILED_RESULTS.has(result)) return { ...base, status: "failed", raw_status: result, detail }
  return { ...base, status: "pending", raw_status: result.slice(0, 40), detail }
}

/**
 * The BENEFIT checkout request as the merchant kit defines it (classic payment_init, or hosted_json). Reached from
 * checkout only through benefit.createCheckout, which applies the per-mode gates (BENEFIT_CHECKOUT).
 */
export const buildBenefitCheckout: Gateway["createCheckout"] = async (creds, mode, i) => {
  {
    const tid = trackId(i.reference)
    if ((i.currency ?? "").toLowerCase() !== "bhd") throw new GatewayError("BENEFIT accepts Bahraini dinars (BHD) only", "unsupported_currency")
    if (protocolOf(creds) === "payment_init") {
      const tran = paramString([
        ["amt", fixed(i.amount, i.currency)], ["action", "1"], ["responseURL", i.return_url], ["errorURL", i.return_url], ["trackid", tid],
        ["currencycode", "048"], ["langid", "USA"], ["id", creds.tranportal_id], ["password", creds.tranportal_password],
        ["udf1", i.reference], ["udf2", ""], ["udf3", ""], ["udf4", "Sedra"], ["udf5", ""],
      ])
      const redirect = `${initUrl(mode)}&trandata=${encrypt(creds, tran)}&errorURL=${encodeURIComponent(i.return_url)}&responseURL=${encodeURIComponent(i.return_url)}&tranportalId=${encodeURIComponent(creds.tranportal_id)}`
      return { provider_ref: tid, redirect_url: redirect, extra: { protocol: "payment_init" } }
    }
    const plain = [{ amt: fixed(i.amount, i.currency), action: "1", password: creds.tranportal_password, id: creds.tranportal_id, currencycode: "048", trackId: tid, udf1: i.reference, udf2: "", udf3: "", udf4: "", udf5: "", responseURL: i.return_url, errorURL: i.return_url }]
    const r = await http(hostedUrl(mode), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([{ id: creds.tranportal_id, trandata: encryptTrandata(creds, plain), responseURL: i.return_url, errorURL: i.return_url }]) })
    const first = Array.isArray(r.json) ? r.json[0] : r.json
    if (!r.ok || String(first?.status) !== "1" || !first?.result) throw new GatewayError(first?.errorText ?? `BENEFIT answered HTTP ${r.status}`, "provider_error", r.status)
    const [paymentId, ...rest] = String(first.result).split(":")
    const page = rest.join(":")
    return { provider_ref: tid, redirect_url: `${page}${page.includes("?") ? "&" : "?"}PaymentID=${encodeURIComponent(paymentId)}`, extra: { payment_id: paymentId, protocol: "hosted_json" } }
  }
}
