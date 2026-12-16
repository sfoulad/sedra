import crypto from "crypto"
import { z } from "zod"
import { parsePhoneNumberFromString } from "libphonenumber-js/max"
import { ADDRESS_MODULE } from "../../../modules/address"
import { FouladError } from "../errors"
import { schemaFor, type AddressSchemaT } from "./schema"
import { BH_BLOCKS } from "./bh-blocks.data"
import { isLocalDevelopment } from "../runtime-env"

/**
 * Sedra Address Intelligence (country-independent core).
 *
 * One structured address format (SedraAddress v1) for customer address books, cart and order delivery addresses,
 * business branches, booking locations and future delivery apps. Location resolution, in order:
 *   1. official locator (government service; only with authorized access, off by default)
 *   2. building cache (locations people confirmed on the map, anonymous)
 *   3. geographic unit index (Bahrain: block centre from open government data; approximate, ~260 m median)
 *   4. manual map pin (always available, never a paid map service)
 * A delivery address is "located" only when its point was confirmed by a person or comes from an official source.
 */
type C = any
const svc = (c: C) => c.resolve(ADDRESS_MODULE)

export const LOCATION_SOURCES = ["official_locator", "building_cache", "block_centre", "pin", "device_gps", "legacy"] as const
export const VERIFICATION = ["verified_official", "pin_confirmed", "community_confirmed", "approximate", "unverified", "legacy_unstructured"] as const

export const AddressInput = z.object({
  country_code: z.string().regex(/^[A-Za-z]{2}$/),
  recipient_name: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  area: z.string().trim().max(80).nullable().optional(),
  block: z.string().trim().max(10).nullable().optional(),
  road: z.string().trim().max(10).nullable().optional(),
  building: z.string().trim().max(10).nullable().optional(),
  flat: z.string().trim().max(20).nullable().optional(),
  floor: z.string().trim().max(10).nullable().optional(),
  instructions: z.string().trim().max(300).nullable().optional(),
  address_1: z.string().trim().max(200).nullable().optional(),
  address_2: z.string().trim().max(200).nullable().optional(),
  city: z.string().trim().max(80).nullable().optional(),
  province: z.string().trim().max(80).nullable().optional(),
  postal_code: z.string().trim().max(20).nullable().optional(),
  location: z.object({
    lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
    source: z.enum(["pin", "device_gps", "official_locator", "building_cache", "block_centre"]).default("pin"),
    confirmed: z.boolean().default(false).describe("The person confirmed this point on the map"),
  }).strict().nullable().optional(),
}).strict()
export type AddressInputT = z.infer<typeof AddressInput>
export type Purpose = "delivery" | "location" | "profile"

export type SedraAddress = {
  v: 1; country_code: string; recipient_name: string | null; phone: string | null; area: string | null; region: string | null; region_ar: string | null
  block: string | null; road: string | null; building: string | null; flat: string | null; floor: string | null; instructions: string | null
  address_1: string | null; address_2: string | null; city: string | null; province: string | null; postal_code: string | null; address_text: string
  location: { lat: number; lng: number; source: string; accuracy_m: number | null; confirmed: boolean; confirmed_at: string | null } | null
  verification: (typeof VERIFICATION)[number]
  lookup: { source: string | null; attribution: string | null; checked_at: string | null }
}

const clean = (v?: string | null) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim())
const digits = (v?: string | null) => { const s = clean(v); return s ? s.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/^0+(?=\d)/, "").toUpperCase() : null }

export function normalizePhoneLoose(raw: string | null | undefined, country: string) {
  const s = clean(raw)
  if (!s) return null
  const p = parsePhoneNumberFromString(s, country as any)
  if (!p || !p.isValid()) throw new FouladError("invalid_input", "Enter a valid contact number", { reason: "invalid_phone", field: "phone" })
  return p.number
}

function lineOf(schema: AddressSchemaT, a: Record<string, any>) {
  return schema.line_format.replace(/\{([^}]+)\}/g, (_m, tok: string) => {
    const [prefix, key] = tok.includes("|") ? tok.split("|") : ["", tok]
    const v = a[key]
    return v ? `${prefix}${v}` : ""
  }).replace(/^[,\s]+|[,\s]+$/g, "").replace(/\s{2,}/g, " ")
}

