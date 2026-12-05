import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { configuredTestNumber, supportedPhoneCountries, SMS_FREE_PER_DAY_NOTE, SMS_PRICES_CHECKED_AT, SMS_PRICES_SOURCE } from "./countries"
import { counters, utcDay, utcMonth } from "./counters"
import { burstEstimate, currentPhoneMode } from "./flow"
import { serverKeyConfigured } from "./identity-toolkit"
import { closeBreaker, settingsHistory, updatePhoneSmsSettings, type PhoneSmsSettings } from "./settings"
import { ensureKeyLockdown } from "./key-probe"
import { smsPlanUsage } from "./sms-cap"
import { customerAuthV2Mode } from "../customer-auth-v2"

/**
 * Platform-admin view of shopper phone SMS (routes under /admin/sedra/shopper-phone, platform administrators only).
 * Counts are Sedra's own counts of SMS it asked Firebase to send (refunded when Firebase refused the request), per
 * UTC day and month. Costs are ESTIMATES from the verified price list in countries.ts; Google Cloud Billing is the
 * authority.
 */
type C = any
const round = (n: number) => Math.round(n * 10_000) / 10_000

export async function phoneSmsOverview(c: C, env = process.env, recheck = false) {
  if (recheck) await ensureKeyLockdown(env, true).catch(() => undefined)
  const { mode, reasons, settings, breaker, lockdown } = await currentPhoneMode(c, env)
  const day0 = utcDay(), month0 = utcMonth()
  const rc = await counters().read(c, [`rc:d:${day0}`, `rc:m:${month0}`])
  const day = utcDay(), month = utcMonth()
  const keys = [`g:d:${day}`, `g:m:${month}`, ...supportedPhoneCountries(settings.extra_countries).flatMap((x) => [`c:${x.iso2}:d:${day}`, `c:${x.iso2}:m:${month}`])]
  const n = await counters().read(c, keys)
  const by = (period: "d" | "m", stamp: string) => supportedPhoneCountries(settings.extra_countries).map((x) => {
    const sent = n[`c:${x.iso2}:${period}:${stamp}`] ?? 0
    return { country: x.iso2, sent, price_usd: x.price_usd, estimated_cost_usd: round(sent * x.price_usd) }
  })
  const dayRows = by("d", day), monthRows = by("m", month)
  const total = (rows: { estimated_cost_usd: number }[]) => round(rows.reduce((a, r) => a + r.estimated_cost_usd, 0))
  return {
    availability: { status: mode, production: mode === "production", reasons },
    // Production is blocked until Core proves that no public client key can send SMS around it (owner checklist step
    // 10). Merchant phone flows send through Core (#81). Masked keys only.
    public_key_lockdown: { ...lockdown, required_for_production: true, merchant_phone_via_core: true },
    recaptcha_assessments: { day: rc[`rc:d:${day0}`] ?? 0, day_limit: settings.assessments_per_day, month: rc[`rc:m:${month0}`] ?? 0, month_limit: settings.assessments_per_month, free_per_month: 10_000 },
    activation: { sms_enabled: settings.sms_enabled, production_flag: env.SEDRA_PHONE_PRODUCTION === "1" },
    // Condition 6 (QA test numbers under SEDRA_CUSTOMER_AUTH_V2=1): the App Check exemption is visible. Active in modes "qa" and "on" (production
    // runs "on"); it covers only a configured fictional test number in a QA context, never a real number, never a merchant flow.
    qa_exemption: {
      app_check_for_test_numbers: customerAuthV2Mode(env) === "off" ? "off" : "active",
      mode: customerAuthV2Mode(env),
      configured_test_numbers: String(env.FIREBASE_TEST_PHONE_NUMBERS ?? "").split(",").map((x) => x.trim()).filter((x) => configuredTestNumber(x, env)).length,
      conditions: "shopper purpose; exact configured fictional number; QA context (test business key or signed link); a sent token is still verified; rate limits and breaker apply; identity confined to test businesses",
      remove_when: "Firebase App Check can be satisfied by automated QA clients, or the QA test flows move off phone sign-in (see ADR 0018 and 0019)",
    },
    settings,
    circuit_breaker: { open: !!breaker.open_until && Date.parse(breaker.open_until) > Date.now(), ...breaker, sent_last_10_minutes: Math.round(await burstEstimate(c)) },
    usage: {
      day: { date: day, sent: n[`g:d:${day}`] ?? 0, limit: settings.daily_limit, by_country: dayRows },
      month: { month, sent: n[`g:m:${month}`] ?? 0, limit: settings.monthly_limit, by_country: monthRows },
    },
    // D15 (flag on): the owner's plan (500 a month, 25 a day) with the 50/80/100% thresholds; the alerts are recorded once a month.
    ...(customerAuthV2Mode() !== "off" ? { plan: smsPlanUsage(n[`g:m:${month}`] ?? 0) } : {}),
    estimated_cost: {
      label: "estimate",
      currency: "USD",
      day_gross_usd: total(dayRows),
      month_gross_usd: total(monthRows),
      note: `${SMS_FREE_PER_DAY_NOTE} Gross figures ignore that allowance; Google Cloud Billing is authoritative.`,
      prices_checked_at: SMS_PRICES_CHECKED_AT,
      prices_source: SMS_PRICES_SOURCE,
    },
    history: await settingsHistory(c, 20),
  }
}

async function audit(c: C, actorId: string, capability: string, detail: Record<string, unknown>) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actorId, tenant_id: null, capability, action_class: "sensitive", status: "success", channel: "admin", input_redacted: detail as any, result_summary: null, duration_ms: 0 })
  } catch {}
}

/**
 * Saves the settings. Activating SMS is refused while Core could not send (no server key); a missing owner switch
 * (SEDRA_PHONE_PRODUCTION) or reCAPTCHA site key is reported as a warning: the activation is stored but phone stays
 * test_only until they are set.
 */
export async function adminUpdatePhoneSms(c: C, actorId: string, patch: Partial<PhoneSmsSettings>, reason?: string | null, env = process.env) {
  const warnings: string[] = []
  if (patch.sms_enabled === true) {
    if (!serverKeyConfigured(env)) throw new FouladError("conflict", "Core has no server key to send SMS with (FIREBASE_AUTH_SERVER_API_KEY)", { reason: "server_key_missing" })
    if (env.SEDRA_PHONE_PRODUCTION !== "1") warnings.push("production_flag_off")
    if (!env.SEDRA_PHONE_RECAPTCHA_SITE_KEY) warnings.push("recaptcha_not_configured")
    const lock = await ensureKeyLockdown(env).catch(() => ({ status: "unknown" as const }))
    if (lock.status !== "locked") warnings.push(`public_key_${lock.status}`)
  }
  const settings = await updatePhoneSmsSettings(c, actorId, patch, reason)
  await audit(c, actorId, "platform.shopper_phone.settings", { patch, reason: reason ?? null, warnings })
  return { settings, warnings }
}

export async function adminResetBreaker(c: C, actorId: string, reason?: string | null) {
  await closeBreaker(c, actorId, reason)
  await audit(c, actorId, "platform.shopper_phone.breaker_reset", { reason: reason ?? null })
}
