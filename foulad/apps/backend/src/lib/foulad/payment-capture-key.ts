import crypto from "crypto"
import { MathBN } from "@medusajs/framework/utils"
import { FouladError } from "./errors"

/**
 * Pure derivations for the payment capture guard (payment-capture-guard.ts). No I/O, so they are unit tested on their own.
 *
 * - `captureAttemptKey`: the idempotency key of one capture request. The same request, from any entry point, always yields the same key:
 *   * no amount (the whole remaining authorisation: staff, webhook, device, redirect confirmation, retry) -> `full`, whatever key was sent,
 *     because a payment can be captured in full once, whoever asks first;
 *   * a fixed amount and a caller-supplied key (offline record, approval, API client) or a natural identity (a booking id) ->
 *     `key:<sha256(tenant|payment|key)>`: the same request again is a replay;
 *   * a fixed amount with no key and no natural identity has a deterministic identity only when it is the whole authorised
 *     amount (a payment is captured in full once: key `full`). Any other keyless fixed amount is refused, 400
 *     `capture_key_required`: a repeat of it could not be told from a second capture.
 * - `captureAttemptId`: deterministic from payment id and attempt number.
 * - `remainingToCapture`: authorised minus captured, as a decimal string (MathBN, never floats).
 */
export type CaptureKeyInput = { tenantId: string; paymentId: string; idempotencyKey?: string | null; natural?: string | null; amount?: unknown; authorised?: unknown }

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

export function captureAttemptKey(i: CaptureKeyInput): string {
  // "The rest" is one intent whoever asks and with whatever key: a payment is captured in full once.
  if (i.amount === undefined || i.amount === null || i.amount === "") return "full"
  const given = (i.idempotencyKey ?? "").trim() || (i.natural ?? "").trim()
  if (given) return `key:${sha(`${i.tenantId}|${i.paymentId}|${given}`)}`
  if (i.authorised !== undefined && i.authorised !== null && MathBN.eq(MathBN.convert(num(i.amount) as any), MathBN.convert(num(i.authorised) as any))) return "full"
  throw new FouladError("invalid_input", "A capture of part of a payment needs an idempotency key", { reason: "capture_key_required" })
}

export const captureAttemptId = (paymentId: string, attemptNo: number) => `capatt_${sha(`${paymentId}|${attemptNo}`).slice(0, 26)}`

const num = (v: any) => (v && typeof v === "object" && v.value !== undefined ? v.value : v && typeof v === "object" && typeof v.numeric === "number" ? v.numeric : v)

/** Sum of capture amounts (rows with `raw_amount` or `amount`), as a decimal string. */
export function capturedSum(captures: Array<{ amount?: unknown; raw_amount?: unknown }> | undefined): string {
  return (captures ?? []).reduce((t, c) => MathBN.add(t, MathBN.convert(num(c.raw_amount ?? c.amount) as any)), MathBN.convert(0)).toString()
}

/** Authorised amount minus what is captured; never below zero. Decimal string. */
export function remainingToCapture(authorised: unknown, captured: unknown): string {
  const r = MathBN.sub(MathBN.convert(num(authorised) as any), MathBN.convert(num(captured) as any))
  return (MathBN.lt(r, 0) ? MathBN.convert(0) : r).toString()
}

/** Exact decimal comparison (MathBN): 10.0004 never passes as 10.000 and nothing fails by float noise. */
export const amountWithin = (amount: unknown, remaining: unknown): boolean => MathBN.lte(MathBN.convert(num(amount) as any), MathBN.convert(num(remaining) as any))
