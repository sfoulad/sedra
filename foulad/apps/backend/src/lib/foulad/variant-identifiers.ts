import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { TenantScope } from "./scope"

/**
 * Variant identifiers (BFA-P-07 / BFA-P-08): barcode, EAN, UPC and physical data.
 *
 * Medusa's own barcode, ean and upc columns carry GLOBAL unique indexes (all businesses together). Two shops that
 * resell the same retail item share an EAN, so using those columns would refuse a legitimate barcode and tell one
 * business that another holds it. The three identifiers are therefore stored in the variant's metadata and kept
 * unique per business here, in code. Weight and dimensions have no uniqueness and use Medusa's own columns.
 *
 * Units: weight in grams, length/width/height in centimetres.
 */

export const IDENTIFIER_FIELDS = ["barcode", "ean", "upc"] as const
export type IdentifierField = (typeof IDENTIFIER_FIELDS)[number]

/** GS1 check digit: the last digit of an all-digit code must match the weighted sum of the others. */
export function hasValidGs1CheckDigit(code: string): boolean {
  if (!/^\d+$/.test(code) || code.length < 2) return false
  const digits = code.split("").map(Number)
  const check = digits.pop()!
  // Weights alternate 3,1,3,... starting from the digit next to the check digit.
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0)
  return (10 - (sum % 10)) % 10 === check
}

const trimmed = (max: number) => z.string().trim().min(1).max(max)

export const barcodeInput = trimmed(64).regex(/^[\x21-\x7E]+(?: [\x21-\x7E]+)*$/, "Barcode may only use letters, digits and common symbols")
export const eanInput = trimmed(13).refine((v) => (v.length === 13 || v.length === 8) && hasValidGs1CheckDigit(v), "EAN must be 8 or 13 digits with a valid check digit")
export const upcInput = trimmed(12).refine((v) => v.length === 12 && hasValidGs1CheckDigit(v), "UPC must be 12 digits (UPC-A) with a valid check digit")

const weight = z.number().min(0).max(10_000_000)
const dimension = z.number().min(0).max(100_000)
const hsCode = z.string().trim().regex(/^\d{4}(?:[.\s]?\d{2}){0,3}$/, "HS code is 4 to 10 digits, for example 0902.10").max(14)
const originCountry = z.string().trim().length(2).regex(/^[A-Za-z]{2}$/, "Use a two-letter country code").transform((v) => v.toUpperCase())

/** Optional fields shared by variant create (and each products.create variant). `nullable` on update clears a value. */
export const identifierShape = {
  barcode: barcodeInput.optional().describe("Your own or the retail barcode; unique within this business (any of barcode, EAN, UPC)"),
  ean: eanInput.optional().describe("EAN-8 or EAN-13 with a valid check digit"),
  upc: upcInput.optional().describe("UPC-A (12 digits) with a valid check digit"),
  weight: weight.optional().describe("Weight in grams"),
  length: dimension.optional().describe("Length in centimetres"),
  width: dimension.optional().describe("Width in centimetres"),
  height: dimension.optional().describe("Height in centimetres"),
  hs_code: hsCode.optional().describe("Customs HS code"),
  origin_country: originCountry.optional().describe("Country of origin, ISO 3166-1 alpha-2"),
}
export const identifierShapeNullable = Object.fromEntries(Object.entries(identifierShape).map(([k, v]) => [k, (v as z.ZodTypeAny).nullable().optional()])) as { [K in keyof typeof identifierShape]: z.ZodOptional<z.ZodNullable<(typeof identifierShape)[K]>> }

const NATIVE = ["weight", "length", "width", "height", "hs_code", "origin_country"] as const

/**
 * Splits the identifier input into what goes into a Medusa variant create/update: native columns and the metadata
 * entries (existing metadata is kept; a null identifier removes its key). Returns only what was provided.
 */
export function splitIdentifiers(input: Record<string, any>, existingMetadata: Record<string, any> | null = null) {
  const native: Record<string, any> = {}
  for (const k of NATIVE) if (input[k] !== undefined) native[k] = input[k]
  const touched = IDENTIFIER_FIELDS.filter((f) => input[f] !== undefined)
  let metadata: Record<string, any> | undefined
  if (touched.length) {
    metadata = { ...(existingMetadata ?? {}) }
    // Medusa merges metadata keys on update, so a cleared identifier is stored as an empty value, not left out.
    for (const f of touched) metadata[f] = input[f] === null ? "" : input[f]
  }
  return { native, metadata }
}

