import crypto from "crypto"
import { FouladError } from "../errors"
import { DECIMALS, fixed, http, localStandIn, safeEqual } from "../gateways/types"
import { tapHashString, tapStatus } from "../gateways/tap"
import { assertChargingAllowed } from "./charging-guard"

/**
 * Sedra's OWN Tap account for PLATFORM billing (what a business owes Sedra for its plan). Not a merchant gateway
 * account: it never touches merchant payments, finance tables or the merchant gateway behaviour. Only the hashstring
 * and status helpers of lib/foulad/gateways/tap.ts are reused.
 *
 * Configuration is read by environment variable NAME only:
 *  - SEDRA_BILLING_TAP_SECRET_KEY  Tap secret key (sk_test_... for sandbox, sk_live_... for live)
 *  - SEDRA_BILLING_TAP_MODE        sandbox | live
 * Every Tap request goes through an injectable transport (`setTapBillingTransport`); the default transport is the only
 * code that can reach the network, and tests replace it with a fake. Live mode is refused by the charging guard while
 * SUBSCRIPTION_CHARGING_LIVE is false, before any request is built.
 */

/** Tap's quoted commission on a charged amount (owner decision 2026-12-05): an exact decimal string. */
export const TAP_BILLING_FEE_RATE = "0.05"
/** Renewal retries inside the grace window: days after the first failed attempt (attempts 2, 3 and 4). */
export const TAP_RETRY_DAYS = [1, 3, 6] as const
/** A retry is due this long before its time, so a daily job that fires a little early still picks it up. */
export const TAP_RETRY_TOLERANCE_MS = 6 * 3_600_000

export type TapBillingMode = "sandbox" | "live"
export interface TapBillingConfig { mode: TapBillingMode | null; secret_key: string | null }

export function tapBillingConfig(env: Record<string, string | undefined> = process.env): TapBillingConfig {
  const m = String(env.SEDRA_BILLING_TAP_MODE ?? "").trim().toLowerCase()
  return { mode: m === "sandbox" || m === "live" ? m : null, secret_key: env.SEDRA_BILLING_TAP_SECRET_KEY?.trim() || null }
}

/** True when Tap can be used right now without moving real money: sandbox mode with a sandbox key. */
export function tapSandboxReady(env: Record<string, string | undefined> = process.env): boolean {
  const c = tapBillingConfig(env)
  return c.mode === "sandbox" && !!c.secret_key && c.secret_key.startsWith("sk_test_")
}

/**
 * The configuration a Tap call may use. Live (or unset) mode is the production charging path: refused while the guard
 * is off. Sandbox needs an sk_test_ key; a key of the other mode is refused.
 */
export function assertTapUsable(env: Record<string, string | undefined> = process.env): { mode: TapBillingMode; secret_key: string } {
  const c = tapBillingConfig(env)
  if (c.mode !== "sandbox") assertChargingAllowed("Tap live charge")
  if (!c.mode || !c.secret_key) throw new FouladError("unavailable", "Tap billing is not configured", { reason: "tap_billing_not_configured" })
  if (!/^sk_(test|live)_/.test(c.secret_key) || (c.mode === "live") !== c.secret_key.startsWith("sk_live_")) throw new FouladError("unavailable", "The Tap billing key does not match the billing mode", { reason: "tap_billing_misconfigured" })
  return { mode: c.mode, secret_key: c.secret_key }
}

/** True when Tap can be used right now: sandbox with a sandbox key, or (only after the guard flips) live with a live key. */
export function tapUsableNow(env: Record<string, string | undefined> = process.env): boolean {
  try { assertTapUsable(env); return true } catch { return false }
}

/**
 * A return_url the business may pass is sent to Tap as the redirect after payment, so it must stay on Sedra: https, sedra.one
 * or one of its subdomains, or the host of a configured Sedra URL (SEDRA_PUBLIC_API_URL, SEDRA_ACCOUNT_URL).
 */
export function isAllowedReturnUrl(raw: string, env: Record<string, string | undefined> = process.env): boolean {
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (u.protocol !== "https:" || u.username || u.password) return false
  const host = u.hostname.toLowerCase()
  if (host === "sedra.one" || host.endsWith(".sedra.one")) return true
  for (const k of ["SEDRA_PUBLIC_API_URL", "SEDRA_ACCOUNT_URL"]) {
    try { if (env[k] && new URL(String(env[k])).hostname.toLowerCase() === host) return true } catch { /* not a URL */ }
  }
  return false
}

