import { FouladError } from "./errors"
import { kvCount, kvDecrLocked, kvIncrLocked } from "./onboarding/kv"
import { alertOnce as platformAlertOnce, failClosed } from "./email-code-limits"

/**
 * Monthly sending cap for every email Core sends through a provider (owner decision 2026-11-30: no unexpected cost).
 * Cloudflare Email Sending includes 3,000 emails a month in Workers Paid; the default cap, 2,500, stays under it.
 *
 * - SEDRA_EMAIL_MONTHLY_BUDGET: emails per period, default 2500. Counted in the shared cache. The period is a
 *   month starting on SEDRA_EMAIL_BILLING_DAY (default 1); set it to the Cloudflare billing day.
 * - At the cap, sending is refused with `email_temporarily_unavailable` (503) and Core reports email sign-in as not
 *   operational (`emailBudgetExhausted`, read by customer-auth-status.ts) until the month changes or the cap is raised.
 * - At 80% of the cap, and again at the cap, platform administrators get one alert per month (app notification and
 *   a warning in the server log).
 *
 * Sending reserves one unit BEFORE the provider is called, with one atomic increment (kvIncrLocked, under the
 * counter's lock) that returns the new count, then compares it to the cap: concurrent sends cannot pass the cap. A
 * reservation over the cap is released and refused; a reservation whose provider call failed is released too. Store
 * failure fails closed. Tenant-attributed sends also reserve against a per-tenant monthly sub-cap
 * (SEDRA_EMAIL_TENANT_MONTHLY_BUDGET, default 10% of the global cap) so one tenant cannot use up the shared allowance.
 * The "exhausted" answer for the providers list is remembered in this process for the month it was seen; the providers
 * route refreshes it from the shared cache on every call.
 */
type C = any
type Env = Record<string, string | undefined>
export const DEFAULT_MONTHLY_EMAIL_BUDGET = 2500
export const EMAIL_ALERT_RATIO = 0.8
/** Share of the global monthly cap one tenant may use (tenant-attributed sends). */
export const TENANT_EMAIL_CAP_RATIO = 0.1

export function tenantMonthlyEmailBudget(env: Env = process.env) {
  const n = Number(env.SEDRA_EMAIL_TENANT_MONTHLY_BUDGET)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Math.max(1, Math.floor(monthlyEmailBudget(env) * TENANT_EMAIL_CAP_RATIO))
}

export function monthlyEmailBudget(env: Env = process.env) {
  const n = Number(env.SEDRA_EMAIL_MONTHLY_BUDGET)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MONTHLY_EMAIL_BUDGET
}
/**
 * The budget period: a month starting on SEDRA_EMAIL_BILLING_DAY (1-28, UTC; default 1), so the cap can follow the
 * provider's billing cycle (Cloudflare counts the included 3,000 per billing cycle). Key: the period's start month.
 */
export function budgetPeriod(now = new Date(), env: Env = process.env) {
  const d = Number(env.SEDRA_EMAIL_BILLING_DAY)
  const day = Number.isInteger(d) && d >= 1 && d <= 28 ? d : 1
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (now.getUTCDate() < day ? 1 : 0), day))
  return start.toISOString().slice(0, 10)
}
const month = () => budgetPeriod()
const counterKey = (m: string) => `sedra:email:month:${m}`
const TTL_S = 33 * 24 * 3600

/** Last answer seen in this process: { month, used, cap }. */
let seen: { month: string; used: number; cap: number } | null = null

/** Whether the monthly cap is reached, as last seen by this process (sync; for availability reporting). */
export function emailBudgetExhausted(env: Env = process.env) {
  return !!seen && seen.month === month() && seen.used >= monthlyEmailBudget(env)
}

/** Reads the shared counter and refreshes this process's answer. */
export async function refreshEmailBudget(c: C, env: Env = process.env, strict = false) {
  const m = month()
  const used = await kvCount(c, counterKey(m), strict)
  seen = { month: m, used, cap: monthlyEmailBudget(env) }
  return { month: m, used, cap: seen.cap, exhausted: used >= seen.cap }
}

/** Check only (does not count): refuses when the cap is reached. Sending itself uses reserveEmailBudget. */
export async function assertEmailBudget(c: C, env: Env = process.env) {
  // Fail closed: with Redis configured but failing, nothing is sent (503 email_temporarily_unavailable, alert).
  const s = await failClosed(c, () => refreshEmailBudget(c, env, true))
  if (s.exhausted) {
    await alertOnce(c, s.month, "exhausted", s.used, s.cap)
    throw unavailable()
  }
}

const unavailable = () => new FouladError("unavailable", "Email is temporarily unavailable. Try again later or use another sign-in method.", { reason: "email_temporarily_unavailable" })
const tenantKey = (m: string, tenantId: string) => `sedra:email:month:${m}:tenant:${tenantId}`

/**
 * Atomically reserves one email against the monthly cap (and the tenant sub-cap when tenantId is given). Call before
 * handing an email to the provider; call the returned release() if the provider did not accept it. Throws
 * email_temporarily_unavailable when over a cap or when the store fails (fail closed).
 */
export async function reserveEmailBudget(c: C, env: Env = process.env, tenantId?: string | null) {
  const m = month()
  const cap = monthlyEmailBudget(env)
  const taken: string[] = []
  const release = async () => {
    for (const k of taken.splice(0)) { try { await kvDecrLocked(c, k, true) } catch {} }
  }
  try {
    await failClosed(c, async () => {
      if (tenantId) {
        const tk = tenantKey(m, tenantId)
        const t = await kvIncrLocked(c, tk, TTL_S, true)
        taken.push(tk)
        if (t > tenantMonthlyEmailBudget(env)) {
          await platformAlertOnce(c, `email_tenant_budget:${m}:${tenantId}`, "Email sending: a tenant reached its monthly limit", `Tenant ${tenantId} used its share of the monthly email limit (SEDRA_EMAIL_TENANT_MONTHLY_BUDGET). Its emails are refused until next month.`)
          throw unavailable()
        }
      }
      const used = await kvIncrLocked(c, counterKey(m), TTL_S, true)
      taken.push(counterKey(m))
      seen = { month: m, used: Math.min(used, cap), cap }
      if (used > cap) {
        await alertOnce(c, m, "exhausted", cap, cap)
        throw unavailable()
      }
      if (used === cap) await alertOnce(c, m, "exhausted", used, cap)
      else if (used >= Math.ceil(cap * EMAIL_ALERT_RATIO)) await alertOnce(c, m, "warning", used, cap)
    })
  } catch (e) {
    await release()
    throw e
  }
  return { release }
}

async function alertOnce(c: C, m: string, level: "warning" | "exhausted", used: number, cap: number) {
  const text = level === "warning"
    ? { title: "Email sending at 80% of the monthly limit", body: `${used} of ${cap} emails sent since ${m}. At the limit, email sign-in codes stop until next month or until the limit (SEDRA_EMAIL_MONTHLY_BUDGET) is raised.` }
    : { title: "Email sending stopped: monthly limit reached", body: `${used} of ${cap} emails sent since ${m}. Email sign-in is reported as unavailable until next month or until the limit (SEDRA_EMAIL_MONTHLY_BUDGET) is raised.` }
  await platformAlertOnce(c, `email_budget_${level}:${m}`, text.title, text.body)
}

/** Tests only. */
export function _resetEmailBudgetState() { seen = null }
