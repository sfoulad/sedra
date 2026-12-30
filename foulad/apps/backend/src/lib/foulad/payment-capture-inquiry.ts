import { accountById, credentialsOf, lastReturn } from "./gateway-runtime"
import { gatewayOf } from "./gateways"
import { BENEFIT_UNVERIFIED } from "./gateways/benefit"

/**
 * Provider inquiry for an uncertain capture (payment-capture-guard.ts): "did the provider take this money?", asked of the
 * provider itself and never answered from a browser-delivered result. Read-only: it never captures, refunds or cancels.
 *
 *   captured      the provider reports the payment captured for exactly the session amount and currency
 *   not_captured  the provider reports a definitive negative status (failed, declined, cancelled...) or, for a provider with no outside state,
 *                 Sedra's own rows show no capture. A pending, authorised, UNKNOWN or not-found answer is NOT this.
 *   unknown       the provider cannot be asked, did not answer, or has not decided: the attempt stays `uncertain`, is asked again later and
 *                 is shown to a person
 *
 * Per provider:
 *   - Tap sandbox: GET /v2/charges/{id} (gateways/tap.ts fetchStatus), read with the server-side charge id of the session.
 *   - CrediMax sandbox: order retrieve with the matching result indicator of the shopper's return (gateways/credimax.ts).
 *   - BENEFIT sandbox: the server-to-server inquiry (gateways/benefit.ts) is PENDING CONFIRMATION on BENEFIT's test terminal, so a
 *     BENEFIT answer that is not a confirmed capture or a confirmed failure is `unknown`.
 *   - Live gateway modes: never contacted (live collection is not enabled); `unknown`.
 *   - Offline and sandbox payment providers hold no state outside Sedra's database: the caller has already compared the capture rows,
 *     so no capture row means `not_captured`.
 * Exact amount and currency are required, as in the gateway adapter (the same +-0.0005 rule on a finite positive amount).
 */
export type CaptureInquiry = { state: "captured" | "not_captured" | "unknown"; provider_ref?: string | null; detail?: string; /** The amount the provider reports as taken (decimal string), when `captured`. */ captured_amount?: string }

/**
 * Only a positive provider answer resolves to `captured`, and only a DEFINITIVE negative provider status resolves to `not_captured`.
 * Everything else (still pending, only authorised, UNKNOWN, not found, an unrecognised or new status, a reference mismatch) is `unknown`: the
 * attempt stays open and is resolved by a later inquiry or by a person. These are the raw statuses each gateway documents as final.
 */
const DEFINITIVE_NEGATIVE: Record<string, ReadonlySet<string>> = {
  tap: new Set(["FAILED", "DECLINED", "RESTRICTED", "TIMEDOUT", "NOT_CAPTURED", "ABANDONED", "CANCELLED", "VOID"]),
  credimax: new Set(["FAILED", "DECLINED", "AUTHENTICATION_UNSUCCESSFUL", "EXPIRED", "CANCELLED", "VOIDED"]),
  benefit: new Set(["NOT CAPTURED", "NOT APPROVED", "DENIED BY RISK", "HOST TIMEOUT", "FAILURE(SUSPECT)", "DECLINED", "FAILED", "CANCELED", "CANCELLED", "VOIDED"]),
}

const GATEWAY_PROVIDER = /^pp_(tap|credimax|benefit)(-sandbox)?_sedra$/
/** A payment of a gateway provider: the money is held outside Sedra, so only the provider can say whether it was taken. */
export const isGatewayProvider = (providerId: string) => GATEWAY_PROVIDER.test(providerId)
const PAID = ["captured", "partially_refunded", "refunded"]

export async function inquireProviderCapture(c: any, payment: { provider_id: string; data: any; amount: string; currency_code: string }): Promise<CaptureInquiry> {
  const m = GATEWAY_PROVIDER.exec(payment.provider_id)
  if (!m) return { state: "not_captured", detail: "no_outside_state" }
  const [, gatewayId, sandbox] = m
  if (!sandbox) return { state: "unknown", detail: "live_provider_not_contacted" }
  const data: any = payment.data ?? {}
  try {
    const gw = gatewayOf(gatewayId)
    if (!gw || !data.account_id || !data.provider_ref || !data.reference) return { state: "unknown", detail: "session_data_missing" }
    const account = await accountById(c, data.account_id)
    if (account.provider !== gatewayId || account.mode !== "sandbox") return { state: "unknown", detail: "account_mismatch" }
    const returned = await lastReturn(c, account.tenant_id, account.id, data.reference)
    const s: any = await gw.fetchStatus(credentialsOf(account), "sandbox", data.provider_ref, { reference: data.reference, returned, extra: data })
    if (gatewayId === "benefit" && (s.raw_status === BENEFIT_UNVERIFIED || s.raw_status === "INQUIRY_NOT_POSSIBLE")) return { state: "unknown", provider_ref: s.provider_ref ?? null, detail: "benefit_inquiry_pending_confirmation" }
    if (/MISMATCH$/.test(String(s.raw_status ?? ""))) return { state: "unknown", provider_ref: s.provider_ref ?? null, detail: String(s.raw_status) }
    const amt = Number(s.amount)
    const exact = Number.isFinite(amt) && amt > 0 && Math.abs(amt - Number(data.amount)) <= 0.0005 && String(s.currency ?? "").toLowerCase() === String(data.currency_code ?? payment.currency_code).toLowerCase()
    if (PAID.includes(s.status)) {
      const took = Number(s.captured)
      if (!exact || !(Number.isFinite(took) && Math.abs(took - Number(data.amount)) <= 0.0005)) return { state: "unknown", provider_ref: s.provider_ref ?? null, detail: "amount_or_currency_mismatch" }
      return { state: "captured", provider_ref: s.provider_ref ?? data.provider_ref, captured_amount: String(took) }
    }
    const raw = String(s.raw_status ?? "").toUpperCase()
    if ((s.status === "failed" || s.status === "canceled") && DEFINITIVE_NEGATIVE[gatewayId]?.has(raw)) return { state: "not_captured", provider_ref: s.provider_ref ?? null, detail: raw }
    // Pending, authorised, UNKNOWN, NOT_FOUND, a new status: the provider has not said "no".
    return { state: "unknown", provider_ref: s.provider_ref ?? null, detail: `provider_status_not_final:${raw || String(s.status)}`.slice(0, 80) }
  } catch (e: any) {
    // A provider that cannot be reached or answered is never read as "not captured".
    return { state: "unknown", detail: `inquiry_failed:${String(e?.name ?? "Error").slice(0, 40)}` }
  }
}
