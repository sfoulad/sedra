import { FouladError } from "../errors"

/**
 * Server-side calls to Firebase Authentication (Identity Toolkit REST API v1) for shopper phone sign-in. Core sends
 * the SMS itself, after its own limits, so the shopper's browser or app never calls Firebase directly:
 * - accounts:sendVerificationCode https://cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/sendVerificationCode
 *   (SMS language from the X-Firebase-Locale header; one of a reCAPTCHA token, a reCAPTCHA Enterprise
 *   `captchaResponse` with clientType and recaptchaVersion, an iOS receipt or a Play Integrity token is required);
 * - accounts:signInWithPhoneNumber https://cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/signInWithPhoneNumber
 *
 * The API key is FIREBASE_AUTH_SERVER_API_KEY: a key that only Core holds (a secret), restricted to the Identity
 * Toolkit API and the reCAPTCHA Enterprise API. It is sent in the X-Goog-Api-Key header
 * (https://cloud.google.com/apis/docs/system-parameters), never in the URL, so it stays out of request logs. The public web key does not need the Identity Toolkit API once every phone flow goes through Core
 * (owner checklist), which is the hard stop against clients sending SMS around Core's limits.
 *
 * The client's App Check token is forwarded in X-Firebase-AppCheck so Firebase's App Check enforcement for
 * Authentication applies to Core's calls as well.
 */
type Env = Record<string, string | undefined>
export type Captcha = { kind: "enterprise"; token: string; client: "web" | "ios" | "android" } | { kind: "v2"; token: string }
export type SendInput = { phone: string; captcha: Captcha; locale: "en" | "ar"; appCheckToken: string | null }
export type Transport = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; json: () => Promise<any> }>

const BASE = "https://identitytoolkit.googleapis.com/v1"
let transport: Transport = async (url, init) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
  return { status: r.status, json: () => r.json().catch(() => ({})) }
}
/** Tests only: no test may reach Firebase or reCAPTCHA (one transport for every Google call made here). */
export function setIdentityToolkitTransportForTests(t: Transport | null) {
  transport = t ?? (async () => { throw new Error("identity toolkit transport not set") })
}

export const serverKeyConfigured = (env: Env = process.env) => !!env.FIREBASE_AUTH_SERVER_API_KEY

/** Identity Toolkit's error message ("INVALID_CODE", "INVALID_PHONE_NUMBER : Invalid format.") as a code. */
export const providerError = (body: any) => String(body?.error?.message ?? "").split(/[\s:]/)[0] || "UNKNOWN"

/**
 * Whether Firebase certainly did NOT send an SMS for this error (a definite refusal of the request). Only then is
 * the spending budget given back; on timeouts, 5xx and unknown errors the SMS is assumed sent.
 */
export const DEFINITELY_NOT_SENT = new Set([
  "INVALID_PHONE_NUMBER", "MISSING_PHONE_NUMBER", "CAPTCHA_CHECK_FAILED", "MISSING_RECAPTCHA_TOKEN", "INVALID_RECAPTCHA_TOKEN",
  "INVALID_RECAPTCHA_ACTION", "MISSING_RECAPTCHA_VERSION", "INVALID_RECAPTCHA_VERSION", "INVALID_APP_CREDENTIAL",
  "OPERATION_NOT_ALLOWED", "TOO_MANY_ATTEMPTS_TRY_LATER", "QUOTA_EXCEEDED",
])

function post(url: string, body: unknown, headers: Record<string, string>, env: Env) {
  const key = env.FIREBASE_AUTH_SERVER_API_KEY
  if (!key) throw new FouladError("unavailable", "Phone sign-in is not configured", { reason: "phone_unavailable" })
  return transport(url, { method: "POST", headers: { "content-type": "application/json", "X-Goog-Api-Key": key, ...headers }, body: JSON.stringify(body) })
}
const call = (path: string, body: unknown, headers: Record<string, string>, env: Env) => post(`${BASE}/${path}`, body, headers, env)

