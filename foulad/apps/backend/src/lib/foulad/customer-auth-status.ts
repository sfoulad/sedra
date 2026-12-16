import { emailConfigured } from "./email"
import { isLocalDevelopment } from "./runtime-env"
import { emailBudgetExhausted } from "./email-budget"
import { phoneSmsSnapshot, smsActivated, type PhoneSmsSnapshot } from "./shopper-phone/settings"
import { keyLockdown } from "./shopper-phone/key-probe"

/**
 * Authoritative availability of each shopper sign-in method (owner decision 2026-11-30: Core is the source of truth
 * for authentication availability and verification status). Pure: reads only the environment it is given.
 *
 * Per method:
 * - `available`: Core accepts this method in this deployment (the same answer as the legacy booleans of
 *   GET /sedra/customer/auth/providers, which stay unchanged for existing clients).
 * - `production`: configured and Core's own validation passes (enable by default, owner directive 2026-12-05: no
 *   separate approval switch for email, Google or Apple). False while the method only works for test identities
 *   (logged email codes, Firebase test numbers). Phone keeps its SMS safeguards (ADR 0018).
 * - `status`: "production" | "test_only" | "off" (one word for clients and dashboards).
 * - `proves`: what a successful sign-in verifies about the person: "email" (email code; Google or Apple only when
 *   the provider is authoritative for the address, see the provider linking policy) or "phone".
 * - `reason` (only when not production): "not_configured", "test_numbers_only"
 *   (phone without SEDRA_PHONE_PRODUCTION), "sms_not_activated" (phone with SEDRA_PHONE_PRODUCTION, but the platform
 *   admin's SMS activation is off, a daily or monthly SMS limit is 0, the SMS circuit breaker is open, or the server
 *   key FIREBASE_AUTH_SERVER_API_KEY that Core sends SMS with, or the reCAPTCHA site key Core assesses with
 *   (SEDRA_PHONE_RECAPTCHA_SITE_KEY), or the storefront IP signing secret (SEDRA_STOREFRONT_IP_SECRET), is missing,
 *   or Core has not recently proven that no public client key can send SMS around it (shopper-phone/key-probe.ts);
 *   ADR 0018), "development_log_only" or
 *   "monthly_limit_reached" (the email sending cap, email-budget.ts: email is then off until next month).
 *
 * Clients render a method for shoppers only when `production` is true (test tooling may use `available`). Checkout
 * counts a method towards a business's sign-in requirement only when `production` is true
 * (offeredSignInMethods, the same as productionSignInMethods outside local development).
 */
type Env = Record<string, string | undefined>
export type ShopperMethod = "email" | "apple" | "google" | "phone"
export type MethodReason = "not_configured" | "awaiting_validation" | "test_numbers_only" | "sms_not_activated" | "development_log_only" | "monthly_limit_reached" | "not_offered_to_customers"
export type MethodStatus = { available: boolean; production: boolean; status: "production" | "test_only" | "off"; proves: "email" | "phone"; reason?: MethodReason }

const list = (v?: string) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)
const status = (available: boolean, production: boolean): MethodStatus["status"] => (production ? "production" : available ? "test_only" : "off")

const make = (available: boolean, production: boolean, proves: MethodStatus["proves"], testReason: MethodReason): MethodStatus => ({
  available, production, status: status(available, production), proves,
  ...(production ? {} : { reason: available ? testReason : "not_configured" }),
})

/**
 * `sms`: the platform admin's shopper SMS activation (shopper-phone/settings.ts), from a per-process snapshot
 * refreshed at most every 30 s; null (not loaded yet) means not activated, so phone fails closed.
 */
export function customerAuthStatus(env: Env = process.env, sms: PhoneSmsSnapshot | null = phoneSmsSnapshot()): Record<ShopperMethod, MethodStatus> {
  const emailReal = emailConfigured(env)
  const email = emailReal || isLocalDevelopment(env)
  const apple = !!env.CUSTOMER_APPLE_SERVICES_ID && list(env.APPLE_AUDIENCES).includes(env.CUSTOMER_APPLE_SERVICES_ID)
  const google = !!env.CUSTOMER_GOOGLE_CLIENT_ID && !!env.CUSTOMER_GOOGLE_CLIENT_SECRET && list(env.GOOGLE_AUDIENCES).includes(env.CUSTOMER_GOOGLE_CLIENT_ID)
  const phone = !!env.FIREBASE_PROJECT_ID && env.CUSTOMER_PHONE_SIGNIN === "1"
  // Phone: SEDRA_PHONE_PRODUCTION is a project-level fact (Blaze plan, real-device test done), shared with merchant
  // phone verification.
  // Email, Apple and Google are production once configured and validated above (the audience must list the client id);
  // the former SEDRA_EMAIL_PRODUCTION / SEDRA_GOOGLE_PRODUCTION / SEDRA_APPLE_PRODUCTION switches are ignored
  // (enable by default, owner directive 2026-12-05). Phone keeps the project-level switch and the SMS safeguards.
  const on = (k: string) => env[k] === "1"
  const out: Record<ShopperMethod, MethodStatus> = {
    email: make(email, emailReal, "email", "development_log_only"),
    apple: make(apple, apple, "email", "not_configured"),
    google: make(google, google, "email", "not_configured"),
    // Phone production (ADR 0018): the owner's switch AND the platform admin's SMS activation within limits AND the
    // server key Core sends SMS with. Core is the only sender of real SMS.
    phone: make(phone, phone && on("SEDRA_PHONE_PRODUCTION") && !!env.FIREBASE_AUTH_SERVER_API_KEY && !!env.SEDRA_PHONE_RECAPTCHA_SITE_KEY && (env.SEDRA_STOREFRONT_IP_SECRET ?? "").length >= 32 && smsActivated(sms) && keyLockdown(env).status === "locked", "phone", on("SEDRA_PHONE_PRODUCTION") ? "sms_not_activated" : "test_numbers_only"),
  }
  // Monthly sending cap reached: email codes are not operational (nothing can be sent) until next month.
  if (emailReal && emailBudgetExhausted(env)) out.email = { available: false, production: false, status: "off", proves: "email", reason: "monthly_limit_reached" }
  return out
}

/**
 * Whether a method is offered to shoppers: only when it is in production. A positively identified local development
 * or test process also offers test-only methods (logged email codes, Firebase test numbers) so it can be exercised.
 * This is the meaning of the legacy booleans of GET /sedra/customer/auth/providers and of checkout's "live" methods.
 */
export function offeredSignInMethods(env: Env = process.env, sms: PhoneSmsSnapshot | null = phoneSmsSnapshot()): Record<ShopperMethod, boolean> {
  const s = customerAuthStatus(env, sms)
  const local = isLocalDevelopment(env)
  const on = (m: MethodStatus) => m.production || (local && m.available)
  return { email: on(s.email), apple: on(s.apple), google: on(s.google), phone: on(s.phone) }
}

/** Methods a real shopper can use now (checkout's "is a sign-in method live" question). */
export function productionSignInMethods(env: Env = process.env, sms: PhoneSmsSnapshot | null = phoneSmsSnapshot()): Record<ShopperMethod, boolean> {
  const s = customerAuthStatus(env, sms)
  return { email: s.email.production, apple: s.apple.production, google: s.google.production, phone: s.phone.production }
}
