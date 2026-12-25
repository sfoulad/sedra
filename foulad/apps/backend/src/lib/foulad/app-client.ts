/**
 * What a Sedra app client says it can do (Build 18 contract with Sedra Apple, 2026-12-03). The app sends
 * `X-Sedra-Client: ios` and `X-Sedra-App-Build: <integer>`; earlier builds send neither.
 *
 * These headers are asserted by the client. They only HIDE options a client cannot use (so an older build is never shown a
 * button that cannot work); they never grant access or relax a check.
 */
export const APP_CLIENT_HEADER = "x-sedra-client"
export const APP_BUILD_HEADER = "x-sedra-app-build"
/** First iOS build that verifies a phone number through Core-sent SMS (POST /sedra/app/auth/phone/start). */
export const IOS_PHONE_OTP_MIN_BUILD = 18

type Headers = Record<string, string | string[] | undefined>
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? ""

export function appClientOf(headers: Headers): { client: string | null; build: number | null } {
  const client = one(headers[APP_CLIENT_HEADER]).trim().toLowerCase().slice(0, 20) || null
  const raw = one(headers[APP_BUILD_HEADER]).trim()
  const build = /^\d{1,6}$/.test(raw) ? Number(raw) : null
  return { client, build }
}

/** Can this client verify a phone number itself? No headers (Sedra iOS Builds up to 17) or an iOS build before 18: no. */
export function clientSupportsPhoneOtp(headers: Headers): boolean {
  const { client, build } = appClientOf(headers)
  if (!client) return false
  if (client === "ios") return build !== null && build >= IOS_PHONE_OTP_MIN_BUILD
  return true
}

/** Sent as `grouped` by app builds that read per-currency report figures and accept null legacy money fields. */
export const APP_CURRENCY_REPORTS_HEADER = "x-sedra-currency-reports"

/** No header (every build up to 114): the app API fills the legacy money fields from one currency (currency-reports.ts). */
export function clientReadsCurrencyReports(headers: Headers): boolean {
  return one(headers[APP_CURRENCY_REPORTS_HEADER]).trim().toLowerCase() === "grouped"
}
