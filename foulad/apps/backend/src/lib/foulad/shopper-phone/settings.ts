import { z } from "zod"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { FouladError } from "../errors"
import { rootContainer } from "../root-container"
import { customerAuthV2Mode } from "../customer-auth-v2"
import { capSmsSettings, smsCapViolation } from "./sms-cap"
import { isNanpCountry } from "./countries"

/**
 * Platform-admin controls for shopper phone sign-in SMS (ADR 0018). Stored as configuration in
 * foulad_onboarding_setting (key `shopper_phone_sms`, with full revision history) and read FRESH from the database
 * before every send, so turning SMS off or lowering a limit takes effect immediately on every instance.
 *
 * Production SMS needs ALL of: SEDRA_PHONE_PRODUCTION=1 (owner: Blaze and a real-device test done), the server key
 * FIREBASE_AUTH_SERVER_API_KEY, `sms_enabled` here (default false) and daily/monthly limits above zero, with the
 * circuit breaker closed. Shipped default: off.
 *
 * Availability reporting (customer-auth-status.ts, synchronous) reads a per-process snapshot refreshed at most every
 * 30 seconds; until it has loaded once, phone reports as not production (fail closed).
 */
type C = any
export const SETTINGS_KEY = "shopper_phone_sms"
export const BREAKER_KEY = "shopper_phone_breaker"

export const PhoneSmsSettingsSchema = z.object({
  /** Master switch for real SMS (owner approval). Off by default. */
  sms_enabled: z.boolean(),
  /** Spending controls: SMS that Sedra sends per UTC day / UTC month, all countries. 0 stops sending. */
  daily_limit: z.number().int().min(0).max(10_000),
  monthly_limit: z.number().int().min(0).max(300_000),
  /** Per destination number. */
  per_phone_hour: z.number().int().min(1).max(20),
  per_phone_day: z.number().int().min(1).max(50),
  /** Per client IP address, only when Core knows it (signed by the storefront Worker or the MCP gateway). */
  per_ip_hour: z.number().int().min(1).max(200),
  per_ip_day: z.number().int().min(1).max(2_000),
  /**
   * Every request whose client IP Core cannot verify shares ONE bucket (an unsigned Worker or proxy would otherwise
   * put every shopper behind one address, or let one client rotate addresses).
   */
  unattributed_per_hour: z.number().int().min(0).max(200),
  /**
   * Requests from an App Check-attested iOS app without a verified IP: one bucket per App Check app id (App Attest),
   * separate from the unattributed bucket so web junk cannot block the app.
   */
  attested_app_per_hour: z.number().int().min(0).max(1_000),
  /**
   * Server-side reCAPTCHA Enterprise assessments Core requests. Each is billed whatever its verdict, so every one
   * counts and none is given back: per UTC day and month for the platform (the Essentials tier is free up to 10,000 a
   * month per organization, so the monthly cap cannot exceed that), and per source (verified IP, or the shared
   * unattributed bucket), stored in Postgres.
   */
  assessments_per_day: z.number().int().min(0).max(5_000),
  assessments_per_month: z.number().int().min(0).max(10_000),
  assessments_per_ip_hour: z.number().int().min(1).max(200),
  assessments_per_ip_day: z.number().int().min(1).max(2_000),
  assessments_unattributed_per_hour: z.number().int().min(0).max(1_000),
  /**
   * The unattributed bucket's share of `assessments_per_day` (at most half of it), so the rest of the daily cap stays
   * reserved for requests with a verified IP or an App Attest iOS app.
   */
  assessments_unattributed_per_day: z.number().int().min(0).max(2_500),
  /** Minimum reCAPTCHA score (0.0 bot to 1.0 human) for a send. */
  recaptcha_min_score: z.number().min(0).max(1),
  /** Minimum seconds between two codes to the same number. */
  resend_cooldown_s: z.number().int().min(30).max(3_600),
  /** Wrong codes accepted per verification, and per number per day across verifications. */
  verify_attempts: z.number().int().min(1).max(10),
  verify_failures_per_phone_day: z.number().int().min(1).max(50),
  /**
   * Circuit breaker: more than `burst_limit` SMS CONFIRMED by Firebase within a sliding 10 minutes (two 10-minute
   * buckets, weighted) pauses all sending for `breaker_minutes`. Refused or junk requests never count.
   */
  burst_limit: z.number().int().min(1).max(10_000),
  breaker_minutes: z.number().int().min(5).max(7 * 24 * 60),
  /**
   * A number not verified for this many days may have been reassigned by the carrier (recycling checks). 90 days:
   * no GCC regulator publishes a reuse period we could verify; Bahrain's operators cap prepaid validity at 100 days
   * per top-up (2017), so a shorter window errs on the safe side (ADR 0018 section 8).
   */
  recycle_after_days: z.number().int().min(30).max(3_650),
  /** Countries besides the six GCC ones where SMS may be sent (ISO 3166-1 alpha-2). Platform admin only; empty by default. */
  extra_countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(60),
}).strict()
export type PhoneSmsSettings = z.infer<typeof PhoneSmsSettingsSchema>