export const buildingKey = (a: { block?: string | null; road?: string | null; building?: string | null }) => `${a.block}|${a.road}|${a.building}`
export const distanceM = (a: number, b: number, c2: number, d: number) => {
  const R = 6371000, p1 = (a * Math.PI) / 180, p2 = (c2 * Math.PI) / 180, dp = p2 - p1, dl = ((d - b) * Math.PI) / 180
  return 2 * R * Math.asin(Math.sqrt(Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2))
}

/* ---------------------------------------------------------------- geographic units (Bahrain blocks) */

export async function geoUnit(c: C, country: string, code: string | null) {
  if (!code) return null
  const [row] = await svc(c).listGeoAreas({ country_code: country, unit: "block", code }, { take: 1 })
  if (row) return row
  // Not in the index: infer the governorate from neighbouring block numbers only when they agree strongly.
  const prefix = code.length === 3 ? code[0] : code.slice(0, 2)
  const near = await svc(c).listGeoAreas({ country_code: country, unit: "block", code: { $like: `${prefix}%` } }, { take: 300 })
  const sameLen = near.filter((r: any) => r.code.length === code.length && r.region)
  const counts = new Map<string, number>()
  for (const r of sameLen) counts.set(r.region, (counts.get(r.region) ?? 0) + 1)
  const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1])
  if (best && sameLen.length >= 5 && best[1] / sameLen.length >= 0.85) {
    const ar = sameLen.find((r: any) => r.region === best[0])?.region_ar ?? null
    return { code, region: best[0], region_ar: ar, area_name: null, area_name_ar: null, lat: null, lng: null, radius_m: null, evidence_points: 0, source: "inferred_from_neighbouring_blocks", inferred: true }
  }
  return null
}

/** Seeds or refreshes Bahrain blocks from the bundled open-data index (idempotent; curated area names are kept). */
export async function seedBlockIndex(c: C) {
  const data = BH_BLOCKS
  const s = svc(c)
  const existing = await s.listGeoAreas({ country_code: "bh", unit: "block" }, { take: 5000 })
  const byCode = new Map(existing.map((r: any) => [r.code, r]))
  let created = 0, updated = 0
  for (const b of data.blocks) {
    const cur: any = byCode.get(b.block)
    const row = { lat: b.lat, lng: b.lng, radius_m: b.radius_m, evidence_points: b.points, region: b.governorate, region_ar: b.governorate_ar, source: "iga_open_data_places", source_extracted_at: new Date(data.extracted_at) }
    if (cur) { await s.updateGeoAreas({ id: cur.id, ...row }); updated++ }
    else { await s.createGeoAreas({ country_code: "bh", unit: "block", code: b.block, ...row }); created++ }
  }
  return { created, updated, total: data.blocks.length, extracted_at: data.extracted_at, attribution: data._source }
}

export const BH_ATTRIBUTION = "Block reference data derived by Sedra from Information & eGovernment Authority open datasets via www.data.gov.bh, governed by the Bahrain Open Government Data License (www.nea.gov.bh/Documents/OpenDataLicense.pdf). The government is not liable for any damage or loss caused by the use of the datasets or derived analyses."

/**
 * Building-cache row sources. "pin" rows were written by v1 (anonymous carts, customer address-book saves and
 * branches, indistinguishable); v2 writes only order_delivery (fulfilled delivery orders), merchant_branch (staff)
 * and official_locator. See address/cache-cleanup.ts.
 */
export const BUILDING_SOURCES = { legacyV1: "pin", orderDelivery: "order_delivery", merchantBranch: "merchant_branch", official: "official_locator" } as const

/** Normalized building key (block|road|building) of any address-like object, or null when incomplete. */
export function normalizedBuildingKey(a: { block?: any; road?: any; building?: any } | null | undefined) {
  if (!a) return null
  const k = { block: digits(a.block == null ? null : String(a.block)), road: digits(a.road == null ? null : String(a.road)), building: digits(a.building == null ? null : String(a.building)) }
  return k.block && k.road && k.building ? buildingKey(k) : null
}

