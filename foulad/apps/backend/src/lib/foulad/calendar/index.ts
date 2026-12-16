import { z } from "zod"
import dataset from "./events.v1.json"
import { COMMERCE_CALENDAR_MODULE } from "../../../modules/commerce-calendar"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FouladError } from "../errors"
import { addDays, isValidTimeZone, localDate, weekdayOf, zonedToUtc } from "../booking/time"

/**
 * Commerce Calendar (D5): a GCC-first dataset of commercial, national and religious events, their dated occurrences
 * per country, a business's own events and its preferences. Everything here is deterministic and local: Hijri dates
 * come from ICU's Umm al-Qura calendar (Intl), never from an external API, and stay tentative until a platform
 * administrator confirms them.
 */
type C = any

export const GCC = ["BH", "SA", "AE", "KW", "QA", "OM"] as const
export type Country = (typeof GCC)[number]
export const COUNTRY_TZ: Record<Country, string> = { BH: "Asia/Bahrain", SA: "Asia/Riyadh", AE: "Asia/Dubai", KW: "Asia/Kuwait", QA: "Asia/Qatar", OM: "Asia/Muscat" }
const TZ_COUNTRY: Record<string, Country> = Object.fromEntries(Object.entries(COUNTRY_TZ).map(([c, tz]) => [tz, c as Country]))
/** How far ahead occurrences are kept. */
export const HORIZON_MONTHS = 18
const DAY = /^\d{4}-\d{2}-\d{2}$/

const L = z.object({ en: z.string().min(1).max(80), ar: z.string().min(1).max(80) }).strict()
const Duration = z.number().int().min(1).max(31)
export const Recurrence = z.discriminatedUnion("type", [
  z.object({ type: z.literal("gregorian_fixed"), month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31), duration_days: Duration.default(1) }).strict(),
  z.object({ type: z.literal("nth_weekday"), month: z.number().int().min(1).max(12), weekday: z.number().int().min(0).max(6), n: z.number().int().min(1).max(5), offset_days: z.number().int().min(-7).max(7).default(0), duration_days: Duration.default(1) }).strict(),
  z.object({ type: z.literal("hijri"), month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(30), duration_days: Duration.optional(), until: z.object({ month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(30) }).strict().optional() }).strict(),
  z.object({ type: z.literal("once"), starts_on: z.string().regex(DAY), ends_on: z.string().regex(DAY) }).strict(),
])
export type RecurrenceT = z.infer<typeof Recurrence>
export const DatasetEvent = z.object({
  key: z.string().regex(/^[a-z0-9_]{2,60}$/), kind: z.enum(["national_day", "religious", "commercial", "seasonal", "business"]), name: L,
  countries: z.array(z.enum(GCC)).min(1), industries: z.array(z.string().max(40)), recurrence: Recurrence, tier: z.number().int().min(1).max(3),
  lead_days: z.number().int().min(1).max(90), suggested_packs: z.array(z.string().regex(/^[a-z0-9-]+@\d+$/)), tentative: z.boolean(),
}).strict()
export const Dataset = z.object({ dataset_version: z.number().int().min(1), notes: z.string().optional(), events: z.array(DatasetEvent) }).strict()

/** The bundled dataset, validated at load (a broken dataset fails the build's unit tests and the boot). */
export const DATASET = Dataset.parse(dataset)

/* ------------------------------------------------------------------ dates */