/** Tap charge ids look like chg_xxx; anything else is never sent to Tap (it ends up in a URL path). */
export const CHARGE_ID_PATTERN = /^chg_[A-Za-z0-9_]+$/
export const isChargeId = (id: unknown): id is string => typeof id === "string" && id.length <= 80 && CHARGE_ID_PATTERN.test(id)

/* ---------------------------------------------------------------- transport */

export type TapRequest = { method: "GET" | "POST"; path: string; body?: unknown; secret_key: string }
export type TapResponse = { status: number; ok: boolean; json: any }
export type TapTransport = (req: TapRequest) => Promise<TapResponse>

/** A failure to get an answer from Tap (network, timeout, 5xx): the charge outcome is unknown. */
export class TapTransportError extends Error {}

const BASE = () => localStandIn(process.env.TAP_API_URL) ?? "https://api.tap.company"
const defaultTransport: TapTransport = async (r) => {
  try {
    const res = await http(`${BASE()}${r.path}`, {
      method: r.method, headers: { authorization: `Bearer ${r.secret_key}`, "content-type": "application/json", accept: "application/json" },
      ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
    })
    if (res.status >= 500) throw new TapTransportError(`Tap answered HTTP ${res.status}`)
    return { status: res.status, ok: res.ok, json: res.json }
  } catch (e: any) {
    throw e instanceof TapTransportError ? e : new TapTransportError(String(e?.message ?? e))
  }
}
let transport: TapTransport = defaultTransport
/** Replaces the transport (tests). Call with no argument to restore the default. */
export const setTapBillingTransport = (t?: TapTransport) => { transport = t ?? defaultTransport }

async function call(method: "GET" | "POST", path: string, body?: unknown) {
  const cfg = assertTapUsable()
  const r = await transport({ method, path, body, secret_key: cfg.secret_key })
  if (!r.ok) throw new FouladError("conflict", r.json?.errors?.[0]?.description ?? `Tap answered HTTP ${r.status}`, { reason: "tap_declined", status: r.status })
  return r.json
}

/* ---------------------------------------------------------------- charges */

export interface TapInvoice { id: string; number: string; tenant_id: string; account_id: string; total: string; currency_code: string }
export interface TapPaymentMethod {
  kind: "card" | "apple_pay" | "benefit"
  /**
   * True only when this method is known to be reusable for merchant-initiated renewals. A card is when Tap returned the
   * saved card and the payment agreement of the first (save_card) charge. Apple Pay is false by default (Tap's recurring
   * documentation covers cards; the Apple Pay page is older) and becomes true ONLY when Tap actually returned an agreement id
   * and a saved card id for the Apple Pay charge, recorded in `evidence`; even then the first real automatic Apple Pay
   * renewal is pending Tap sandbox confirmation. BENEFIT never. When false, a renewal produces an open invoice with a
   * customer-initiated pay link instead of an automatic charge.
   */
  auto_renew_supported: boolean
  /** What Tap returned for this method (references present, never their values). */
  evidence?: { agreement_id: boolean; card_id: boolean }
  tap_customer_id?: string; tap_card_id?: string; tap_agreement_id?: string; brand?: string; last4?: string }

const meta = (i: TapInvoice) => ({ tenant_id: i.tenant_id, billing_account_id: i.account_id, invoice_id: i.id })
const amountOf = (i: TapInvoice) => Number(fixed(Number(i.total), i.currency_code))
const idem = (invoiceId: string, tag: string | number) => `sub_${invoiceId}_${tag}`

/**
 * The first purchase (and any payment the business must make itself): a customer-initiated hosted charge with 3DS and the
 * card saved for later merchant-initiated renewals. A BENEFIT payer cannot save a method: the hosted page is a pay link
 * for this invoice only (BHD only).
 */
export async function createHostedCharge(i: TapInvoice, o: { return_url: string; webhook_url: string; payer: "card" | "benefit"; customer: { first_name?: string; email?: string }; description?: string }) {
  if (o.payer === "benefit" && i.currency_code.toLowerCase() !== "bhd") throw new FouladError("invalid_input", "BENEFIT accepts BHD only", { reason: "unsupported_currency" })
  const body = {
    amount: amountOf(i), currency: i.currency_code.toUpperCase(), customer_initiated: true, threeDSecure: true, save_card: o.payer === "card",
    description: (o.description ?? `Sedra subscription ${i.number}`).slice(0, 200), metadata: meta(i),
    reference: { transaction: i.number, order: i.number, idempotent: idem(i.id, "hosted") },
    customer: { first_name: o.customer.first_name || "Business", ...(o.customer.email ? { email: o.customer.email } : {}) },
    source: { id: o.payer === "benefit" ? "src_bh.benefit" : "src_all" }, redirect: { url: o.return_url }, post: { url: o.webhook_url },
  }
  const r = await call("POST", "/v2/charges", body)
  if (!r?.id || !r?.transaction?.url) throw new FouladError("conflict", "Tap did not return a payment page", { reason: "tap_declined" })
  return { charge_id: String(r.id), url: String(r.transaction.url) }
}