/**
 * Server-side reCAPTCHA Enterprise assessment of a token made for Core (action `sedra_phone_start`), BEFORE any
 * budget is reserved. https://cloud.google.com/recaptcha/docs/create-assessment-website: POST
 * projects/<project>/assessments {event: {token, siteKey, expectedAction}} returns tokenProperties (valid, action,
 * hostname) and riskAnalysis.score. A token can be assessed only once and expires after two minutes, so the client
 * sends a second token (action `sendVerificationCode`) for Firebase. Pricing
 * (https://cloud.google.com/recaptcha/docs/compare-tiers): the Essentials tier is free up to 10,000 assessments a
 * calendar month per organization; Core caps its own use (`assessments_per_day`).
 */
export const CORE_RECAPTCHA_ACTION = "sedra_phone_start"
/**
 * The site key a token was made with: reCAPTCHA Enterprise keys are per platform (Identity Platform provisions WEB, IOS
 * and ANDROID keys, getRecaptchaConfig `clientType`). Web: SEDRA_PHONE_RECAPTCHA_SITE_KEY; iOS:
 * SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY; Android: SEDRA_PHONE_RECAPTCHA_ANDROID_SITE_KEY.
 */
export const recaptchaSiteKey = (client: "web" | "ios" | "android", env: Env = process.env) =>
  client === "ios" ? env.SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY : client === "android" ? env.SEDRA_PHONE_RECAPTCHA_ANDROID_SITE_KEY : env.SEDRA_PHONE_RECAPTCHA_SITE_KEY

export async function assessRecaptcha(token: string, env: Env = process.env, client: "web" | "ios" | "android" = "web"): Promise<{ valid: boolean; action: string | null; hostname: string | null; score: number | null; reason: string | null }> {
  const project = env.FIREBASE_PROJECT_ID, siteKey = recaptchaSiteKey(client, env)
  if (!project || !siteKey) throw new FouladError("unavailable", "Phone sign-in is not configured", { reason: "phone_unavailable" })
  const r = await post(`https://recaptchaenterprise.googleapis.com/v1/projects/${encodeURIComponent(project)}/assessments`, { event: { token, siteKey, expectedAction: CORE_RECAPTCHA_ACTION } }, {}, env)
  const json = await r.json()
  if (r.status < 200 || r.status >= 300) throw new ProviderRefusal(providerError(json), r.status)
  const t = json?.tokenProperties ?? {}
  return { valid: t.valid === true, action: t.action ?? null, hostname: t.hostname ?? null, score: typeof json?.riskAnalysis?.score === "number" ? json.riskAnalysis.score : null, reason: t.invalidReason ?? null }
}

export class ProviderRefusal extends Error {
  constructor(public provider_code: string, public http_status: number) { super(provider_code) }
}

export async function sendVerificationCode(i: SendInput, env: Env = process.env): Promise<{ sessionInfo: string }> {
  const body: Record<string, unknown> = { phoneNumber: i.phone }
  if (i.captcha.kind === "enterprise") {
    body.captchaResponse = i.captcha.token
    body.clientType = { web: "CLIENT_TYPE_WEB", ios: "CLIENT_TYPE_IOS", android: "CLIENT_TYPE_ANDROID" }[i.captcha.client]
    body.recaptchaVersion = "RECAPTCHA_ENTERPRISE"
  } else body.recaptchaToken = i.captcha.token
  const headers: Record<string, string> = { "X-Firebase-Locale": i.locale }
  if (i.appCheckToken) headers["X-Firebase-AppCheck"] = i.appCheckToken
  const r = await call("accounts:sendVerificationCode", body, headers, env)
  const json = await r.json()
  if (r.status >= 200 && r.status < 300 && typeof json?.sessionInfo === "string") return { sessionInfo: json.sessionInfo }
  throw new ProviderRefusal(providerError(json), r.status)
}

export async function signInWithPhoneNumber(sessionInfo: string, code: string, appCheckToken: string | null, env: Env = process.env): Promise<{ idToken: string; phoneNumber: string | null }> {
  const headers: Record<string, string> = {}
  if (appCheckToken) headers["X-Firebase-AppCheck"] = appCheckToken
  const r = await call("accounts:signInWithPhoneNumber", { sessionInfo, code }, headers, env)
  const json = await r.json()
  if (r.status >= 200 && r.status < 300 && typeof json?.idToken === "string") return { idToken: json.idToken, phoneNumber: json.phoneNumber ?? null }
  throw new ProviderRefusal(providerError(json), r.status)
}

