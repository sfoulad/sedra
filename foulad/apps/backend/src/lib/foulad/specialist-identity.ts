import crypto from "crypto"
import { BUSINESS_MEMORY_MODULE } from "../../modules/business-memory"

/**
 * Specialist identity and name personalisation (Build 13; Living Workforce decisions D7, D10, D14).
 *
 * Carved out of the Living Office (PR #45) and shared with it: the six permanent specialist keys, their default
 * personal names and role labels, default looks, the personalisation options, and the per-business overrides stored
 * in the workspace settings `office` JSON (`foulad_business_workspace_settings.office`).
 *
 * Not AI: no model, no credits, no plan or entitlement gate; available on every plan. Renaming never changes a key,
 * a role, skills, permissions or assignment history.
 */
export type SpecialistKey = "manager" | "sales" | "marketing" | "finance" | "inventory" | "support"
export type Localized = { en: string; ar: string }
export type Appearance = { skin?: number; hair?: number; shirt?: number; hair_style?: string; accessory?: string }

export type SpecialistDefault = { key: SpecialistKey; default_name: Localized; role: Localized; default_appearance: string }

/**
 * Defaults (POLICY §2b and the Build 13 merchant information architecture; #47 D7, D10, D15: Arabic names and short
 * role titles approved by the owner). Permanent defaults per owner decision 2026-12-02: Khalid Business Operations
 * Manager (manager), Sara Sales (sales), Zain Finance (finance), Ali Operations & Inventory (inventory), Maryam
 * Customer Support (support), Noor Marketing (marketing). Personal names are customisable per business; role titles
 * are standardised and localised and never merchant-editable. Routing and storage use the key, never a name.
 */
export const SPECIALIST_DEFAULTS: SpecialistDefault[] = [
  { key: "manager", default_name: { en: "Khalid", ar: "خالد" }, role: { en: "Business Operations Manager", ar: "مدير العمليات" }, default_appearance: "look:v1:2,0,ghutra,7,none" },
  { key: "sales", default_name: { en: "Sara", ar: "سارة" }, role: { en: "Sales", ar: "المبيعات" }, default_appearance: "look:v1:0,1,hijab,2,none" },
  { key: "finance", default_name: { en: "Zain", ar: "زين" }, role: { en: "Finance", ar: "المالية" }, default_appearance: "look:v1:2,0,short,4,glasses" },
  { key: "inventory", default_name: { en: "Ali", ar: "علي" }, role: { en: "Operations & Inventory", ar: "العمليات والمخزون" }, default_appearance: "look:v1:4,3,short,3,none" },
  { key: "marketing", default_name: { en: "Noor", ar: "نور" }, role: { en: "Marketing", ar: "التسويق" }, default_appearance: "look:v1:3,2,hijab,5,none" },
  { key: "support", default_name: { en: "Maryam", ar: "مريم" }, role: { en: "Customer Support", ar: "دعم العملاء" }, default_appearance: "look:v1:1,4,long,6,headset" },
]
export const SPECIALIST_KEYS = SPECIALIST_DEFAULTS.map((s) => s.key) as [SpecialistKey, ...SpecialistKey[]]

/**
 * Availability (owner decision 2026-12-02). Every specialist is reachable 24/7. Only the manager's VISUAL office
 * presence follows the business's configured working hours; every other specialist is always shown as available.
 * No artificial breaks, no random office activity, no "working" indicator that is not backed by a real run.
 */
export type Availability = { reachable: "24/7"; visual_presence: "business_hours" | "always" }
export const availabilityOf = (key: SpecialistKey): Availability => ({ reachable: "24/7", visual_presence: key === "manager" ? "business_hours" : "always" })

/**
 * Visual office presence. `withinWorkingHours` is whether the business is inside its configured working hours now
 * (null when none are configured: always present, never guessed). Core has no structured business working-hours
 * setting yet (free-text profile `opening_hours` is never parsed; booking location schedules are service
 * availability, not business hours), so callers pass null until the setting ships in Build 17. Only the manager can be "out_of_hours"; that is a
 * presentation state, the manager still answers and works around the clock.
 */
export function visualPresence(key: SpecialistKey, withinWorkingHours: boolean | null): "in_office" | "out_of_hours" {
  return availabilityOf(key).visual_presence === "business_hours" && withinWorkingHours === false ? "out_of_hours" : "in_office"
}

/** Personalisation options (Sedra-Apple's fixed lists). */
export const PERSONALISATION = {
  skin: { min: 0, max: 5 }, hair: { min: 0, max: 5 }, shirt: { min: 0, max: 9 },
  hair_style: ["short", "long", "bald", "ghutra", "hijab"] as const,
  accessory: ["none", "glasses", "headset"] as const,
  display_name: { min: 1, max: 24 },
}

/** Control and invisible formatting characters are never allowed in a display name. */
export const UNSAFE_NAME = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029]", "u") // from a string: transpilers can mangle U+2028/2029 in literals