export const OFFICIAL_ATTRIBUTION ="Bahrain government locator (iGA)"
/** Building-cache locations come from Sedra deliveries, not from government data. */
export const COMMUNITY_ATTRIBUTION = "Sedra community-confirmed location"
/** Building-cache statuses that resolve may reveal publicly ("single" and "disputed" never are). */
export const PUBLIC_BUILDING_STATUSES = ["confirmed", "official"]

/* ---------------------------------------------------------------- official locator (disabled until authorized) */

/**
 * Bahrain government locator (ArcGIS, BahrainLocator_Query layer 2: BLOCK_NO, ROAD_NO, BUILDING_NO). Since 2026 the
 * service requires an access token (499 Token Required) and its public proxy refuses other sites. It is used ONLY
 * when iGA issues Sedra a token: SEDRA_BH_LOCATOR=authorized and BH_LOCATOR_TOKEN set. outSR=4326 returns WGS84
 * directly (no ad-hoc projection).
 */
export const officialLocatorEnabled = () => process.env.SEDRA_BH_LOCATOR === "authorized" && !!process.env.BH_LOCATOR_TOKEN
async function officialLocate(a: { block: string; road: string; building: string }) {
  if (!officialLocatorEnabled()) return null
  if (![a.block, a.road, a.building].every((x) => /^[0-9A-Z]{1,6}$/.test(x))) return null
  const base = process.env.BH_LOCATOR_URL || "https://www.locatorservices.gov.bh/ArcGIS/rest/services/LocatorServices/BahrainLocator_Query/MapServer/2/query"
  const q = new URLSearchParams({ where: `BLOCK_NO=${a.block} AND ROAD_NO=${a.road} AND BUILDING_NO='${a.building}'`, outFields: "BLOCK_NO,ROAD_NO,BUILDING_NO", returnGeometry: "true", outSR: "4326", f: "json", token: process.env.BH_LOCATOR_TOKEN! })
  try {
    const r = await fetch(`${base}?${q}`, { signal: AbortSignal.timeout(6000) })
    const j: any = await r.json()
    const g = j?.features?.[0]?.geometry
    return g && typeof g.x === "number" ? { lat: g.y, lng: g.x } : null
  } catch {
    return null
  }
}

/* ---------------------------------------------------------------- resolve */

export type ResolveResult = {
  country_code: string; status: "building_match" | "area_match" | "not_found" | "invalid"; precision: "building" | "area" | "none"
  location: { lat: number; lng: number; accuracy_m: number | null; source: string } | null
  area: { code: string; name: string | null; name_ar: string | null; region: string | null; region_ar: string | null; inferred: boolean } | null
  requires_pin_confirmation: boolean; map_centre: [number, number]; source: string | null; attribution: string | null; errors: Array<{ field: string; reason: string }>
}