/**
 * Probes whether a PUBLIC client API key (the web or iOS key shipped in apps and pages) can still make Firebase send
 * an SMS around Core. The probe calls accounts:sendVerificationCode with that key and an EMPTY body: no phone number,
 * so nothing can ever be sent (an open key answers 400 MISSING_PHONE_NUMBER).
 * - "blocked": the key cannot call the Identity Toolkit API at all: 403 API_KEY_SERVICE_BLOCKED, or 403 ACCESS_DENIED whose ErrorInfo has
 *   domain googleapis.com and metadata.service identitytoolkit.googleapis.com (API restrictions without the Identity Toolkit API,
 *   owner checklist step 10). Nothing else is a proof;
 * - "open": the request reached Identity Toolkit (any Identity Toolkit error, or a success);
 * - "not_proven": refused only by an APPLICATION restriction (HTTP referrer, iOS bundle id, Android app). Those are
 *   request headers anyone can forge from a script, so they are not a spending control. Also 400 API_KEY_INVALID:
 *   Core's copy of the key may be mistyped or stale while the real key is open, so an invalid key proves nothing
 *   (the owner removes a deleted key from the probe list instead; checklist step 10);
 * - "unknown": a network failure or an unrecognised answer.
 * Errors: https://cloud.google.com/apis/design/errors (google.rpc.ErrorInfo `reason`).
 */
export type KeyProbe = "blocked" | "open" | "not_proven" | "unknown"
export async function probePublicKey(publicKey: string): Promise<{ result: KeyProbe; detail: string }> {
  let status = 0, json: any = {}
  try {
    const r = await transport(`${BASE}/accounts:sendVerificationCode`, { method: "POST", headers: { "content-type": "application/json", "X-Goog-Api-Key": publicKey }, body: "{}" })
    status = r.status
    json = await r.json()
  } catch {
    return { result: "unknown", detail: "network_error" }
  }
  const reasons: string[] = (json?.error?.details ?? []).map((d: any) => String(d?.reason ?? "")).filter(Boolean)
  const message = String(json?.error?.message ?? "")
  if (reasons.includes("API_KEY_SERVICE_BLOCKED") || (status === 403 && /are blocked\.?$/.test(message) && !/referer|referrer|ios|android/i.test(message))) return { result: "blocked", detail: "API_KEY_SERVICE_BLOCKED" }
  // Guardian F10 (2026-12-04): once Identity Toolkit is removed from the key's API restrictions Google answers 403 ErrorInfo reason
  // ACCESS_DENIED, domain googleapis.com, metadata.service identitytoolkit.googleapis.com ("Permission denied on the service."). All four must hold;
  // the same reason for another service, or without the metadata, proves nothing.
  const denied = status === 403 && (json?.error?.details ?? []).some((d: any) => d?.reason === "ACCESS_DENIED" && d?.domain === "googleapis.com" && d?.metadata?.service === "identitytoolkit.googleapis.com")
  if (denied) return { result: "blocked", detail: "ACCESS_DENIED" }
  if (reasons.includes("API_KEY_INVALID") || /API key not valid/i.test(message)) return { result: "not_proven", detail: "API_KEY_INVALID" }
  const app = reasons.find((x) => /^API_KEY_(HTTP_REFERRER|IOS_APP|ANDROID_APP|IP_ADDRESS)_BLOCKED$/.test(x))
  if (app) return { result: "not_proven", detail: app }
  // Identity Toolkit itself answered (MISSING_PHONE_NUMBER, a captcha error, or a success): the key can send SMS.
  const code = providerError(json)
  if ((status >= 200 && status < 300) || (/^[A-Z][A-Z0-9_]+$/.test(code) && code !== "UNKNOWN")) return { result: "open", detail: status >= 200 && status < 300 ? "accepted" : code }
  return { result: "unknown", detail: `http_${status}` }
}