/** The identifiers of a Medusa variant row (metadata first; the native column is a fallback for variants made elsewhere). */
export function identifiersOf(v: any) {
  const pick = (f: IdentifierField) => {
    const m = v?.metadata?.[f]
    if (typeof m === "string" && m.trim()) return m
    return typeof v?.[f] === "string" && v[f].trim() ? v[f] : null
  }
  return { barcode: pick("barcode"), ean: pick("ean"), upc: pick("upc") }
}

type Wanted = { field: IdentifierField; value: string }
const wantedOf = (input: Record<string, any>): Wanted[] => IDENTIFIER_FIELDS.filter((f) => typeof input[f] === "string" && input[f]).map((field) => ({ field, value: input[field] as string }))

/** Variant ids of live variants that hold this code in any identifier field (all businesses; the caller narrows to its own). */
export async function variantsHoldingCode(c: any, code: string): Promise<{ id: string; product_id: string; field: IdentifierField }[]> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select v.id, v.product_id,
       case when lower(v.metadata->>'barcode') = lower(?) then 'barcode' when lower(v.metadata->>'ean') = lower(?) then 'ean'
            when lower(v.metadata->>'upc') = lower(?) then 'upc' when v.barcode = ? then 'barcode' when v.ean = ? then 'ean' else 'upc' end as field
     from product_variant v where v.deleted_at is null and (
       lower(v.metadata->>'barcode') = lower(?) or lower(v.metadata->>'ean') = lower(?) or lower(v.metadata->>'upc') = lower(?)
       or v.barcode = ? or v.ean = ? or v.upc = ?)`,
    [code, code, code, code, code, code, code, code, code, code, code]
  )
  return rows.map((r: any) => ({ id: r.id, product_id: r.product_id, field: r.field }))
}

/**
 * Throws conflict (details.reason "barcode_in_use") when a code is already held by a different variant of the same
 * business, or twice in the same request. Another business's codes are never consulted or revealed.
 * @param selfVariantId the variant being updated (its own current codes never conflict)
 * @param hideHolder omit the holder's variant and product ids from the error (vendor seats: the holder may belong to another vendor)
 */
export async function assertIdentifiersUnique(c: any, tenantId: string, input: Record<string, any>, selfVariantId?: string, hideHolder = false) {
  const wanted = wantedOf(input)
  const codes = new Set<string>()
  for (const w of wanted) {
    const key = w.value.toLowerCase()
    // The same code in two fields of one variant is allowed (a retail barcode that is also the EAN).
    codes.add(key)
  }
  if (!wanted.length) return
  const mine = new Set(await TenantScope.productIds(c, tenantId))
  for (const code of [...new Set(wanted.map((w) => w.value))]) {
    const holders = (await variantsHoldingCode(c, code)).filter((h) => mine.has(h.product_id) && h.id !== selfVariantId)
    if (holders.length) {
      const w = wanted.find((x) => x.value === code)!
      throw hideHolder ? inUse(w.field, null, null) : inUse(w.field, holders[0].id, holders[0].product_id)
    }
  }
}

/** Rejects the same code on two different variants inside one create request. */
export function assertNoDuplicateWithinRequest(variants: Record<string, any>[]) {
  const seen = new Map<string, number>()
  variants.forEach((v, idx) => {
    for (const code of new Set(wantedOf(v).map((w) => w.value.toLowerCase()))) {
      if (seen.has(code) && seen.get(code) !== idx) throw inUse(wantedOf(v).find((w) => w.value.toLowerCase() === code)!.field, null, null)
      seen.set(code, idx)
    }
  })
}

function inUse(field: IdentifierField, variantId: string | null, productId: string | null) {
  const label = { barcode: "barcode", ean: "EAN", upc: "UPC" }[field]
  return new FouladError("conflict", `This ${label} is already used by another variant in this business`, { reason: "barcode_in_use", field, variant_id: variantId, product_id: productId }, {
    en: `This ${label} is already used by another product variation in your business`,
    ar: "هذا الرمز مستخدم بالفعل في صنف آخر ضمن نشاطك التجاري",
  })
}

/** Serialises barcode checks and writes of one business so two requests cannot both pass the uniqueness check. */
export async function withIdentifierLock<T>(c: any, tenantId: string, fn: () => Promise<T>): Promise<T> {
  let locking: any = null
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  if (!locking || typeof locking.execute !== "function") return fn()
  return locking.execute(`sedra:variant-identifiers:${tenantId}`, fn, { timeout: 15 })
}

/** Additive read fields of a variant (null when not set). */
export function variantIdentifierView(v: any) {
  const ids = identifiersOf(v)
  const num = (x: any) => (x === null || x === undefined ? null : Number(x))
  return {
    ...ids,
    weight: num(v?.weight), length: num(v?.length), width: num(v?.width), height: num(v?.height),
    hs_code: v?.hs_code ?? null, origin_country: v?.origin_country ?? null,
  }
}