export async function resolveAddress(c: C, input: { country_code: string; block?: string | null; road?: string | null; building?: string | null }): Promise<ResolveResult> {
  const cc = input.country_code.toLowerCase()
  const schema = await schemaFor(c, cc)
  const base = { country_code: cc, map_centre: schema.map_centre, attribution: null as string | null }
  if (schema.geo_unit !== "block") return { ...base, status: "not_found", precision: "none", location: null, area: null, requires_pin_confirmation: schema.require_location_for_delivery, source: null, errors: [] }
  const a = { block: digits(input.block), road: digits(input.road), building: digits(input.building) }
  const errors = fieldErrors(schema, a, ["block", "road", "building"].filter((k) => (a as any)[k] !== null) as any)
  if (!a.block) errors.push({ field: "block", reason: "required" })
  if (errors.length) return { ...base, status: "invalid", precision: "none", location: null, area: null, requires_pin_confirmation: true, source: null, errors }
  const unit: any = await geoUnit(c, cc, a.block)
  const area = unit ? { code: a.block!, name: unit.area_name ?? null, name_ar: unit.area_name_ar ?? null, region: unit.region ?? null, region_ar: unit.region_ar ?? null, inferred: !!unit.inferred } : null
  const attribution = cc === "bh" ? BH_ATTRIBUTION : null
  if (a.road && a.building) {
    const off = cc === "bh" ? await officialLocate(a as any) : null
    if (off) {
      await upsertBuilding(c, cc, a, off.lat, off.lng, "official_locator", true)
      return { ...base, attribution: OFFICIAL_ATTRIBUTION, status: "building_match", precision: "building", location: { ...off, accuracy_m: 25, source: "official_locator" }, area, requires_pin_confirmation: false, source: "official_locator", errors: [] }
    }
    const [b] = await svc(c).listGeoBuildings({ country_code: cc, key: buildingKey(a) }, { take: 1 })
    // Only entries confirmed by at least two deliveries (or official) are revealed; a single report is never public.
    if (b && PUBLIC_BUILDING_STATUSES.includes(b.status)) {
      const attr = b.status === "official" ? OFFICIAL_ATTRIBUTION : COMMUNITY_ATTRIBUTION
      return { ...base, attribution: attr, status: "building_match", precision: "building", location: { lat: b.lat, lng: b.lng, accuracy_m: b.status === "official" ? 25 : 40, source: "building_cache" }, area, requires_pin_confirmation: b.status !== "official", source: "building_cache", errors: [] }
    }
  }
  if (unit?.lat != null) {
    return { ...base, attribution, status: "area_match", precision: "area", location: { lat: unit.lat, lng: unit.lng, accuracy_m: unit.radius_m ?? null, source: "block_centre" }, area, requires_pin_confirmation: true, source: "block_centre", errors: [] }
  }
  return { ...base, attribution, status: area ? "area_match" : "not_found", precision: "none", location: null, area, requires_pin_confirmation: true, source: area ? area && "inferred_region" : null, errors: [] }
}

function fieldErrors(schema: AddressSchemaT, a: Record<string, any>, keys: string[]) {
  const out: Array<{ field: string; reason: string }> = []
  for (const k of keys) {
    const def = schema.fields.find((f) => f.key === k)
    const v = a[k]
    if (!def || v === null || v === undefined) continue
    if (String(v).length > def.max) out.push({ field: k, reason: "too_long" })
    else if (def.pattern && !new RegExp(def.pattern).test(String(v))) out.push({ field: k, reason: "invalid_format" })
  }
  return out
}

async function upsertBuilding(c: C, cc: string, a: any, lat: number, lng: number, source: string, official = false) {
  const s = svc(c)
  const key = buildingKey(a)
  const [b] = await s.listGeoBuildings({ country_code: cc, key }, { take: 1 })
  if (!b) {
    try { return await s.createGeoBuildings({ country_code: cc, key, lat, lng, confirmations: 1, status: official ? "official" : "single", source, last_confirmed_at: new Date() }) } catch { return null }
  }
  if (b.status === "official" && !official) return b
  const d = distanceM(b.lat, b.lng, lat, lng)
  if (official) return s.updateGeoBuildings({ id: b.id, lat, lng, status: "official", source, last_confirmed_at: new Date() })
  if (d <= 75) {
    const n = b.confirmations + 1
    return s.updateGeoBuildings({ id: b.id, lat: (b.lat * b.confirmations + lat) / n, lng: (b.lng * b.confirmations + lng) / n, confirmations: n, status: n >= 2 && b.status !== "disputed" ? "confirmed" : b.status, last_confirmed_at: new Date() })
  }
  return s.updateGeoBuildings({ id: b.id, status: b.status === "confirmed" && b.confirmations >= 3 ? "confirmed" : "disputed", last_confirmed_at: new Date() })
}

/* ---------------------------------------------------------------- validate + normalize */

export type ValidationResult = { ok: boolean; errors: Array<{ field: string; reason: string }>; warnings: Array<{ field: string; reason: string }>; address: SedraAddress; resolution: ResolveResult | null }