const pad = (n: number) => String(n).padStart(2, "0")
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`
const HIJRI = new Intl.DateTimeFormat("en-u-ca-islamic-umalqura-nu-latn", { timeZone: "UTC", year: "numeric", month: "numeric", day: "numeric" })
/** Hijri (Umm al-Qura) date of a Gregorian day. */
export function hijriOf(day: string) {
  const p = Object.fromEntries(HIJRI.formatToParts(new Date(`${day}T12:00:00Z`)).map((x) => [x.type, x.value]))
  return { year: Number(String(p.year).replace(/\D/g, "")), month: Number(p.month), day: Number(p.day) }
}
/** Gregorian days (YYYY-MM-DD) in a Gregorian year whose Hijri date is month/day (zero, one or two of them). */
export function gregorianDaysForHijri(year: number, month: number, day: number): string[] {
  const out: string[] = []
  for (let d = `${year}-01-01`; d.startsWith(String(year)); d = addDays(d, 1)) {
    const h = hijriOf(d)
    if (h.month === month && h.day === day) out.push(d)
  }
  return out
}
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()

/** The occurrences (start/end days, inclusive) of a recurrence that start in a Gregorian year. */
export function occurrencesIn(r: RecurrenceT, year: number): { starts_on: string; ends_on: string }[] {
  if (r.type === "once") return r.starts_on.startsWith(String(year)) ? [{ starts_on: r.starts_on, ends_on: r.ends_on }] : []
  if (r.type === "gregorian_fixed") {
    if (r.day > daysInMonth(year, r.month)) return []
    const s = ymd(year, r.month, r.day)
    return [{ starts_on: s, ends_on: addDays(s, r.duration_days - 1) }]
  }
  if (r.type === "nth_weekday") {
    const first = ymd(year, r.month, 1)
    const delta = (r.weekday - weekdayOf(first) + 7) % 7
    const nth = addDays(first, delta + 7 * (r.n - 1))
    if (Number(nth.slice(5, 7)) !== r.month) return []
    const s = addDays(nth, r.offset_days)
    return [{ starts_on: s, ends_on: addDays(s, r.duration_days - 1) }]
  }
  return gregorianDaysForHijri(year, r.month, r.day).map((s) => {
    if (r.until) {
      // The day before the first `until` date after the start (for example the last day of Ramadan).
      let e = addDays(s, 1)
      for (let i = 0; i < 400; i++, e = addDays(e, 1)) { const h = hijriOf(e); if (h.month === r.until.month && h.day === r.until.day) break }
      return { starts_on: s, ends_on: addDays(e, -1) }
    }
    return { starts_on: s, ends_on: addDays(s, (r.duration_days ?? 1) - 1) }
  })
}

/** The campaign window of an occurrence: from the first day 00:00 to the day after the last day 00:00, local time. */
export function windowOf(o: { starts_on: string; ends_on: string; timezone: string }) {
  return { starts_at: zonedToUtc(o.starts_on, "00:00", o.timezone), ends_at: zonedToUtc(addDays(o.ends_on, 1), "00:00", o.timezone), timezone: o.timezone }
}

/** The business's country: settings.country when set, else from its timezone, else Bahrain. */
export function countryOfTenant(t: any): Country {
  const s = String(t?.settings?.country ?? "").toUpperCase()
  if ((GCC as readonly string[]).includes(s)) return s as Country
  return TZ_COUNTRY[t?.timezone] ?? "BH"
}

/* ------------------------------------------------------------------ sync */

const svcOf = (c: C) => c.resolve(COMMERCE_CALENDAR_MODULE)
/** Another sync (the job on another worker, the seed script) inserted the same row first: that row is kept. */
const isDuplicate = (e: any) => e?.type === "duplicate_error" || e?.code === "23505" || /already exists/i.test(String(e?.message ?? ""))
async function createOnce(fn: () => Promise<unknown>) {
  try { await fn(); return 1 } catch (e) { if (isDuplicate(e)) return 0; throw e }
}
const confidenceOf = (r: RecurrenceT, tentative: boolean) => (r.type === "hijri" ? "computed" : tentative ? "approximate" : r.type === "nth_weekday" ? "rule" : "fixed")

/**
 * Brings Sedra's dataset rows and their occurrences up to date: from the start of the current year to HORIZON_MONTHS
 * ahead. Idempotent and additive: existing occurrences keep their id (campaigns reference it); a confirmed or
 * cancelled occurrence is never changed; a tentative one is only re-dated if the computation changed.
 */
export async function syncCalendar(c: C, now = new Date()) {
  const svc = svcOf(c)
  const existing = await svc.listCalendarEvents({ tenant_id: null }, { take: 1000 })
  const byKey = new Map(existing.map((e: any) => [e.key, e]))
  let events = 0
  for (const e of DATASET.events) {
    const row = { key: e.key, source: "dataset", dataset_version: DATASET.dataset_version, kind: e.kind, name: e.name, countries: e.countries, industries: e.industries, recurrence: e.recurrence, tier: e.tier, lead_days: e.lead_days, suggested_packs: e.suggested_packs, tentative: e.tentative }
    const cur: any = byKey.get(e.key)
    if (!cur) events += await createOnce(() => svc.createCalendarEvents({ ...row, tenant_id: null }))
    else if (cur.dataset_version !== DATASET.dataset_version) { await svc.updateCalendarEvents({ id: cur.id, ...row }); events++ }
  }
  const occurrences = await syncOccurrences(c, DATASET.events.map((e) => ({ ...e, tenant_id: null })), now)
  return { dataset_version: DATASET.dataset_version, events_written: events, ...occurrences }
}

/** Writes the occurrences of the given events (Sedra's or one business's) for the horizon. */
export async function syncOccurrences(c: C, events: Array<{ key: string; countries: string[]; recurrence: any; tentative: boolean; tenant_id: string | null; timezone?: string }>, now = new Date()) {
  const svc = svcOf(c)
  const y0 = now.getUTCFullYear()
  const last = localDate(new Date(now.getTime() + HORIZON_MONTHS * 31 * 86400_000), "UTC")
  const years = Array.from({ length: Number(last.slice(0, 4)) - y0 + 1 }, (_, i) => y0 + i)
  let created = 0, updated = 0
  for (const e of events) {
    const r = Recurrence.parse(e.recurrence)
    const rows = await svc.listCalendarOccurrences({ tenant_id: e.tenant_id, event_key: e.key, year: years }, { take: 1000 })
    const have = new Map(rows.map((o: any) => [`${o.country}:${o.year}`, o]))
    for (const country of e.countries) {
      const timezone = e.timezone ?? COUNTRY_TZ[country as Country] ?? "Asia/Bahrain"
      for (const year of years) {
        // A Hijri event can fall twice in one Gregorian year; the first one is kept (the next has its own year).
        const [d] = occurrencesIn(r, year)
        if (!d || d.starts_on > last) continue
        const status = r.type === "hijri" || e.tentative ? "tentative" : "confirmed"
        const cur: any = have.get(`${country}:${year}`)
        if (!cur) created += await createOnce(() => svc.createCalendarOccurrences({ tenant_id: e.tenant_id, event_key: e.key, country, year, ...d, timezone, status, confidence: e.tenant_id ? "merchant" : confidenceOf(r, e.tentative) }))
        else if (cur.status === "tentative" && !cur.confirmed_at && (cur.starts_on !== d.starts_on || cur.ends_on !== d.ends_on)) { await svc.updateCalendarOccurrences({ id: cur.id, ...d }); updated++ }
      }
    }
  }
  return { occurrences_created: created, occurrences_updated: updated }
}

/* ------------------------------------------------------------------ preferences */

export const PreferencesInput = z.object({
  countries: z.array(z.enum(GCC)).min(1).max(6).optional(),
  hidden_event_keys: z.array(z.string().max(60)).max(100).optional(),
  lead_days: z.number().int().min(1).max(90).nullable().optional(),
  max_discount_pct: z.number().int().min(0).max(90).nullable().optional(),
}).strict()

/** The business's preferences, with defaults when it never set any: its own country first, then the rest of the GCC. */
export async function preferencesOf(c: C, tenantId: string) {
  const [p] = await svcOf(c).listCalendarPreferences({ tenant_id: tenantId }, { take: 1 })
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const home = countryOfTenant(t)
  const def = [home, ...GCC.filter((x) => x !== home)]
  return {
    countries: (p?.countries as string[]) ?? def, hidden_event_keys: (p?.hidden_event_keys as string[]) ?? [], lead_days: p?.lead_days ?? null,
    max_discount_pct: p?.max_discount_pct ?? null, home_country: home, timezone: isValidTimeZone(t.timezone) ? t.timezone : COUNTRY_TZ[home], is_default: !p,
  }
}

export async function setPreferences(c: C, tenantId: string, input: z.infer<typeof PreferencesInput>, by: string) {
  const svc = svcOf(c)
  const cur = await preferencesOf(c, tenantId)
  const next = { countries: input.countries ?? cur.countries, hidden_event_keys: [...new Set(input.hidden_event_keys ?? cur.hidden_event_keys)], lead_days: input.lead_days === undefined ? cur.lead_days : input.lead_days, max_discount_pct: input.max_discount_pct === undefined ? cur.max_discount_pct : input.max_discount_pct, updated_by: by }
  const [p] = await svc.listCalendarPreferences({ tenant_id: tenantId }, { take: 1 })
  if (p) await svc.updateCalendarPreferences({ id: p.id, ...next })
  else await svc.createCalendarPreferences({ tenant_id: tenantId, ...next })
  return preferencesOf(c, tenantId)
}

/* ------------------------------------------------------------------ merchant events */

export const MerchantEventInput = z.object({
  key: z.string().regex(/^[a-z0-9_]{2,40}$/).optional(),
  name: z.object({ en: z.string().max(80).optional(), ar: z.string().max(80).optional() }).strict().refine((n) => !!(n.en || n.ar), "Give a name in English or Arabic"),
  recurrence: z.discriminatedUnion("type", [
    z.object({ type: z.literal("gregorian_fixed"), month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31), duration_days: Duration.default(1) }).strict(),
    z.object({ type: z.literal("once"), starts_on: z.string().regex(DAY), ends_on: z.string().regex(DAY) }).strict(),
  ]),
  lead_days: z.number().int().min(1).max(90).default(21),
}).strict()

const MERCHANT_EVENTS_MAX = 50

/** A business's own event (a sale, an anniversary, a local market day). Visible only to that business. */
export async function createMerchantEvent(c: C, tenantId: string, input: z.infer<typeof MerchantEventInput>, now = new Date()) {
  const svc = svcOf(c)
  const r = input.recurrence
  if (r.type === "once" && (r.ends_on < r.starts_on || addDays(r.starts_on, 30) < r.ends_on)) throw new FouladError("invalid_input", "An event ends on or after its first day and lasts at most 31 days", { reason: "invalid_event_dates" })
  const mine = await svc.listCalendarEvents({ tenant_id: tenantId }, { take: MERCHANT_EVENTS_MAX + 1 })
  if (mine.length >= MERCHANT_EVENTS_MAX) throw new FouladError("conflict", `A business can keep up to ${MERCHANT_EVENTS_MAX} of its own events`, { reason: "limit_reached", limit: MERCHANT_EVENTS_MAX })
  const key = `m_${input.key ?? Math.random().toString(36).slice(2, 10)}`
  if (mine.some((e: any) => e.key === key)) throw new FouladError("conflict", "An event with this key already exists", { reason: "duplicate_key" })
  const prefs = await preferencesOf(c, tenantId)
  const ev = await svc.createCalendarEvents({ tenant_id: tenantId, key, source: "merchant", dataset_version: 0, kind: "business", name: input.name, countries: [prefs.home_country], industries: [], recurrence: r, tier: 2, lead_days: input.lead_days, suggested_packs: [], tentative: false })
  await syncOccurrences(c, [{ key, countries: [prefs.home_country], recurrence: r, tentative: false, tenant_id: tenantId, timezone: prefs.timezone }], now)
  return ev
}

export async function deleteMerchantEvent(c: C, tenantId: string, id: string) {
  const svc = svcOf(c)
  const [ev] = await svc.listCalendarEvents({ id, tenant_id: tenantId }, { take: 1 })
  if (!ev) throw new FouladError("not_found", "Event not found")
  const occ = await svc.listCalendarOccurrences({ tenant_id: tenantId, event_key: ev.key }, { take: 1000 })
  if (occ.length) await svc.softDeleteCalendarOccurrences(occ.map((o: any) => o.id))
  await svc.softDeleteCalendarEvents([ev.id])
  return { id: ev.id, deleted: true }
}

/* ------------------------------------------------------------------ upcoming */

export type UpcomingItem = {
  occurrence_id: string | null
  /** The business's own event row id (what calendar.events.create returns and calendar.events.delete accepts); null for Sedra events and the anniversary. */
  event_id: string | null
  event_key: string; source: "dataset" | "merchant" | "business"; kind: string; name: { en?: string; ar?: string }
  country: string; starts_on: string; ends_on: string; timezone: string; starts_at: string; ends_at: string
  status: "confirmed" | "tentative" | "cancelled"; confidence: string; tier: number; lead_days: number; days_until: number; in_lead_window: boolean; suggested_packs: string[]
}

/** The business's anniversary (from when it joined Sedra): computed, not stored. */
function anniversaryOf(t: any, from: string, to: string, tz: string, country: string): UpcomingItem[] {
  const joined = t?.created_at ? localDate(new Date(t.created_at), tz) : null
  if (!joined) return []
  const out: UpcomingItem[] = []
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    const md = joined.slice(5)
    const d = md === "02-29" && daysInMonth(y, 2) < 29 ? `${y}-02-28` : `${y}-${md}`
    if (y <= Number(joined.slice(0, 4)) || d < from || d > to) continue
    const w = windowOf({ starts_on: d, ends_on: d, timezone: tz })
    out.push({ occurrence_id: null, event_id: null, event_key: "business_anniversary", source: "business", kind: "business", name: { en: `${y - Number(joined.slice(0, 4))} years on Sedra`, ar: `${y - Number(joined.slice(0, 4))} سنوات على سيدرا` }, country, starts_on: d, ends_on: d, timezone: tz, starts_at: w.starts_at.toISOString(), ends_at: w.ends_at.toISOString(), status: "confirmed", confidence: "fixed", tier: 3, lead_days: 21, days_until: 0, in_lead_window: false, suggested_packs: [] })
  }
  return out
}

/**
 * Upcoming events for a business between two days (default: today to 120 days ahead), in its preferred countries
 * (or one country), without hidden events, sorted by date. Industry-specific events appear only for businesses of
 * that industry (or with no industry set). Reads only.
 */
export async function upcoming(c: C, tenantId: string, q: { from?: string; to?: string; country?: string }, now = new Date()) {
  const prefs = await preferencesOf(c, tenantId)
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const today = localDate(now, prefs.timezone)
  const from = q.from ?? today
  const to = q.to ?? addDays(from, 120)
  if (to < from || addDays(from, 550) < to) throw new FouladError("invalid_input", "Choose a period of at most 18 months", { reason: "invalid_period" })
  const countries = q.country ? [q.country.toUpperCase()] : prefs.countries
  const svc = svcOf(c)
  const events = [...(await svc.listCalendarEvents({ tenant_id: null }, { take: 1000 })), ...(await svc.listCalendarEvents({ tenant_id: tenantId }, { take: 1000 }))]
  const evByKey = new Map(events.map((e: any) => [`${e.tenant_id ?? ""}:${e.key}`, e]))
  const occ = [
    ...(await svc.listCalendarOccurrences({ tenant_id: null, country: countries, ends_on: { $gte: from }, starts_on: { $lte: to } }, { take: 2000 })),
    ...(await svc.listCalendarOccurrences({ tenant_id: tenantId, ends_on: { $gte: from }, starts_on: { $lte: to } }, { take: 500 })),
  ]
  const hidden = new Set(prefs.hidden_event_keys)
  const industry = String(t.industry ?? "").toLowerCase()
  const items: UpcomingItem[] = []
  for (const o of occ) {
    const e: any = evByKey.get(`${o.tenant_id ?? ""}:${o.event_key}`)
    if (!e || hidden.has(o.event_key)) continue
    const inds = (e.industries as string[]) ?? []
    if (industry && inds.length && !inds.some((x) => industry.includes(x))) continue
    const w = windowOf(o)
    const lead = prefs.lead_days ?? e.lead_days
    const days = Math.round((Date.parse(`${o.starts_on}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400_000)
    items.push({ occurrence_id: o.id, event_id: e.source === "merchant" && e.tenant_id === tenantId ? e.id : null, event_key: o.event_key, source: e.source, kind: e.kind, name: e.name, country: o.country, starts_on: o.starts_on, ends_on: o.ends_on, timezone: o.timezone, starts_at: w.starts_at.toISOString(), ends_at: w.ends_at.toISOString(), status: o.status, confidence: o.confidence, tier: e.tier, lead_days: lead, days_until: days, in_lead_window: days >= 0 && days <= lead, suggested_packs: e.suggested_packs ?? [] })
  }
  if (!hidden.has("business_anniversary")) for (const a of anniversaryOf(t, from, to, prefs.timezone, prefs.home_country)) {
    a.days_until = Math.round((Date.parse(`${a.starts_on}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400_000)
    a.in_lead_window = a.days_until >= 0 && a.days_until <= (prefs.lead_days ?? a.lead_days)
    items.push(a)
  }
  items.sort((a, b) => (a.starts_on === b.starts_on ? a.tier - b.tier || a.country.localeCompare(b.country) : a.starts_on < b.starts_on ? -1 : 1))
  return { from, to, countries, timezone: prefs.timezone, dataset_version: DATASET.dataset_version, items }
}

/** An occurrence the business may use: Sedra's, or its own. Another business's occurrence reads as not found. */
export async function occurrenceFor(c: C, tenantId: string, id: string) {
  const [o] = await svcOf(c).listCalendarOccurrences({ id }, { take: 1 })
  if (!o || (o.tenant_id && o.tenant_id !== tenantId)) throw new FouladError("not_found", "Calendar occurrence not found")
  return o
}

/* ------------------------------------------------------------------ confirmation (platform administrators) */

export const ConfirmInput = z.object({ starts_on: z.string().regex(DAY), ends_on: z.string().regex(DAY), status: z.enum(["confirmed", "cancelled"]).default("confirmed") }).strict()

/**
 * A platform administrator confirms (or cancels) a Sedra occurrence, possibly with corrected dates. Returns whether the
 * dates changed; the caller sends linked campaigns back to draft (nothing shifts on its own).
 */
export async function confirmOccurrence(c: C, id: string, input: z.infer<typeof ConfirmInput>, adminId: string) {
  const svc = svcOf(c)
  const [o] = await svc.listCalendarOccurrences({ id, tenant_id: null }, { take: 1 })
  if (!o) throw new FouladError("not_found", "Calendar occurrence not found")
  if (input.ends_on < input.starts_on || addDays(input.starts_on, 40) < input.ends_on) throw new FouladError("invalid_input", "Invalid dates", { reason: "invalid_event_dates" })
  const changed = o.starts_on !== input.starts_on || o.ends_on !== input.ends_on || input.status === "cancelled"
  const updated = await svc.updateCalendarOccurrences({ id: o.id, starts_on: input.starts_on, ends_on: input.ends_on, status: input.status, confirmed_by: adminId, confirmed_at: new Date() })
  return { occurrence: updated, previous: { starts_on: o.starts_on, ends_on: o.ends_on, status: o.status }, changed }
}
