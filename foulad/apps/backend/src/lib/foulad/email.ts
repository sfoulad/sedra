import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { isProductionRuntime } from "./runtime-env"
import { reserveEmailBudget } from "./email-budget"

/**
 * Transactional email (sign-in codes, order and booking notifications) through a replaceable provider adapter.
 * Marketing email is never sent from here.
 *
 * The provider is chosen by configuration only, and a provider that is not fully configured stays inert:
 * - SEDRA_EMAIL_PROVIDER unset: the behaviour before this adapter. Resend when RESEND_API_KEY and SEDRA_EMAIL_FROM
 *   are set, otherwise no provider. Cloudflare is never picked automatically.
 * - SEDRA_EMAIL_PROVIDER=cloudflare: Cloudflare Email Service REST API
 *   (POST https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send). Needs
 *   CLOUDFLARE_EMAIL_ACCOUNT_ID, CLOUDFLARE_EMAIL_API_TOKEN and SEDRA_EMAIL_FROM (an address on an onboarded sending
 *   domain). Sedra's Cloudflare account is on Workers Paid (cost-report.md), which includes 3,000 emails a month to
 *   any recipient; a Workers Free account would only deliver to verified destination addresses (error 10208).
 *   Every email sent through a provider counts towards SEDRA_EMAIL_MONTHLY_BUDGET (email-budget.ts).
 * - SEDRA_EMAIL_PROVIDER=resend: Resend HTTP API. Needs RESEND_API_KEY and SEDRA_EMAIL_FROM.
 * - SEDRA_EMAIL_PROVIDER=none, an unknown value, or a chosen provider that is not fully configured: no provider.
 *   There is no fallback to another provider.
 * Without a provider, development logs the message (with the sign-in code) to the server log and production
 * refuses, so nothing is lost silently. No network call is ever made without a configured provider.
 */
export type EmailProvider = "cloudflare" | "resend"
type Env = Record<string, string | undefined>

const READY: Record<EmailProvider, (e: Env) => boolean> = {
  cloudflare: (e) => !!(e.CLOUDFLARE_EMAIL_ACCOUNT_ID && e.CLOUDFLARE_EMAIL_API_TOKEN && e.SEDRA_EMAIL_FROM),
  resend: (e) => !!(e.RESEND_API_KEY && e.SEDRA_EMAIL_FROM),
}

export function emailProvider(env: Env = process.env): EmailProvider | null {
  const want = env.SEDRA_EMAIL_PROVIDER?.trim().toLowerCase()
  if (!want) return READY.resend(env) ? "resend" : null
  if (want === "cloudflare" || want === "resend") return READY[want](env) ? want : null
  return null
}

export const emailConfigured = (env: Env = process.env) => emailProvider(env) !== null

export type EmailMessage = { to: string; subject: string; text: string; html?: string; devCode?: string; tenantId?: string }
type Fetch = typeof fetch

const failed = (reason: string, status: number, provider: EmailProvider, providerCode: number | null = null) =>
  new FouladError(
    "conflict",
    reason === "rate_limited" ? "Too many emails right now. Try again in a minute." : "The email could not be sent. Try again in a minute.",
    { reason, status, provider, ...(providerCode !== null ? { provider_code: providerCode } : {}) }
  )

/** Cloudflare error codes worth naming (https://developers.cloudflare.com/email-service/api/send-emails/rest-api/). */
const CLOUDFLARE_REASONS: Record<number, string> = {
  10208: "recipient_plan_restricted", // Workers Free: only verified destination addresses
  10004: "rate_limited",
  10101: "provider_auth_failed", 10103: "provider_auth_failed", 10102: "provider_auth_failed",
  10105: "provider_not_entitled", 10203: "provider_sending_disabled", 10207: "provider_sending_disabled",
}

export async function sendViaCloudflare(m: EmailMessage, env: Env = process.env, f: Fetch = fetch) {
  const r = await f(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? "")}/email/sending/send`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.CLOUDFLARE_EMAIL_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ from: env.SEDRA_EMAIL_FROM, to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) }),
    signal: AbortSignal.timeout(10_000),
  })
  const j: any = await r.json().catch(() => null)
  if (!r.ok || j?.success === false) {
    const code = typeof j?.errors?.[0]?.code === "number" ? j.errors[0].code : null
    throw failed((code !== null && CLOUDFLARE_REASONS[code]) || (r.status === 429 ? "rate_limited" : "email_failed"), r.status, "cloudflare", code)
  }
  // Accepted, but the recipient bounced permanently or is on the suppression list: not delivered.
  const res = j?.result ?? {}
  const lower = m.to.toLowerCase()
  const has = (k: string) => Array.isArray(res[k]) && res[k].some((a: any) => String(a).toLowerCase() === lower)
  if (has("permanent_bounces") || has("suppressed_recipients")) throw failed("recipient_undeliverable", r.status, "cloudflare")
}

export async function sendViaResend(m: EmailMessage, env: Env = process.env, f: Fetch = fetch) {
  const r = await f("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: env.SEDRA_EMAIL_FROM, to: [m.to], subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!r.ok) throw failed(r.status === 429 ? "rate_limited" : "email_failed", r.status, "resend")
}

export async function sendEmail(c: any, m: EmailMessage, env: Env = process.env, f: Fetch = fetch): Promise<"email" | "dev_log"> {
  const p = emailProvider(env)
  if (p) {
    // Monthly sending cap (email-budget.ts): reserved atomically before the provider is called, released on failure.
    const reservation = await reserveEmailBudget(c, env, m.tenantId)
    try {
      if (p === "cloudflare") await sendViaCloudflare(m, env, f)
      else await sendViaResend(m, env, f)
    } catch (e) {
      await reservation.release()
      throw e
    }
    return "email"
  }
  // Fail closed (runtime-env): only a positively identified local process may log instead of refusing.
  if (isProductionRuntime(env)) throw new FouladError("conflict", "Email is not available yet", { reason: "email_not_configured" })
  c.resolve(ContainerRegistrationKeys.LOGGER).info(`[sedra:dev-email] to=${m.to} subject="${m.subject}"${m.devCode ? ` code=${m.devCode}` : ""}`)
  return "dev_log"
}