/**
 * Validates and normalizes an address for a purpose. delivery: the country's delivery fields are mandatory and, when
 * the schema requires it, a confirmed map location. location: business branches and booking locations. profile:
 * saved addresses (incomplete addresses can be saved and completed later; they cannot be used for delivery).
 */
export async function validateAddress(c: C, raw: AddressInputT, purpose: Purpose, opts: { contribute?: boolean } = {}): Promise<ValidationResult> {
  const p = AddressInput.safeParse(raw)
  if (!p.success) throw new FouladError("invalid_input", "Invalid address", z.treeifyError(p.error))
  const i = p.data
  const cc = i.country_code.toLowerCase()
  const schema = await schemaFor(c, cc)
  const errors: Array<{ field: string; reason: string }> = []
  const warnings: Array<{ field: string; reason: string }> = []
  const a: Record<string, any> = {
    recipient_name: clean(i.recipient_name), area: clean(i.area), block: digits(i.block), road: digits(i.road), building: digits(i.building), flat: clean(i.flat), floor: clean(i.floor),
    instructions: clean(i.instructions), address_1: clean(i.address_1), address_2: clean(i.address_2), city: clean(i.city), province: clean(i.province), postal_code: clean(i.postal_code), phone: null,
  }
  try { a.phone = normalizePhoneLoose(i.phone, schema.phone_country) } catch { errors.push({ field: "phone", reason: "invalid_phone" }) }
  for (const f of schema.fields) if (f.required_for.includes(purpose) && !a[f.key] && !errors.some((e) => e.field === f.key)) errors.push({ field: f.key, reason: "required" })
  errors.push(...fieldErrors(schema, a, schema.fields.map((f) => f.key)))
  const resolution = schema.geo_unit === "block" && a.block ? await resolveAddress(c, { country_code: cc, block: a.block, road: a.road, building: a.building }) : null
  if (resolution?.area) {
    if (!a.area) a.area = resolution.area.name ?? null
  } else if (schema.geo_unit === "block" && a.block && !errors.some((e) => e.field === "block")) warnings.push({ field: "block", reason: "unknown_block" })
  let location: SedraAddress["location"] = null
  let verification: SedraAddress["verification"] = "unverified"
  if (i.location) {
    const [minLat, minLng, maxLat, maxLng] = schema.bbox
    if (i.location.lat < minLat || i.location.lat > maxLat || i.location.lng < minLng || i.location.lng > maxLng) errors.push({ field: "location", reason: "outside_country" })
    else {
      const centre = resolution?.location?.source === "block_centre" ? resolution.location : null
      const far = centre ? distanceM(centre.lat, centre.lng, i.location.lat, i.location.lng) > schema.max_pin_distance_m + (centre.accuracy_m ?? 0) : false
      if (far) warnings.push({ field: "location", reason: "pin_far_from_block" })
      const confirmed = i.location.confirmed === true && (i.location.source === "pin" || i.location.source === "device_gps" || i.location.source === "building_cache")
      location = { lat: i.location.lat, lng: i.location.lng, source: i.location.source, accuracy_m: i.location.source === "device_gps" ? 30 : 20, confirmed, confirmed_at: confirmed ? new Date().toISOString() : null }
      verification = confirmed ? (resolution?.source === "building_cache" && resolution.location && distanceM(resolution.location.lat, resolution.location.lng, location.lat, location.lng) <= 75 ? "community_confirmed" : "pin_confirmed") : "approximate"
      if (confirmed && !far && opts.contribute && a.block && a.road && a.building && schema.geo_unit === "block") await upsertBuilding(c, cc, a, location.lat, location.lng, BUILDING_SOURCES.merchantBranch)
    }
  } else if (resolution?.source === "official_locator" && resolution.location) {
    location = { lat: resolution.location.lat, lng: resolution.location.lng, source: "official_locator", accuracy_m: 25, confirmed: true, confirmed_at: new Date().toISOString() }
    verification = "verified_official"
  } else if (resolution?.location) {
    location = { lat: resolution.location.lat, lng: resolution.location.lng, source: resolution.location.source, accuracy_m: resolution.location.accuracy_m, confirmed: false, confirmed_at: null }
    verification = "approximate"
  }
  if (purpose === "delivery" && schema.require_location_for_delivery && !(location?.confirmed)) errors.push({ field: "location", reason: "location_confirmation_required" })
  const address: SedraAddress = {
    v: 1, country_code: cc, recipient_name: a.recipient_name, phone: a.phone, area: a.area, region: resolution?.area?.region ?? null, region_ar: resolution?.area?.region_ar ?? null,
    block: a.block, road: a.road, building: a.building, flat: a.flat, floor: a.floor, instructions: a.instructions, address_1: a.address_1, address_2: a.address_2, city: a.city, province: a.province, postal_code: a.postal_code,
    address_text: lineOf(schema, a), location, verification,
    lookup: { source: resolution?.source ?? null, attribution: resolution?.attribution ?? null, checked_at: resolution ? new Date().toISOString() : null },
  }
  return { ok: errors.length === 0, errors, warnings, address, resolution }
}

