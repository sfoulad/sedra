import { FouladError } from "./errors"
import type { VerifiedIdentity } from "./identity"

/**
 * Provider identity linking policy (ADR: foulad/docs/adr/0017-provider-identity-linking-policy.md). One implementation
 * for Google and Apple, merchant and shopper accounts, iOS, web and MCP.
 *
 * - The provider's verified subject (`sub`) is the identity. A known (provider, sub) always reaches its own account.
 * - A provider email is PROVEN (may link a NEW sign-in to an EXISTING account, auto-accept invitations, become a new
 *   account's email, claim guest orders) only when it is verified AND the provider is authoritative for it.
 * - Otherwise an existing account at that email is never joined (409 link_required); the person links the method from
 *   a signed-in session. A new account gets a placeholder email.
 */

/** Apple and Google send some boolean claims as strings ("true"/"false"). */
export const claimTrue = (v: unknown) => v === true || v === "true"

const domainOf = (email: string) => {
  const at = email.lastIndexOf("@")
  return at < 1 ? null : email.slice(at + 1).trim().toLowerCase()
}

/**
 * Google is authoritative for Gmail (@gmail.com, @googlemail.com) and for Google Workspace accounts (`hd` set), per
 * https://developers.google.com/identity/gsi/web/guides/verify-google-id-token ("When email does not contain a
 * @gmail.com suffix and hd is absent, Google is not authoritative ... ownership of the third party email account may
 * have since changed"). Sedra also requires `hd` to equal the email's domain.
 */
export function googleEmailAuthoritative(email: string | null | undefined, emailVerified: boolean, hd: unknown): boolean {
  if (!asciiEmail(email) || !emailVerified) return false
  const domain = domainOf(email)
  if (!domain) return false
  if (domain === "gmail.com" || domain === "googlemail.com") return true
  return typeof hd === "string" && hd.trim().toLowerCase() === domain
}

export const APPLE_RELAY_DOMAIN = "privaterelay.appleid.com"
export const APPLE_OWNED_DOMAINS = ["icloud.com", "me.com", "mac.com"]

/**
 * Apple is authoritative (owner decision, 2026-11-30) for its private relay addresses (Hide My Email: unique per user
 * and developer team, so they only ever match the same Apple user) and for Apple-owned mail domains. A third-party
 * address on an Apple Account is verified by Apple but, as with Google, its ownership may have changed since.
 */
export function appleEmailAuthoritative(email: string | null | undefined, emailVerified: boolean, isPrivateEmail: boolean): boolean {
  if (!asciiEmail(email) || !emailVerified) return false
  const domain = domainOf(email)
  if (!domain) return false
  if (domain === APPLE_RELAY_DOMAIN) return true
  if (isPrivateEmail) return false // a relay flag on a non-relay domain is not trusted
  return APPLE_OWNED_DOMAINS.includes(domain)
}

/**
 * Printable ASCII only. Case-insensitive matching (ILIKE, lower()) folds some non-ASCII letters into ASCII ones (the
 * Kelvin sign K matches "k"), so a non-ASCII address is never proven and never used to find an account.
 */
export const asciiEmail = (e: string | null | undefined): e is string => !!e && /^[\x21-\x7e]+@[\x21-\x7e]+$/.test(e)

/**
 * A provider email as Sedra stores it: lowercased only when it is ASCII. JavaScript's toLowerCase folds some non-ASCII
 * letters into ASCII ones (the Kelvin sign becomes "k"), so a non-ASCII address is kept as sent and stays unprovable.
 */
export const providerEmail = (raw: unknown) => {
  if (raw === undefined || raw === null || raw === "") return null
  const e = String(raw).trim()
  return asciiEmail(e) ? e.toLowerCase() : e
}

/** Whether Sedra treats this sign-in's email as proven: verified AND the provider is authoritative for it. */
export const emailProven = (id: Pick<VerifiedIdentity, "email" | "emailVerified" | "emailAuthoritative">) => !!(asciiEmail(id.email) && id.emailVerified && id.emailAuthoritative)

/**
 * Whether a STORED merchant sign-in row (foulad_app_identity) proves `email`. Rows written since this policy record
 * `email_verified` as "proven", but rows written before it recorded only "provider-verified"; both are judged by the
 * domain rules here (no data change): email codes and developer sign-in prove their address; Google only for Gmail
 * (`hd` was never stored, so a Workspace row proves nothing until the user's marker is set, see userEmailProven);
 * Apple for relay and Apple-owned domains; anything else (phone) proves no email.
 */
export function identityRowProves(row: { provider: string; email?: string | null; email_verified?: boolean; is_private_relay?: boolean }, email: string) {
  const e = String(row.email ?? "").toLowerCase()
  if (!row.email_verified || e !== email || !asciiEmail(e)) return false
  if (row.provider === "email" || row.provider === "dev") return true
  if (row.provider === "google") return googleEmailAuthoritative(e, true, undefined)
  if (row.provider === "apple") return appleEmailAuthoritative(e, true, !!row.is_private_relay)
  return false
}

/** The user-metadata key that records which email Sedra saw proven for this account (set at sign-in). */
export const PROVEN_EMAIL_KEY = "sedra_email_proven"

/** `x` as a case-insensitive exact-match ILIKE pattern (wildcards escaped). */
export const ilikeExact = (x: string) => x.replace(/[\\%_]/g, (m) => `\\${m}`)

const PROVIDER_NAME: Record<string, string> = { google: "Google", apple: "Apple" }

/**
 * 409 link_required (cause email_not_authoritative), with an en/ar message the apps, the web and MCP show as is.
 * `settings`: where the person adds the method once signed in (the merchant app's My Profile screen). Without it
 * (shopper accounts, whose web account page has no "add a method" button yet) the message only says how to sign in.
 */
export function linkRequired(provider: string, settings = true) {
  const p = provider.replace(/^sedra_/, "")
  const name = PROVIDER_NAME[p] ?? p
  const en = settings
    ? `A Sedra account already uses this email. Sign in with your usual method, then add ${name} from My Profile.`
    : `A Sedra account already uses this email. Sign in with the method you used before.`
  const ar = settings
    ? `يوجد حساب في سيدرا بهذا البريد الإلكتروني. سجّل الدخول بطريقتك المعتادة، ثم أضف ${name} من ملفي الشخصي.`
    : `يوجد حساب في سيدرا بهذا البريد الإلكتروني. سجّل الدخول بالطريقة التي استخدمتها من قبل.`
  return new FouladError("conflict", en, { reason: "link_required", cause: "email_not_authoritative", provider: p }, { en, ar })
}

/** Platform administrators never get a new sign-in linked automatically (unchanged rule; now with an en/ar message). */
export const adminLinkRequired = () => new FouladError("conflict", "Sign in with your existing method, then link this one from My Profile", { reason: "link_required" }, {
  en: "Sign in with your existing method, then link this one from My Profile.",
  ar: "سجّل الدخول بطريقتك الحالية، ثم اربط هذه الطريقة من ملفي الشخصي.",
})