/**
 * A renewal (or an upgrade's proration) on the saved method: merchant-initiated (customer_initiated false, no 3DS) under
 * the payment agreement from the first purchase. The idempotency reference is derived from the invoice id and the attempt
 * number, so a retry of the same attempt never charges twice.
 */
export async function chargeSavedMethod(i: TapInvoice, pm: TapPaymentMethod, attempt: number, o: { webhook_url: string }) {
  if (!pm.tap_customer_id || !pm.tap_card_id || !pm.tap_agreement_id) throw new FouladError("conflict", "No saved payment method", { reason: "no_saved_payment_method" })
  const token = await call("POST", "/v2/tokens", { saved_card: { card_id: pm.tap_card_id, customer_id: pm.tap_customer_id } })
  if (!token?.id) throw new FouladError("conflict", "Tap did not return a token for the saved method", { reason: "tap_declined" })
  const body = {
    amount: amountOf(i), currency: i.currency_code.toUpperCase(), customer_initiated: false, threeDSecure: false, save_card: false,
    description: `Sedra subscription ${i.number}`, metadata: meta(i),
    reference: { transaction: i.number, order: i.number, idempotent: idem(i.id, attempt) },
    customer: { id: pm.tap_customer_id }, payment_agreement: { id: pm.tap_agreement_id }, source: { id: String(token.id) }, post: { url: o.webhook_url },
  }
  const r = await call("POST", "/v2/charges", body)
  if (!r?.id) throw new FouladError("conflict", "Tap did not create the charge", { reason: "tap_declined" })
  return { charge_id: String(r.id) }
}

/** The server-side truth of one charge. Nothing counts until it is read back here. */
export async function retrieveCharge(chargeId: string): Promise<any> {
  if (!isChargeId(chargeId)) throw new FouladError("invalid_input", "Invalid charge id", { reason: "invalid_charge_id" })
  const r = await call("GET", `/v2/charges/${encodeURIComponent(chargeId)}`)
  if (!r?.id || r.id !== chargeId) throw new FouladError("conflict", "Tap returned a different charge", { reason: "charge_mismatch" })
  return r
}

/**
 * Refunds a whole charge that must not stand (a capture that landed on an invoice that is no longer payable). The reference
 * is derived from the charge id, so asking twice never refunds twice. Sandbox only today: the live path is refused by the
 * charging guard like every other Tap call.
 */
export async function refundCharge(chargeId: string, amount: number, currency: string, reason: string): Promise<{ refund_id: string; status: string }> {
  if (!isChargeId(chargeId)) throw new FouladError("invalid_input", "Invalid charge id", { reason: "invalid_charge_id" })
  const ref = `sub_refund_${chargeId}`
  const r = await call("POST", "/v2/refunds", { charge_id: chargeId, amount, currency: currency.toUpperCase(), reason: reason === "duplicate_payment" ? "duplicate" : "requested_by_customer", reference: { merchant: ref, idempotent: ref }, metadata: { sedra_reason: reason.slice(0, 100) } })
  if (!r?.id) throw new FouladError("conflict", "Tap did not create the refund", { reason: "tap_declined" })
  return { refund_id: String(r.id), status: String(r.status ?? "") }
}

export type ChargeCheck =
  | { ok: true; charge_id: string }
  | { ok: false; state: "pending" | "failed"; reason: string }

/**
 * A charge pays an invoice only when it was re-read from Tap and is CAPTURED with exactly the invoice's amount and
 * currency, and carries this invoice's, business's and account's ids in its metadata.
 */