/** Reads a SedraAddress from Medusa address metadata, or derives a legacy view (no information is ever dropped). */
export function sedraAddressOf(row: any): SedraAddress | null {
  if (!row) return null
  const m = row.metadata ?? {}
  if (m.sedra_address?.v === 1) return m.sedra_address
  const lat = typeof m.lat === "number" ? m.lat : null, lng = typeof m.lng === "number" ? m.lng : null
  return {
    v: 1, country_code: String(row.country_code ?? "").toLowerCase(), recipient_name: [row.first_name, row.last_name].filter(Boolean).join(" ") || null, phone: row.phone ?? null,
    area: m.area ?? row.city ?? null, region: null, region_ar: null, block: m.block ?? null, road: m.road ?? null, building: m.building ?? null, flat: m.flat ?? null, floor: null,
    instructions: m.instructions ?? null, address_1: row.address_1 ?? null, address_2: row.address_2 ?? null, city: row.city ?? null, province: row.province ?? null, postal_code: row.postal_code ?? null,
    address_text: [row.address_1, row.address_2, row.city].filter(Boolean).join(", "),
    location: lat !== null && lng !== null ? { lat, lng, source: "legacy", accuracy_m: null, confirmed: false, confirmed_at: null } : null,
    verification: m.block && m.road && m.building ? "unverified" : "legacy_unstructured",
    lookup: { source: null, attribution: null, checked_at: null },
  }
}


/* ---------------------------------------------------------------- integrity of stored structured addresses */

/**
 * Every SedraAddress the server writes onto a Medusa address carries metadata.sedra_address_sig, an HMAC over its
 * canonical JSON. Address metadata is writable through the standard Medusa store API, so an unsigned or edited
 * sedra_address is never trusted for delivery. Key: SEDRA_ADDRESS_SIGNING_KEY, else derived from COOKIE_SECRET /
 * JWT_SECRET (mandatory in production). Rotating the key only means carts must set their address again.
 */
function signingKey(): Buffer | null {
  const base = [process.env.SEDRA_ADDRESS_SIGNING_KEY, process.env.COOKIE_SECRET, process.env.JWT_SECRET].find((v) => v && v !== "supersecret")
  if (base) return crypto.createHmac("sha256", base).update("sedra-address-signature-v1").digest()
  if (isLocalDevelopment()) return crypto.createHash("sha256").update("sedra-address-development-only").digest()
  return null
}

export function canonicalJson(v: any): string {
  if (v === undefined || v === null) return "null"
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`
  if (typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`
  return JSON.stringify(v)
}

export function addressSignature(a: SedraAddress): string | null {
  const key = signingKey()
  return key ? crypto.createHmac("sha256", key).update(canonicalJson(a)).digest("base64url") : null
}

/** True when metadata.sedra_address was written by this server and not changed since. */
export function addressSignatureValid(metadata: any): boolean {
  const a = metadata?.sedra_address, sig = metadata?.sedra_address_sig
  if (!a || typeof sig !== "string") return false
  const expected = addressSignature(a)
  if (!expected || expected.length !== sig.length) return false
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
}

