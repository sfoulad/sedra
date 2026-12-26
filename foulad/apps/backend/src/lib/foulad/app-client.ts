import { FouladError } from "./errors"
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

/** No header (every build up to 114): the temporary legacy handling in currency-reports.ts applies. */
export function clientReadsCurrencyReports(headers: Headers | undefined): boolean {
  return reportHeaderValue(headers) !== null
}

/** The normalised header value when it is exactly `grouped` or `grouped, completeness`; anything else is not an opt-in. */
const reportHeaderValue = (headers: Headers | undefined): "grouped" | "grouped,completeness" | null => {
  const v = one((headers ?? {})[APP_CURRENCY_REPORTS_HEADER]).trim().toLowerCase().replace(/\s*,\s*/g, ",")
  return v === "grouped" || v === "grouped,completeness" ? v : null
}

/**
 * `X-Sedra-Currency-Reports: grouped, completeness`: the build also reads `completeness` (null money and `partial_*` fields
 * of an incomplete report). Builds that send only `grouped` do not, and are never shown an incomplete report's figures.
 */
export function clientReadsCompleteness(headers: Headers | undefined): boolean {
  return reportHeaderValue(headers) === "grouped,completeness"
}

/** The refusal for an incomplete report asked by a build that cannot read `completeness` (422; never an empty list or a null total it would show as final). */
export const incompleteReportRefusal = () => new FouladError("unprocessable", "This report is incomplete and needs a newer version of the app", { reason: "app_update_required" })

/**
 * REMOVE-WHEN: the minimum supported Sedra Apple build is >= the first build that sends `X-Sedra-Currency-Reports: grouped`.
 * That build number is NOT known yet (Apple has been asked); it must be recorded here and in
 * docs/contracts/report-currency-grouping.md before this layer is removed. Do not guess it.
 *
 * TEMPORARY. Guards the older-build handling in `legacyAppReport` (currency-reports.ts), applied by
 * POST /sedra/app/invoke/:capability (and its /foulad/app twin) to clients that do not send the header. Default: on.
 * Set SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK=false (also `0`, `off`, `no`) and restart to turn it off: header-less builds
 * then receive the grouped shapes, whose legacy money fields are null for a multi-currency business. Read once at start.
 */
export const LEGACY_CURRENCY_REPORTS_FALLBACK: boolean = !/^(false|0|off|no)$/i.test((process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK ?? "").trim())
