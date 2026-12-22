import { MathBN } from "@medusajs/framework/utils"

/**
 * Why a gateway payment does not match the provider (reconciliation, read only). Pure: exact decimals (MathBN, no float
 * arithmetic), no I/O. The kinds only describe the difference and name the existing human step that resolves it; nothing
 * here records, refunds or reverses money (money actions stay proposals that people confirm).
 *
 *  - provider_reversal:        the provider holds less captured than Sedra (void, chargeback or provider-side reversal after capture; R4).
 *  - captured_not_in_sedra:    the provider holds more captured than Sedra recorded.
 *  - refund_not_in_sedra:      the provider refunded more than Sedra recorded (for example a refund made in the provider's portal).
 *  - refund_not_at_provider:   Sedra recorded more refunded than the provider reports.
 */
export type MismatchKind = "provider_reversal" | "captured_not_in_sedra" | "refund_not_in_sedra" | "refund_not_at_provider"
export type MismatchStep = "review_provider_reversal" | "review_capture_in_provider_portal" | "payments.refund_record_external" | "review_refund_with_provider"

/** Amounts are equal within half a thousandth, the smallest BHD unit divided by two (the tolerance reconcile always used). */
const TOLERANCE = "0.0005"
const num = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? "0" : String(v))
export const sameAmount = (a: unknown, b: unknown): boolean => MathBN.lt(MathBN.abs(MathBN.sub(num(a), num(b))), TOLERANCE)

const STEP: Record<MismatchKind, MismatchStep> = {
  provider_reversal: "review_provider_reversal",
  captured_not_in_sedra: "review_capture_in_provider_portal",
  refund_not_in_sedra: "payments.refund_record_external",
  refund_not_at_provider: "review_refund_with_provider",
}

export function classifyMismatch(
  sedra: { captured: unknown; refunded: unknown },
  provider: { captured: unknown; refunded: unknown | null }
): { matched: boolean; kinds: MismatchKind[]; next_steps: MismatchStep[] } {
  const kinds: MismatchKind[] = []
  if (!sameAmount(provider.captured, sedra.captured)) kinds.push(MathBN.lt(num(provider.captured), num(sedra.captured)) ? "provider_reversal" : "captured_not_in_sedra")
  // A refund total the provider does not report cannot be compared; it is neither a match nor a mismatch by itself.
  if (provider.refunded !== null && provider.refunded !== undefined && !sameAmount(provider.refunded, sedra.refunded)) {
    kinds.push(MathBN.gt(num(provider.refunded), num(sedra.refunded)) ? "refund_not_in_sedra" : "refund_not_at_provider")
  }
  return { matched: kinds.length === 0, kinds, next_steps: kinds.map((k) => STEP[k]) }
}

/** Sums refund amounts exactly (provider lookups return numbers). */
export const sumAmounts = (xs: unknown[]): string => MathBN.sum(...xs.map(num)).toString()