/** Medusa address columns from a SedraAddress (keeps every Medusa field filled, so existing screens keep working). */
export function toMedusaAddress(a: SedraAddress, extra: Record<string, any> = {}) {
  const [first, ...rest] = String(a.recipient_name ?? "").split(/\s+/)
  const flatFloor = [a.flat && `Flat ${a.flat}`, a.floor && `Floor ${a.floor}`].filter(Boolean).join(", ")
  return {
    first_name: first || null, last_name: rest.join(" ") || null, phone: a.phone, country_code: a.country_code,
    address_1: a.block ? [a.building && `Building ${a.building}`, a.road && `Road ${a.road}`, `Block ${a.block}`].filter(Boolean).join(", ") : a.address_1,
    address_2: a.block ? flatFloor || null : a.address_2, city: a.area || a.city || a.region || null, province: a.region ?? a.province, postal_code: a.postal_code,
    metadata: {
      ...extra, sedra_address: a, sedra_address_sig: addressSignature(a),
      // Legacy keys kept for existing readers (account center, storefront).
      area: a.area, block: a.block, road: a.road, building: a.building, flat: a.flat, instructions: a.instructions, lat: a.location?.lat ?? null, lng: a.location?.lng ?? null,
    },
  }
}

export const shareTokenHash = (t: string) => crypto.createHash("sha256").update(t).digest("hex")

/* ---------------------------------------------------------------- stored delivery address (checkout and orders) */

/** Location sources a confirmed delivery point may have. official_locator only while the locator is authorized. */
export const confirmedLocationSources = () => ["pin", "device_gps", "building_cache", ...(officialLocatorEnabled() ? ["official_locator"] : [])]

/** Every Medusa column toMedusaAddress writes: a change to any of them after the structured address was set is stale. */
const COLUMNS = ["first_name", "last_name", "phone", "address_1", "address_2", "city", "province", "postal_code"] as const
const sameText = (a: unknown, b: unknown) => String(a ?? "").trim() === String(b ?? "").trim()

export type StoredDeliveryStatus = {
  complete: boolean
  reason: null | "delivery_address_missing" | "delivery_address_incomplete" | "delivery_address_stale" | "delivery_address_unsigned"
  address: SedraAddress | null
}

/**
 * Whether a stored delivery address (cart or order shipping address) is complete for delivery. Nothing stored is
 * trusted beyond what is re-checked here: the structured address must carry a valid server signature, every Medusa
 * column must still match it, required fields and the contact number are re-validated with the country schema, and
 * the location must be a confirmed point from a source the server can issue, inside the country.
 * Callers that can reach the database also re-run validateAddress (see deliveryAddressCheck).
 */
export function storedDeliveryStatus(schema: AddressSchemaT, row: any): StoredDeliveryStatus {
  if (!row) return { complete: false, reason: "delivery_address_missing", address: null }
  const stored: SedraAddress | null = row.metadata?.sedra_address?.v === 1 ? row.metadata.sedra_address : null
  if (!stored) {
    // Unstructured (legacy or standard Medusa) address: acceptable only where the country needs no map location.
    const legacy = sedraAddressOf(row)!
    const ok = !schema.require_location_for_delivery && !!legacy.address_text
    return { complete: ok, reason: ok ? null : "delivery_address_incomplete", address: legacy }
  }
  if (!addressSignatureValid(row.metadata)) return { complete: false, reason: "delivery_address_unsigned", address: stored }
  const cols: any = toMedusaAddress(stored)
  if (String(row.country_code ?? "").toLowerCase() !== String(stored.country_code ?? "").toLowerCase() || COLUMNS.some((k) => !sameText(row[k], cols[k]))) {
    return { complete: false, reason: "delivery_address_stale", address: stored }
  }
  const missing = schema.fields.filter((f) => f.required_for.includes("delivery") && !clean((stored as any)[f.key]))
  const invalid = fieldErrors(schema, stored as any, schema.fields.map((f) => f.key))
  let phoneOk = true
  if (stored.phone) {
    try { phoneOk = normalizePhoneLoose(stored.phone, schema.phone_country) === stored.phone } catch { phoneOk = false }
  }
  const official = officialLocatorEnabled()
  let located = true
  if (schema.require_location_for_delivery) {
    const l = stored.location
    const [minLat, minLng, maxLat, maxLng] = schema.bbox
    located = !!l && l.confirmed === true && confirmedLocationSources().includes(l.source) && typeof l.lat === "number" && typeof l.lng === "number" &&
      l.lat >= minLat && l.lat <= maxLat && l.lng >= minLng && l.lng <= maxLng
  }
  const verificationOk = stored.verification !== "verified_official" || official
  const complete = !missing.length && !invalid.length && phoneOk && located && verificationOk
  return { complete, reason: complete ? null : "delivery_address_incomplete", address: stored }
}

