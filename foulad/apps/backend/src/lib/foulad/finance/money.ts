import { MathBN } from "@medusajs/framework/utils"
import { FouladError } from "../errors"

/**
 * Shared money arithmetic for the finance capabilities (invoices, VAT, banking, purchasing, quotations).
 *
 * - Amounts cross every boundary as decimal STRINGS with the currency's decimals (BHD 3), never floats.
 * - Input is parsed, never rounded: more decimals than the currency allows is refused (`too_many_decimals`).
 * - Arithmetic runs on MathBN (BigNumber); results are fixed to the currency's decimals with an explicit rounding
 *   (half away from zero, the usual VAT rule) only where a product or a percentage can produce extra decimals.
 */
export const BHD_DECIMALS = 3
/** BigNumber.js ROUND_HALF_UP: ties round away from zero (0.0005 -> 0.001, -0.0005 -> -0.001). */
const ROUND_HALF_UP = 4

const DECIMAL_RE = /^-?\d+(\.\d+)?$/

export type MoneyParseOptions = { decimals?: number; allowNegative?: boolean; allowZero?: boolean; max?: string }

const invalid = (reason: string, message: string, extra: Record<string, unknown> = {}, ar?: string) =>
  new FouladError("invalid_input", message, { reason, ...extra }, ar ? { en: message, ar } : undefined)

/**
 * Parses a decimal string (or a JSON number that is an exact decimal) into a fixed-decimals string.
 * Refuses: not a number, more decimals than allowed (never rounds), negative (unless allowed), zero (unless allowed),
 * above `max`.
 */
export function parseMoney(input: unknown, opts: MoneyParseOptions = {}): string {
  const decimals = opts.decimals ?? BHD_DECIMALS
  let text: string
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw invalid("invalid_amount", "The amount is not a number")
    // Numbers are accepted only when their shortest decimal form is exact (no exponent notation).
    text = String(input)
    if (/e/i.test(text)) throw invalid("invalid_amount", "Send the amount as a decimal string")
  } else if (typeof input === "string") {
    text = input.trim()
  } else throw invalid("invalid_amount", "The amount must be a decimal string")
  if (!DECIMAL_RE.test(text)) throw invalid("invalid_amount", "The amount must be a decimal number such as 12.345")
  const frac = text.split(".")[1] ?? ""
  if (frac.length > decimals) {
    throw invalid("too_many_decimals", `At most ${decimals} decimals`, { decimals },
      `استخدم ${decimals} منازل عشرية كحد أقصى`)
  }
  const v = MathBN.convert(text)
  if (v.isNegative() && !v.isZero() && !opts.allowNegative) throw invalid("invalid_amount", "The amount cannot be negative")
  if (v.isZero() && !opts.allowZero) throw invalid("invalid_amount", "The amount must be more than zero")
  if (opts.max !== undefined && MathBN.gt(v, opts.max)) throw invalid("amount_too_large", "The amount is too large", { max: opts.max })
  return v.toFixed(decimals)
}

/** Fixes a value to `decimals` WITHOUT rounding: throws when it carries more precision (a bug in the caller, not input). */
export function toFixedExact(value: unknown, decimals = BHD_DECIMALS): string {
  const v = MathBN.convert(value as any)
  const fixed = v.toFixed(decimals, ROUND_HALF_UP)
  if (!MathBN.eq(fixed, v)) throw invalid("too_many_decimals", `Value has more than ${decimals} decimals`, { decimals })
  return fixed
}
/** BHD: exactly 3 decimals, refusing more. */
export const toFixedBhd = (value: unknown) => toFixedExact(value, BHD_DECIMALS)

/** Explicit rounding (half away from zero) to `decimals`; use after multiplying or taking a percentage. */
export const roundMoney = (value: unknown, decimals = BHD_DECIMALS) => MathBN.convert(value as any).toFixed(decimals, ROUND_HALF_UP)

export const addMoney = (a: unknown, b: unknown, decimals = BHD_DECIMALS) => roundMoney(MathBN.add(a as any, b as any), decimals)
export const subMoney = (a: unknown, b: unknown, decimals = BHD_DECIMALS) => roundMoney(MathBN.sub(a as any, b as any), decimals)
/** amount x factor (a quantity or a ratio), rounded half away from zero to `decimals`. */
export const mulMoney = (amount: unknown, factor: unknown, decimals = BHD_DECIMALS) => roundMoney(MathBN.mult(amount as any, factor as any), decimals)
/** Percentage of an amount (rate in percent, 10 = 10%), rounded per call: callers round per line, then sum. */
export const percentOf = (amount: unknown, ratePercent: unknown, decimals = BHD_DECIMALS) => roundMoney(MathBN.div(MathBN.mult(amount as any, ratePercent as any), 100), decimals)
export const sumMoney = (values: unknown[], decimals = BHD_DECIMALS) => roundMoney(MathBN.add(0, ...(values as any[])), decimals)

export const compareMoney = (a: unknown, b: unknown): -1 | 0 | 1 => (MathBN.lt(a as any, b as any) ? -1 : MathBN.gt(a as any, b as any) ? 1 : 0)
export const isZeroMoney = (a: unknown) => MathBN.eq(a as any, 0)