export function verifyCharge(charge: any, invoice: TapInvoice): ChargeCheck {
  const status = tapStatus(charge?.status)
  if (status === "pending" || status === "authorized") return { ok: false, state: "pending", reason: String(charge?.status ?? "UNKNOWN") }
  if (status !== "captured") return { ok: false, state: "failed", reason: String(charge?.status ?? "FAILED") }
  const cur = String(charge.currency ?? "").toLowerCase()
  if (cur !== invoice.currency_code.toLowerCase()) return { ok: false, state: "failed", reason: "currency_mismatch" }
  if (fixed(Number(charge.amount), cur) !== Number(invoice.total).toFixed(DECIMALS(cur))) return { ok: false, state: "failed", reason: "amount_mismatch" }
  const m = charge.metadata ?? {}
  if (m.invoice_id !== invoice.id || m.tenant_id !== invoice.tenant_id || m.billing_account_id !== invoice.account_id) return { ok: false, state: "failed", reason: "metadata_mismatch" }
  return { ok: true, charge_id: String(charge.id) }
}

/** The saved method a customer-initiated, card-saving charge leaves behind (provider references only). */
export function savedMethodOf(charge: any): TapPaymentMethod | null {
  const pm = String(charge?.source?.payment_method ?? "").toUpperCase()
  if (pm === "BENEFIT") return { kind: "benefit", auto_renew_supported: false }
  const customer = charge?.customer?.id, card = charge?.card?.id ?? charge?.source?.id, agreement = charge?.payment_agreement?.id ?? charge?.payment_agreement_id
  if (!customer || !card || !agreement) return null
  const apple = pm === "APPLE_PAY"
  return {
    kind: apple ? "apple_pay" : "card", auto_renew_supported: true, evidence: { agreement_id: true, card_id: true }, tap_customer_id: String(customer), tap_card_id: String(card), tap_agreement_id: String(agreement),
    ...(charge.card?.brand ? { brand: String(charge.card.brand) } : {}), ...(charge.card?.last_four ? { last4: String(charge.card.last_four) } : {}),
  }
}

/** The webhook's hashstring header: HMAC-SHA256 with the platform secret key over Tap's documented field string. */
export function tapWebhookHashValid(body: any, hashstring: unknown, secretKey: string): boolean {
  if (!body?.id || !hashstring || !secretKey) return false
  const want = crypto.createHmac("sha256", secretKey).update(tapHashString(body)).digest("hex")
  return safeEqual(want, String(hashstring).toLowerCase())
}

/* ---------------------------------------------------------------- refunds and reversals */

/**
 * A refund's state from Tap's status word. Tap's refund objects use the words the merchant gateway already maps
 * (gateways/tap.ts `refundStatus`): REFUNDED (and SUCCEEDED) is final, FAILED / DECLINED / CANCELLED / REJECTED is a
 * failure, everything else (including a word we do not know) stays pending and is re-read later, never applied.
 */
export function tapRefundState(raw: unknown): "succeeded" | "failed" | "pending" {
  const s = String(raw ?? "").trim().toUpperCase().replace(/\s+/g, "_")
  if (s === "REFUNDED" || s === "SUCCEEDED") return "succeeded"
  if (["FAILED", "DECLINED", "CANCELLED", "REJECTED"].includes(s)) return "failed"
  return "pending"
}

/**
 * Charge statuses that mean Tap took the money back from the merchant (a reversal or chargeback): NONE.
 *
 * Tap's documented charge `status` values are INITIATED, ABANDONED, CANCELLED, FAILED, DECLINED, RESTRICTED, CAPTURED, VOID,
 * TIMEDOUT and UNKNOWN (https://developers.tap.company/reference/charges). The docs have no REVERSED or DISPUTED status
 * and no dispute or chargeback webhook (https://developers.tap.company/docs/webhook). Disputes are reported only in Tap's
 * payout files (the optional Dispute and Dispute_Release sheets, https://developers.tap.company/reference/webhook-api) and
 * in the CSV of POST /v2/disputes/download (https://developers.tap.company/reference/download-disputes), whose status values
 * the docs do not define. `VOID` is an authorization void, not a chargeback. Core therefore never infers a chargeback from a
 * charge status; a platform admin records one (and its later release) from those files (refunds.ts `recordChargeback`).
 * The list stays as the single place to extend if the Tap sandbox ever shows a documented dispute status; an unknown
 * status is never treated as a reversal.
 */