/** Owner decision 2026-11-30: default 10 SMS a day (Google's free daily allowance, verified in countries.ts). */
export const PHONE_SMS_DEFAULTS: PhoneSmsSettings = {
  sms_enabled: false,
  daily_limit: 10,
  monthly_limit: 300,
  per_phone_hour: 3,
  per_phone_day: 5,
  per_ip_hour: 5,
  per_ip_day: 10,
  unattributed_per_hour: 3,
  attested_app_per_hour: 30,
  assessments_per_day: 300,
  assessments_per_month: 9_000,
  assessments_per_ip_hour: 10,
  assessments_per_ip_day: 30,
  assessments_unattributed_per_hour: 20,
  assessments_unattributed_per_day: 60,
  recaptcha_min_score: 0.5,
  resend_cooldown_s: 60,
  verify_attempts: 5,
  verify_failures_per_phone_day: 10,
  burst_limit: 5,
  breaker_minutes: 60,
  recycle_after_days: 90,
  extra_countries: [],
}

export type Breaker = { open_until: string | null; reason: string | null; opened_at: string | null }
const CLOSED: Breaker = { open_until: null, reason: null, opened_at: null }

const svc = (c: C) => c.resolve(ONBOARDING_MODULE)

async function readKey(c: C, key: string) {
  const [row] = await svc(c).listOnboardingSettings({ key }, { take: 1 })
  return row ?? null
}

/** Fresh from the database (used by every send and by the admin view). Invalid stored values fall back to defaults. */
export async function loadPhoneSmsSettings(c: C): Promise<{ settings: PhoneSmsSettings; breaker: Breaker }> {
  const [s, b] = await Promise.all([readKey(c, SETTINGS_KEY), readKey(c, BREAKER_KEY)])
  const parsed = PhoneSmsSettingsSchema.partial().safeParse(s?.value?.value ?? {})
  const stored = parsed.success ? parsed.data : {}
  // D15 (flag on): the owner's plan is enforced here, on every send: at most 25 SMS a day and 500 a month, whatever the stored
  // values say (sms-cap.ts). Without a stored value the plan limits are the defaults.
  const merged = { ...PHONE_SMS_DEFAULTS, ...stored }
  // The cap applies whenever the switch is not off ("1" or "qa"): SMS spending is platform-wide, so qa mode never loosens it.
  const settings = customerAuthV2Mode() !== "off" ? capSmsSettings(merged, stored) : merged
  // Settings saved before the unattributed share existed take its default (60), which may exceed half of a lowered
  // daily cap. Enforce the bound here too, so sending and later admin saves always see at most half the day.
  settings.assessments_unattributed_per_day = Math.min(settings.assessments_unattributed_per_day, Math.floor(settings.assessments_per_day / 2))
  const breaker = { ...CLOSED, ...(b?.value?.value ?? {}) } as Breaker
  remember(settings, breaker)
  return { settings, breaker }
}

export const breakerOpen = (b: Breaker, now = Date.now()) => !!b.open_until && Date.parse(b.open_until) > now

async function writeKey(c: C, key: string, value: unknown, actor: string, reason: string | null) {
  const s = svc(c)
  const row = await readKey(c, key)
  if (row) await s.updateOnboardingSettings({ id: row.id, value: { value }, updated_by: actor })
  else await s.createOnboardingSettings({ key, value: { value }, updated_by: actor })
  await s.createOnboardingSettingRevisions({ key, value: { value }, previous: { value: row?.value?.value ?? null }, changed_by: actor, reason })
}