/** Which delivery fields a structured address still lacks ("location" when a confirmed point is required). */
export function deliveryReadiness(schema: AddressSchemaT, a: SedraAddress) {
  const missing = schema.fields.filter((f) => f.required_for.includes("delivery") && !clean((a as any)[f.key])).map((f) => f.key as string)
  const l = a.location
  if (schema.require_location_for_delivery && !(l?.confirmed && confirmedLocationSources().includes(l.source))) missing.push("location")
  return { ready_for_delivery: missing.length === 0, missing_for_delivery: missing }
}

/** Whether a branch (stock location) address is complete: the country's "location" fields plus a map point. */
export function locationReadiness(schema: AddressSchemaT, a: SedraAddress) {
  const missing = schema.fields.filter((f) => f.required_for.includes("location") && !clean((a as any)[f.key])).map((f) => f.key as string)
  if (schema.require_location_for_delivery && !(a.location && typeof a.location.lat === "number" && typeof a.location.lng === "number")) missing.push("location")
  return { address_ready: missing.length === 0, address_missing: missing }
}

/** The AddressInput that re-validates a stored structured address (official points are re-resolved, not trusted). */
export function inputOfStored(a: SedraAddress): AddressInputT {
  const l = a.location
  const keep = l && l.confirmed && ["pin", "device_gps", "building_cache"].includes(l.source)
  return {
    country_code: a.country_code, recipient_name: a.recipient_name, phone: a.phone, area: a.area, block: a.block, road: a.road, building: a.building, flat: a.flat, floor: a.floor,
    instructions: a.instructions, address_1: a.address_1, address_2: a.address_2, city: a.city, province: a.province, postal_code: a.postal_code,
    location: keep ? { lat: l!.lat, lng: l!.lng, source: l!.source as any, confirmed: true } : null,
  }
}

/**
 * Adds a delivered building location to the anonymous building cache. Only person-placed confirmed pins inside the
 * country, for a block known to the official index, within the block's plausible distance. The caller decides when
 * (after fulfilment or delivery, once per distinct customer: see contributeFromFulfilledOrder).
 */
export async function contributeBuildingFromOrder(c: C, sa: SedraAddress | null) {
  const l = sa?.location
  if (!sa || !l?.confirmed || !["pin", "device_gps"].includes(l.source) || typeof l.lat !== "number" || typeof l.lng !== "number") return null
  if (!sa.block || !sa.road || !sa.building) return null
  const schema = await schemaFor(c, sa.country_code)
  if (schema.geo_unit !== "block") return null
  const [minLat, minLng, maxLat, maxLng] = schema.bbox
  if (l.lat < minLat || l.lat > maxLat || l.lng < minLng || l.lng > maxLng) return null
  const unit: any = await geoUnit(c, sa.country_code, sa.block)
  if (!unit || unit.inferred || unit.lat == null || unit.lng == null) return null
  if (distanceM(unit.lat, unit.lng, l.lat, l.lng) > schema.max_pin_distance_m + (unit.radius_m ?? 0)) return null
  return upsertBuilding(c, sa.country_code, sa, l.lat, l.lng, BUILDING_SOURCES.orderDelivery)
}