export const TAP_CHARGE_REVERSAL_STATUSES: readonly string[] = []
/** Documented charge statuses that mean the charge did not (or no longer does not) stand as money received. A PAID invoice whose charge now reads one of these is flagged for review, never booked automatically. */
export const TAP_CHARGE_NOT_CAPTURED_STATUSES: readonly string[] = ["ABANDONED", "CANCELLED", "FAILED", "DECLINED", "RESTRICTED", "VOID", "TIMEDOUT"]
export const isNotCapturedCharge = (charge: any) => TAP_CHARGE_NOT_CAPTURED_STATUSES.includes(String(charge?.status ?? "").trim().toUpperCase())
export const isReversedCharge = (charge: any) => TAP_CHARGE_REVERSAL_STATUSES.includes(String(charge?.status ?? "").trim().toUpperCase())

/** POST /v2/refunds { charge_id, amount, currency, reason }. Refunds the captured charge; `reference.merchant` and `reference.idempotent` are our refund row id, so a retry after a lost answer cannot create a second refund (Tap has no refund list call in this transport, so the idempotent reference is the guard). */
export async function createTapRefund(r: { charge_id: string; amount: string; currency_code: string; reason: string; refund_id: string; tenant_id: string; invoice_id: string; webhook_url: string; tap_reason?: "duplicate" | "requested_by_customer" }) {
  const body = {
    charge_id: r.charge_id, amount: Number(fixed(Number(r.amount), r.currency_code)), currency: r.currency_code.toUpperCase(),
    // Tap documents `reason` as one of duplicate, fraudulent, requested_by_customer (https://developers.tap.company/reference/create-a-refund); our free text goes in metadata.
    reason: r.tap_reason ?? "requested_by_customer", description: `Sedra subscription refund ${r.refund_id}`.slice(0, 200),
    reference: { merchant: r.refund_id, idempotent: r.refund_id }, metadata: { tenant_id: r.tenant_id, invoice_id: r.invoice_id, refund_id: r.refund_id, sedra_reason: r.reason.slice(0, 100) }, post: { url: r.webhook_url },
  }
  const j = await call("POST", "/v2/refunds", body)
  if (!j?.id) throw new FouladError("conflict", "Tap did not create the refund", { reason: "tap_declined" })
  return { refund_id: String(j.id) }
}

/** The server-side truth of one refund. Nothing is recorded until it is read back here. */
export async function retrieveTapRefund(refundId: string): Promise<any> {
  const r = await call("GET", `/v2/refunds/${encodeURIComponent(refundId)}`)
  if (!r?.id || r.id !== refundId) throw new FouladError("conflict", "Tap returned a different refund", { reason: "refund_mismatch" })
  return r
}

/** The provider fee returned with a refund, when Tap reports one (a positive decimal in the refund's currency); otherwise null. Never guessed. */
export function reportedFeeRefund(refund: any): string | null {
  const v = refund?.fee_refunded_amount
  return v !== undefined && v !== null && /^\d{1,9}(\.\d{1,3})?$/.test(String(v)) ? String(v) : null
}

/**
 * QA evidence only (qa-advance.ts `qaIdempotencyProbe`, sandbox, QA business): sends the SAME hosted-charge request twice with the same
 * `reference.idempotent` and reports whether Tap answered with the same charge. Nothing is paid; the charge belongs to no invoice, so
 * its webhooks are ignored. Same for a refund request: re-sends the refund a row already made and reports whether Tap returned the original.
 */
export async function probeChargeIdempotency(probeId: string): Promise<{ first: string; second: string; same: boolean; verdict: "same_id" | "new_id" }> {
  const inv: TapInvoice = { id: probeId, number: probeId, tenant_id: "qa-probe", account_id: "qa-probe", total: "0.100", currency_code: "bhd" }
  const o = { return_url: "https://sedra.one/app/billing", webhook_url: "https://sedra.one/sedra/billing/webhooks/tap", payer: "card" as const, customer: { first_name: "QA probe" }, description: `Sedra QA idempotency probe ${probeId}` }
  const a = await createHostedCharge(inv, o)
  const b = await createHostedCharge(inv, o)
  const same = a.charge_id === b.charge_id
  return { first: a.charge_id, second: b.charge_id, same, verdict: same ? "same_id" : "new_id" }
}

/** QA evidence only: re-sends the refund request a succeeded refund row already made (same `reference.idempotent`) and reports whether Tap returned that refund (`same_id`) or created another (`new_id`). Ids only, never the reference. */
export async function probeRefundIdempotency(req: Parameters<typeof createTapRefund>[0], ours: string): Promise<{ ours: string; tap_returned: string; same: boolean; verdict: "same_id" | "new_id" }> {
  const again = await createTapRefund(req)
  const same = again.refund_id === ours
  return { ours, tap_returned: again.refund_id, same, verdict: same ? "same_id" : "new_id" }
}