/** Platform-admin change (validated, revision recorded). Returns the new settings. */
export async function updatePhoneSmsSettings(c: C, actorId: string, patch: Partial<PhoneSmsSettings>, reason?: string | null) {
  const p = PhoneSmsSettingsSchema.partial().safeParse(patch)
  if (!p.success) throw new FouladError("invalid_input", "Invalid phone SMS settings", z.treeifyError(p.error))
  // Owner condition 2026-12-04: never the US or another +1 (NANP) country, in any mode.
  const nanp = (p.data.extra_countries ?? []).filter(isNanpCountry)
  if (nanp.length) throw new FouladError("invalid_input", "The United States and other +1 (NANP) countries cannot be enabled for phone sign-in", { reason: "phone_country_not_allowed", countries: nanp })
  const { settings } = await loadPhoneSmsSettings(c)
  const next = PhoneSmsSettingsSchema.parse({ ...settings, ...p.data })
  if (customerAuthV2Mode() !== "off") { const v = smsCapViolation(next); if (v) throw new FouladError("invalid_input", v.message, { reason: "sms_cap_exceeded", ...v.details }) }
  if (next.daily_limit > next.monthly_limit) throw new FouladError("invalid_input", "The daily limit cannot exceed the monthly limit", { reason: "daily_above_monthly" })
  if (next.assessments_per_day > next.assessments_per_month) throw new FouladError("invalid_input", "The daily assessment cap cannot exceed the monthly one", { reason: "daily_above_monthly" })
  if (next.assessments_unattributed_per_day * 2 > next.assessments_per_day) throw new FouladError("invalid_input", "Requests without a verified IP may use at most half of the daily assessment cap", { reason: "unattributed_share_too_large" })
  await writeKey(c, SETTINGS_KEY, next, actorId, reason ?? null)
  return (await loadPhoneSmsSettings(c)).settings
}

export async function openBreaker(c: C, minutes: number, reason: string) {
  const now = Date.now()
  await writeKey(c, BREAKER_KEY, { open_until: new Date(now + minutes * 60_000).toISOString(), reason, opened_at: new Date(now).toISOString() }, "system", reason)
  await loadPhoneSmsSettings(c)
}

export async function closeBreaker(c: C, actorId: string, reason?: string | null) {
  await writeKey(c, BREAKER_KEY, CLOSED, actorId, reason ?? "closed by platform admin")
  await loadPhoneSmsSettings(c)
}

export async function settingsHistory(c: C, limit = 20) {
  const rows = await svc(c).listOnboardingSettingRevisions({ key: [SETTINGS_KEY, BREAKER_KEY] }, { take: Math.min(limit, 100), order: { created_at: "DESC" } })
  return rows.map((r: any) => ({ key: r.key, value: r.value?.value, previous: r.previous?.value, changed_by: r.changed_by, reason: r.reason, changed_at: r.created_at }))
}

/* ---------------------------------------------------------------- per-process snapshot for synchronous readers */

export type PhoneSmsSnapshot = { loaded_at: number; sms_enabled: boolean; daily_limit: number; monthly_limit: number; breaker_open_until: string | null }
let snapshot: PhoneSmsSnapshot | null = null
let refreshing: Promise<unknown> | null = null
let containerForRefresh: C | null = null
const STALE_MS = 30_000

function remember(s: PhoneSmsSettings, b: Breaker) {
  snapshot = { loaded_at: Date.now(), sms_enabled: s.sms_enabled, daily_limit: s.daily_limit, monthly_limit: s.monthly_limit, breaker_open_until: b.open_until }
}

/** Remembers a container for background refreshes (set by the phone and providers routes). */
export function usePhoneSettingsContainer(c: C) { if (c && !containerForRefresh) containerForRefresh = c }

/** Refreshes the snapshot when older than 30 s (awaited by the routes that report availability). */
export async function refreshPhoneSmsSnapshot(c: C) {
  usePhoneSettingsContainer(c)
  if (snapshot && Date.now() - snapshot.loaded_at < STALE_MS) return
  try { await loadPhoneSmsSettings(c) } catch { /* keep the previous snapshot; null stays "not production" */ }
  // The public-key lockdown proof (key-probe.ts), refreshed at most hourly; loaded lazily (no import cycle).
  await require("./key-probe").ensureKeyLockdown().catch(() => undefined)
}

/**
 * Synchronous view; a stale snapshot triggers a background refresh on ANY instance (with the container of a phone
 * route, or else the application container every request sets). Null until loaded once (fail closed).
 */
export function phoneSmsSnapshot(): PhoneSmsSnapshot | null {
  if ((!snapshot || Date.now() - snapshot.loaded_at > STALE_MS) && !refreshing) {
    let c = containerForRefresh
    if (!c) { try { c = rootContainer() } catch { c = null } }
    if (c) refreshing = loadPhoneSmsSettings(c).catch(() => undefined).finally(() => { refreshing = null })
  }
  return snapshot
}

/** Admin activation part of production readiness (the env part is in customer-auth-status.ts). */
export function smsActivated(s: PhoneSmsSnapshot | null, now = Date.now()) {
  return !!s && s.sms_enabled && s.daily_limit > 0 && s.monthly_limit > 0 && !(s.breaker_open_until && Date.parse(s.breaker_open_until) > now)
}

/** Tests only. */
export function setPhoneSmsSnapshotForTests(s: Partial<PhoneSmsSnapshot> | null) {
  snapshot = s ? { loaded_at: Date.now(), sms_enabled: false, daily_limit: 10, monthly_limit: 300, breaker_open_until: null, ...s } : null
}