/** Invisible "filler" characters that render as blank: Hangul fillers, halfwidth Hangul filler, Braille blank. */
export const FILLERS = new RegExp("[\\u3164\\u115F\\u1160\\uFFA0\\u2800]", "u")
export const NAME_LIMITS = { min_graphemes: 1, max_graphemes: 24, max_code_points: 64, max_marks_per_grapheme: 3 }
// Intl.Segmenter (Node 16+) is not in this project's TypeScript lib target.
const segmenter = new (Intl as any).Segmenter("und", { granularity: "grapheme" })
const HAS_LETTER_OR_NUMBER = new RegExp("[\\p{L}\\p{N}]", "u")
const MARK = new RegExp("\\p{M}", "gu")

/**
 * Validates a merchant display name and returns it normalised (NFC, trimmed), or the reason it is refused.
 * Rules (shared with the apps):
 * - well-formed Unicode (no lone surrogates);
 * - NFC normalised, trimmed;
 * - 1-24 user-perceived characters (grapheme clusters, as iOS counts them) and at most 64 code points;
 * - no control, format (incl. bidi controls, zero-width characters) or line/paragraph separator characters;
 * - no invisible fillers (U+3164, U+115F, U+1160, U+FFA0, U+2800);
 * - at least one letter or number;
 * - at most 3 combining marks on one character (fully vowel-marked Arabic passes; "Zalgo" text does not).
 */
export function checkDisplayName(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || !(raw as any).isWellFormed()) return { ok: false, reason: "malformed" }
  const v = raw.normalize("NFC").trim()
  const graphemes: string[] = [...segmenter.segment(v)].map((g: any) => g.segment)
  if (graphemes.length < NAME_LIMITS.min_graphemes) return { ok: false, reason: "too_short" }
  if (graphemes.length > NAME_LIMITS.max_graphemes) return { ok: false, reason: "too_long" }
  if ([...v].length > NAME_LIMITS.max_code_points) return { ok: false, reason: "too_long" }
  if (UNSAFE_NAME.test(v)) return { ok: false, reason: "control_or_format_character" }
  if (FILLERS.test(v)) return { ok: false, reason: "invisible_character" }
  if (!HAS_LETTER_OR_NUMBER.test(v)) return { ok: false, reason: "no_letter_or_number" }
  if (graphemes.some((g) => (g.match(MARK)?.length ?? 0) > NAME_LIMITS.max_marks_per_grapheme)) return { ok: false, reason: "too_many_marks" }
  return { ok: true, value: v }
}

/** Stable per business and key, independent of renames: `spc_` + 26 chars of base32(sha256(tenant:key)). */
export function specialistId(tenantId: string, key: string) {
  const h = crypto.createHash("sha256").update(`${tenantId}:${key}`).digest()
  const A = "abcdefghijklmnopqrstuvwxyz234567"
  let bits = 0, value = 0, out = ""
  for (const byte of h) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5 && out.length < 26) { out += A[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  return `spc_${out}`
}

export type OfficeSettings = { specialists?: Record<string, { display_name?: string | null; palette?: Appearance | null }>; seasonal_decorations?: boolean; revision?: number }

export type Identity = {
  key: SpecialistKey
  specialist_id: string
  role: Localized
  default_name: Localized
  display_name: string | null
  name: { resolved: string; en: string; ar: string }
  palette: Appearance | null
  default_appearance: string
  customised: boolean
  /** Additive (2026-12-02): reachability and visual presence rule; never merchant-editable. */
  availability: Availability
}

/** The identity of one specialist from the business's stored overrides (pure). */
export function identityOf(tenantId: string, d: SpecialistDefault, office: OfficeSettings | null | undefined, lang: "en" | "ar" = "en"): Identity {
  const o = office?.specialists?.[d.key] ?? {}
  const display = typeof o.display_name === "string" && o.display_name.trim() ? o.display_name : null
  const name = { en: display ?? d.default_name.en, ar: display ?? d.default_name.ar }
  const palette = o.palette && typeof o.palette === "object" ? o.palette : null
  return {
    key: d.key, specialist_id: specialistId(tenantId, d.key), role: d.role, default_name: d.default_name, display_name: display,
    name: { resolved: name[lang], ...name }, palette, default_appearance: d.default_appearance, customised: !!display || !!palette,
    availability: availabilityOf(d.key),
  }
}

export async function officeSettingsOf(container: any, tenantId: string): Promise<{ row: any | null; office: OfficeSettings }> {
  const [row] = await container.resolve(BUSINESS_MEMORY_MODULE).listWorkspaceSettings({ tenant_id: tenantId }, { take: 1 })
  return { row: row ?? null, office: (row?.office as OfficeSettings) ?? {} }
}

/** Every specialist's identity for a business, in the request language. Use wherever a specialist name is shown. */
export async function identitiesFor(container: any, tenantId: string, lang: "en" | "ar" = "en"): Promise<Identity[]> {
  const { office } = await officeSettingsOf(container, tenantId)
  return SPECIALIST_DEFAULTS.map((d) => identityOf(tenantId, d, office, lang))
}

/** One specialist's identity (null for an unknown key). */
export async function specialistIdentity(container: any, tenantId: string, key: string, lang: "en" | "ar" = "en"): Promise<Identity | null> {
  const d = SPECIALIST_DEFAULTS.find((x) => x.key === key)
  if (!d) return null
  const { office } = await officeSettingsOf(container, tenantId)
  return identityOf(tenantId, d, office, lang)
}
