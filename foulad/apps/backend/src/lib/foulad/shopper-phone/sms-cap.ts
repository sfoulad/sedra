import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { counters, endOfUtcMonth, utcMonth } from "./counters"
import type { PhoneSmsSettings } from "./settings"

/**
 * The owner's SMS plan (D15, decision 2026-12-02): Firebase Phone Authentication, 500 SMS a month, enforced by Core at
 * 25 a day. Applied only with SEDRA_CUSTOMER_AUTH_V2=1 (settings.ts). The existing per-number, per-IP, per-source limits, the
 * reCAPTCHA caps, the resend cooldown and the circuit breaker are unchanged and still apply on top of it.
 *
 * Usage alerts: Google Cloud budget alerts do not stop spending, so Core also records when the month's counter reaches
 * 50%, 80% and 100% of the plan (SMS_ALERT_PERCENTS of SMS_PLAN_MONTHLY). Each threshold is recorded once a month (an
 * atomic counter key), as an audit entry `platform.shopper_phone.usage_threshold` and in the platform-admin view.
 */
export const SMS_PLAN_DAILY_CAP = 25
export const SMS_PLAN_MONTHLY = 500
export const SMS_ALERT_PERCENTS = [50, 80, 100] as const

type Stored = Partial<PhoneSmsSettings>

/** Settings as enforced: the daily and monthly limits never exceed the plan; an unset limit is the plan limit. */
export function capSmsSettings(merged: PhoneSmsSettings, stored: Stored): PhoneSmsSettings {
  return {
    ...merged,
    daily_limit: Math.min(stored.daily_limit ?? SMS_PLAN_DAILY_CAP, SMS_PLAN_DAILY_CAP),
    monthly_limit: Math.min(stored.monthly_limit ?? SMS_PLAN_MONTHLY, SMS_PLAN_MONTHLY),
  }
}

/** A platform admin cannot raise the limits above the plan (that is an owner decision). */
export function smsCapViolation(s: Pick<PhoneSmsSettings, "daily_limit" | "monthly_limit">) {
  if (s.daily_limit > SMS_PLAN_DAILY_CAP) return { message: `The daily SMS limit cannot exceed ${SMS_PLAN_DAILY_CAP} (owner plan).`, details: { field: "daily_limit", max: SMS_PLAN_DAILY_CAP } }
  if (s.monthly_limit > SMS_PLAN_MONTHLY) return { message: `The monthly SMS limit cannot exceed ${SMS_PLAN_MONTHLY} (owner plan).`, details: { field: "monthly_limit", max: SMS_PLAN_MONTHLY } }
  return null
}

export const thresholdAt = (percent: number, plan = SMS_PLAN_MONTHLY) => Math.ceil((plan * percent) / 100)

/** The month's usage against the plan, for the platform-admin view and the alerts. */
export function smsPlanUsage(sentThisMonth: number, plan = SMS_PLAN_MONTHLY) {
  const percent = Math.round((sentThisMonth / plan) * 1000) / 10
  return { plan_monthly: plan, plan_daily_cap: SMS_PLAN_DAILY_CAP, sent: sentThisMonth, percent, thresholds: SMS_ALERT_PERCENTS.map((p) => ({ percent: p, at: thresholdAt(p, plan), reached: sentThisMonth >= thresholdAt(p, plan) })) }
}

/**
 * Called after a confirmed real send. Records each threshold the month's counter has reached, once per month and
 * threshold (the counter key is the once-marker), and returns the thresholds newly recorded. Never throws.
 */
export async function reportSmsThresholds(c: any, sentThisMonth: number, now = new Date()): Promise<number[]> {
  const fresh: number[] = []
  for (const p of SMS_ALERT_PERCENTS) {
    if (sentThisMonth < thresholdAt(p)) continue
    try {
      const r = await counters().reserve(c, [{ key: `alert:m:${utcMonth(now)}:${p}`, limit: 1, windowEnd: endOfUtcMonth(now) }])
      if (!r.ok) continue
      fresh.push(p)
      await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "shopper-phone-sms", tenant_id: null, capability: "platform.shopper_phone.usage_threshold", action_class: "sensitive", status: "success", channel: "job", input_redacted: { percent: p, month: utcMonth(now) }, result_summary: { sent: sentThisMonth, plan_monthly: SMS_PLAN_MONTHLY }, duration_ms: 0 })
      c.resolve("logger")?.warn?.(`[sedra] shopper SMS usage reached ${p}% of the monthly plan (${sentThisMonth}/${SMS_PLAN_MONTHLY})`)
    } catch { /* reporting must never block a sign-in */ }
  }
  return fresh
}
