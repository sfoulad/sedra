import crypto from "crypto"
import { FouladError } from "../errors"
import { kvDel, kvGet, kvSet } from "../onboarding/kv"
import { verifyFirebasePhone } from "../customer-auth"
import { clientIpDetails } from "../client-ip"
import { appCheckRequired, checkAppCheck } from "./app-check"
import { FICTIONAL_TEST_NUMBER, configuredTestNumber, parseShopperPhone, phoneCountry, smsLocale, supportedPhoneCountries } from "./countries"
import { reportSmsThresholds } from "./sms-cap"
import { customerAuthV2, customerAuthV2Mode, inQaContext } from "../customer-auth-v2"
import { counters, endOfUtcDay, endOfUtcMonth, hashKey, inSeconds, utcDay, utcMonth, type Reservation } from "./counters"
import { CORE_RECAPTCHA_ACTION, DEFINITELY_NOT_SENT, ProviderRefusal, assessRecaptcha, sendVerificationCode, serverKeyConfigured, signInWithPhoneNumber, type Captcha } from "./identity-toolkit"
import { phoneSignIn, type Choice } from "./identity"
import { breakerOpen, loadPhoneSmsSettings, openBreaker, type Breaker, type PhoneSmsSettings } from "./settings"
import { ensureKeyLockdown, keyLockdown, type KeyLockdown } from "./key-probe"

/**
 * Shopper phone sign-in through Core (ADR 0018). Core checks everything, then asks Firebase to send the SMS:
 *
 *   POST /sedra/customer/auth/phone/start  { phone, country?, locale?, recaptcha }  (+ X-Firebase-AppCheck)
 *   POST /sedra/customer/auth/phone/verify { verification_id, code } | { verification_id, choice } [, link]
 *
 * Order of checks on start (nothing is sent unless all pass):
 * 1. availability (off / test_only / production), number and country allowlist, App Check, circuit breaker;
 * 2. abuse limits: (a) per source: verified client IP per hour and day (or the iOS app's bucket, or the single shared
 *    "unattributed" bucket when Core cannot verify the IP); (b) the server-side reCAPTCHA Enterprise assessment
 *    (production, real numbers), every assessment counted per day, month and source and never given back; (c) only
 *    then per destination number: resend cooldown, per hour and per day (junk cannot lock a victim's number out);
 * 3. (the assessment, in 2b);
 * 4. the spending budget, its own atomic reservation: SMS per UTC day and month (only these two shared keys, so the
 *    budget's atomicity does not depend on anything else);
 * 5. Firebase sends. Only a CONFIRMED send counts towards usage per country and the sliding burst window that trips
 *    the circuit breaker; a send Firebase definitely refused gives the budget back.
 * Firebase's sessionInfo stays on the server; the client gets an opaque verification id.
 */
type C = any
type Env = Record<string, string | undefined>
export type PhoneMode = "off" | "test_only" | "production"
const TTL_S = 600
const TEST_DAILY_CAP = 50
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const pvKey = (id: string) => `sedra:cust:phone:pv:${sha(id)}`

/**
 * True availability. off: not configured (phone flag, project id or server key missing). test_only: only fictional
 * Firebase test numbers (+1 NXX 555-01XX) listed in FIREBASE_TEST_PHONE_NUMBERS, which never receive an SMS.
 * production: real numbers in the six countries; needs SEDRA_PHONE_PRODUCTION=1 AND the platform admin's activation
 * with limits above zero AND a closed circuit breaker AND:
 * - a recent proof that no public client key can make Firebase send SMS around Core (key-probe.ts): otherwise the
 *   10/day and 300/month limits would cover only part of the project's SMS (`public_key_open`, `public_key_not_proven`,
 *   `public_key_unknown`, `public_key_not_configured`);
 * Merchant phone verification (sign-in, /me/phone, the MCP gateway page) sends through this same flow (#81), so no
 * Sedra client sends SMS with the public key any more.
 */
/**
 * Who the code is for. Every purpose shares the same flow, limits and global budget (owner decision 2026-11-30: one
 * SMS budget for the Firebase project). Shoppers need CUSTOMER_PHONE_SIGNIN=1, merchant phone verification
 * SEDRA_PHONE_VERIFICATION=1 (each can be switched off on its own). A verification started for one purpose is never
 * accepted for the other.
 */
export type PhonePurpose = "shopper" | "merchant"
const PURPOSE_FLAG: Record<PhonePurpose, string> = { shopper: "CUSTOMER_PHONE_SIGNIN", merchant: "SEDRA_PHONE_VERIFICATION" }

export function phoneMode(env: Env, s: Pick<PhoneSmsSettings, "sms_enabled" | "daily_limit" | "monthly_limit">, b: Pick<Breaker, "open_until">, lockdown: Pick<KeyLockdown, "status"> = keyLockdown(env), purpose: PhonePurpose = "shopper"): { mode: PhoneMode; reasons: string[] } {
  // (Production also needs the reCAPTCHA site key: Core assesses every real-number send before reserving budget.)
  const reasons: string[] = []
  if (!env.FIREBASE_PROJECT_ID || env[PURPOSE_FLAG[purpose]] !== "1") reasons.push("phone_sign_in_not_configured")
  if (!serverKeyConfigured(env)) reasons.push("server_key_missing")
  if (reasons.length) return { mode: "off", reasons }
  if (env.SEDRA_PHONE_PRODUCTION !== "1") reasons.push("production_flag_off")
  if (!env.SEDRA_PHONE_RECAPTCHA_SITE_KEY) reasons.push("recaptcha_not_configured")
  // Without the storefront's IP signature every web request would share the unattributed bucket (denial of service).
  if (!env.SEDRA_STOREFRONT_IP_SECRET || env.SEDRA_STOREFRONT_IP_SECRET.length < 32) reasons.push("storefront_ip_secret_missing")
  if (!s.sms_enabled) reasons.push("sms_disabled_by_admin")
  if (s.daily_limit <= 0) reasons.push("daily_limit_zero")
  if (s.monthly_limit <= 0) reasons.push("monthly_limit_zero")
  if (breakerOpen(b as Breaker)) reasons.push("circuit_breaker_open")
  if (lockdown.status !== "locked") reasons.push(`public_key_${lockdown.status}`)
  return { mode: reasons.length ? "test_only" : "production", reasons }
}

export async function currentPhoneMode(c: C, env: Env = process.env, purpose: PhonePurpose = "shopper") {
  const { settings, breaker } = await loadPhoneSmsSettings(c)
  const lockdown = await ensureKeyLockdown(env).catch((): KeyLockdown => ({ status: "unknown", checked_at: null, keys: [] }))
  const m = phoneMode(env, settings, breaker, lockdown, purpose)
  // qa mode, QA context (a test business's storefront, or a signed QA link): never a real SMS, whatever production says. Only Firebase
  // test numbers (no SMS) work there; real numbers get the usual phone_test_only refusal. Shopper phone sign-in only: merchant phone
  // verification (purpose "merchant") has no storefront and keeps phoneMode as its single gate.
  const qaConfined = purpose === "shopper" && customerAuthV2Mode(env) === "qa" && inQaContext() && m.mode !== "off"
  return { mode: qaConfined ? ("test_only" as PhoneMode) : m.mode, reasons: qaConfined && m.mode === "production" ? ["qa_storefront_test_numbers_only"] : m.reasons, qa_test_numbers_only: qaConfined, settings, breaker, lockdown }
}

const unavailable = (reason: string, message = "Phone sign-in is temporarily unavailable. Use another sign-in method.") => new FouladError("unavailable", message, { reason })
const limited = (reason: string, message: string, retryMs: number) => new FouladError("rate_limited", message, { reason, retry_after_ms: retryMs })
const captchaFailed = () => new FouladError("unauthenticated", "We could not confirm you are not a robot. Try again.", { reason: "captcha_failed" })

/** Firebase phone token verification (customer-auth.ts); replaceable in tests only. */
let verifyToken: (idToken: string, c: C) => Promise<{ subject: string; phone: string }> = verifyFirebasePhone
export function setFirebaseTokenVerifierForTests(v: typeof verifyToken | null) { verifyToken = v ?? verifyFirebasePhone }

/**
 * The shopper's IP for per-IP limits, or null when Core cannot verify it. Only an IP signed by a Sedra Worker (the
 * storefront with SEDRA_STOREFRONT_IP_SECRET, or the MCP gateway; client-ip.ts) or a configured trusted proxy header
 * counts. Anything else (a direct client, an unsigned Worker, a bare `cf-worker` header) is null and shares the
 * single "unattributed" bucket.
 */
export function phoneClientIp(req: { headers: Record<string, any>; ip?: string; socket?: any }, env: Env = process.env): string | null {
  const d = clientIpDetails(req as any, env)
  return d.source === "gateway_signed" || d.source === "storefront_signed" || d.source === "trusted_header" ? d.ip : null
}

/** Sliding 10-minute window from two fixed buckets (current fully, previous weighted by the part still inside). */
const BURST_S = 600
const burstKeys = (now = Date.now()) => {
  const i = Math.floor(now / (BURST_S * 1000))
  return { cur: `g:burst:${i}`, prev: `g:burst:${i - 1}`, weight: 1 - (now - i * BURST_S * 1000) / (BURST_S * 1000) }
}
export async function burstEstimate(c: C) {
  const k = burstKeys()
  const n = await counters().read(c, [k.cur, k.prev])
  return (n[k.cur] ?? 0) + (n[k.prev] ?? 0) * k.weight
}

/**
 * App Check is not demanded of a request that sends no token when ALL hold: shopper purpose (merchant/app phone sign-in is
 * never relaxed), a fictional test number (FICTIONAL_TEST_NUMBER; a real number listed in FIREBASE_TEST_PHONE_NUMBERS does
 * not qualify) that is also a CONFIGURED test number (configuredTestNumber), mode "qa" or "on" (production runs "1"), and a QA
 * context (customer-auth-v2.ts inQaContext: a test business's publishable key or a signed QA link; set in both modes by qa-context.ts). Why this is safe: a fictional number never sends an SMS (Firebase answers with its fixed code), has its own
 * capped counters (the "t" scope and TEST_DAILY_CAP, untouched), and its verification only satisfies checkout for carts made
 * up entirely of test businesses (checkout-policy.ts qaPhoneContactVerified). Automated QA clients cannot mint an App Check
 * token. A token that IS sent is still verified (checkAppCheck): an invalid one is refused.
 */
const appCheckExempt = (purpose: PhonePurpose, e164: string, testNumber: boolean, env: Env) =>
  purpose === "shopper" && testNumber && FICTIONAL_TEST_NUMBER.test(e164) && configuredTestNumber(e164, env as any)
  && (customerAuthV2Mode(env) === "qa" || customerAuthV2Mode(env) === "on") && inQaContext()

/** Condition 6: the exemption is visible. One log line per use under mode "on" (admin phone status shows it too: admin.ts qa_exemption). */
const noteExemption = (c: C, e164: string, step: "start" | "verify", env: Env) => {
  if (customerAuthV2Mode(env) !== "on") return
  try { c.resolve("logger")?.info?.(`[sedra] shopper phone ${step}: App Check exemption used under SEDRA_CUSTOMER_AUTH_V2=1 (QA context, configured fictional test number ${e164.slice(0, 5)}***${e164.slice(-2)}, no SMS)`) } catch { /* logging must not fail the request */ }
}

export type StartInput = { phone: string; country?: string | null; locale?: string | null; recaptcha: Captcha & { assessment_token?: string | null }; purpose?: PhonePurpose }
export type StartContext = { ip: string | null; appCheckHeader?: string | string[]; env?: Env }

export async function startPhoneSignIn(c: C, input: StartInput, ctx: StartContext) {
  const env = ctx.env ?? process.env
  const purpose: PhonePurpose = input.purpose ?? "shopper"
  const { mode, settings, breaker } = await currentPhoneMode(c, env, purpose)
  if (mode === "off") throw unavailable("phone_unavailable", "Phone sign-in is not available")
  // Only the fictional range is a test number (never an SMS); a real number listed anywhere is a real number.
  const phone = parseShopperPhone(input.phone, input.country, env, settings.extra_countries)
  if (mode === "test_only" && !phone.test_number) {
    // Real numbers only once production SMS is activated; until then nothing is ever sent to a real number.
    if (breakerOpen(breaker)) throw unavailable("phone_sms_paused")
    throw unavailable("phone_test_only", "Phone sign-in is not available yet. Use another sign-in method.")
  }
  const exempt = appCheckExempt(purpose, phone.e164, phone.test_number, env)
  const appCheck = await checkAppCheck(ctx.appCheckHeader, env, { exemptWhenAbsent: exempt })
  if (exempt && !appCheck.token) noteExemption(c, phone.e164, "start", env)
  const real = mode === "production" && !phone.test_number
  if (real && (await burstEstimate(c)) >= settings.burst_limit) {
    await openBreaker(c, settings.breaker_minutes, `${settings.burst_limit} SMS confirmed within 10 minutes`)
    throw unavailable("phone_sms_paused")
  }

  // Abuse limits (test numbers in their own scope: they never touch the real counters or budget), in three steps so
  // that junk requests cannot lock out a victim's number (security review of #80, findings 2 and 3):
  // 2a. per source: verified IP per hour and day, or the iOS app's App Attest bucket, or the ONE shared
  //     "unattributed" bucket. Given back if the request goes no further (no SMS was sent).
  const now = new Date()
  const scope = real ? "s" : "t"
  const source: Reservation[] = []
  const ipKey = ctx.ip ? hashKey(`ip:${ipBucket(ctx.ip)}`) : null
  const appKey = !ipKey && appCheck.verified && appCheck.app_id && /:ios:/.test(appCheck.app_id) ? hashKey(`app:${appCheck.app_id}`) : null
  if (ipKey) {
    source.push(
      { key: `${scope}:ip:${ipKey}:h`, limit: settings.per_ip_hour, windowEnd: inSeconds(3600) },
      { key: `${scope}:ip:${ipKey}:d:${utcDay(now)}`, limit: settings.per_ip_day, windowEnd: endOfUtcDay(now) },
    )
  } else if (appKey) {
    // An App Attest-backed iOS app has its own bucket per app id, separate from the unattributed one.
    source.push({ key: `${scope}:app:${appKey}:h`, limit: settings.attested_app_per_hour, windowEnd: inSeconds(3600) })
  } else source.push({ key: `${scope}:unattributed:h`, limit: settings.unattributed_per_hour, windowEnd: inSeconds(3600) })
  const sourceKeys = source.map((k) => k.key)
  const giveBack = (keys: string[]) => counters().refund(c, keys).catch(() => undefined)
  const sourceRefused = (k: string) => limited("ip_rate_limited", "Too many codes requested from this network. Try again later.", k.includes(":d:") ? 86_400_000 : 3600_000)
  const a = await counters().reserve(c, source)
  if (!a.ok) throw sourceRefused(a.key)

  // 2b. reCAPTCHA Enterprise assessment by Core (a token of its own; Firebase gets the other one). Every assessment
  //     Core requests is billed, so each one counts and is NEVER given back: per UTC day and month for the whole
  //     platform (inside the free 10,000 a month), and per source in Postgres (durable across instances).
  if (real) {
    const t = input.recaptcha.assessment_token
    if (!t || input.recaptcha.kind !== "enterprise") { await giveBack(sourceKeys); throw captchaFailed() }
    const assess: Reservation[] = [
      { key: `rc:d:${utcDay(now)}`, limit: settings.assessments_per_day, windowEnd: endOfUtcDay(now) },
      { key: `rc:m:${utcMonth(now)}`, limit: settings.assessments_per_month, windowEnd: endOfUtcMonth(now) },
      ...(ipKey
        ? [{ key: `rc:ip:${ipKey}:h`, limit: settings.assessments_per_ip_hour, windowEnd: inSeconds(3600) }, { key: `rc:ip:${ipKey}:d:${utcDay(now)}`, limit: settings.assessments_per_ip_day, windowEnd: endOfUtcDay(now) }]
        : appKey
        ? [{ key: `rc:app:${appKey}:h`, limit: settings.attested_app_per_hour, windowEnd: inSeconds(3600) }]
        : [
            // Requests without a verified IP can use only their own share of the platform's daily cap, so junk
            // traffic cannot use up the day's assessments and switch phone sign-in off for verified shoppers.
            { key: "rc:unattributed:h", limit: settings.assessments_unattributed_per_hour, windowEnd: inSeconds(3600) },
            { key: `rc:unattributed:d:${utcDay(now)}`, limit: settings.assessments_unattributed_per_day, windowEnd: endOfUtcDay(now) },
          ]),
    ]
    const ar = await counters().reserve(c, assess)
    if (!ar.ok) {
      await giveBack(sourceKeys)
      if (ar.key.startsWith("rc:d:") || ar.key.startsWith("rc:m:")) throw unavailable("sms_daily_limit_reached")
      throw sourceRefused(ar.key)
    }
    let r: Awaited<ReturnType<typeof assessRecaptcha>>
    try { r = await assessRecaptcha(t, env, input.recaptcha.client) } catch { await giveBack(sourceKeys); throw unavailable("provider_error", "The code could not be sent. Try again later or use another sign-in method.") }
    const hosts = (env.SEDRA_PHONE_RECAPTCHA_HOSTNAMES || "sedra.one,www.sedra.one").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)
    const hostOk = input.recaptcha.client !== "web" || (!!r.hostname && hosts.includes(r.hostname.toLowerCase()))
    if (!r.valid || r.action !== CORE_RECAPTCHA_ACTION || (r.score ?? 0) < settings.recaptcha_min_score || !hostOk) { await giveBack(sourceKeys); throw captchaFailed() }
  }

  // 2c. Per destination number, only AFTER the request passed reCAPTCHA: resend cooldown, per hour and per day.
  const p = hashKey(`p:${phone.e164}`)
  const perNumber: Reservation[] = [
    { key: `${scope}:cool:${p}`, limit: 1, windowEnd: inSeconds(settings.resend_cooldown_s) },
    { key: `${scope}:p:${p}:h`, limit: settings.per_phone_hour, windowEnd: inSeconds(3600) },
    { key: `${scope}:p:${p}:d:${utcDay(now)}`, limit: settings.per_phone_day, windowEnd: endOfUtcDay(now) },
  ]
  const pn = await counters().reserve(c, perNumber)
  if (!pn.ok) {
    await giveBack(sourceKeys)
    if (pn.key.includes(":cool:")) throw limited("resend_cooldown", "Wait a moment before asking for another code", settings.resend_cooldown_s * 1000)
    throw limited("phone_rate_limited", "Too many codes for this number. Try again later.", pn.key.endsWith(":h") ? 3600_000 : 86_400_000)
  }

  // 4. Spending budget: only the two shared budget keys in this reservation.
  const spend: Reservation[] = real
    ? [
        { key: `g:d:${utcDay(now)}`, limit: settings.daily_limit, windowEnd: endOfUtcDay(now) },
        { key: `g:m:${utcMonth(now)}`, limit: settings.monthly_limit, windowEnd: endOfUtcMonth(now) },
      ]
    : [{ key: `t:g:d:${utcDay(now)}`, limit: TEST_DAILY_CAP, windowEnd: endOfUtcDay(now) }]
  const r = await counters().reserve(c, spend)
  if (!r.ok) {
    // Nothing is sent: the source and per-number slots go back.
    await giveBack([...sourceKeys, ...perNumber.map((k) => k.key)])
    if (r.key.startsWith("g:m:")) throw unavailable("sms_monthly_limit_reached")
    throw unavailable("sms_daily_limit_reached")
  }
  if (Math.random() < 0.02) counters().prune(c).catch(() => undefined)

  // 5. Send.
  let sessionInfo: string
  try {
    sessionInfo = (await sendVerificationCode({ phone: phone.e164, captcha: input.recaptcha, locale: smsLocale(input.locale), appCheckToken: appCheck.token }, env)).sessionInfo
  } catch (e) {
    if (e instanceof ProviderRefusal && DEFINITELY_NOT_SENT.has(e.provider_code)) {
      // Firebase refused the request, so no SMS: give the spending budget back (abuse counters stay).
      await counters().refund(c, spend.map((s) => s.key)).catch(() => undefined)
      throw mapSendRefusal(e.provider_code)
    }
    throw unavailable("provider_error", "The code could not be sent. Try again later or use another sign-in method.")
  }
  if (real) {
    // Confirmed send: usage per country (cost estimate) and the sliding burst window.
    const b = burstKeys()
    await counters().reserve(c, [
      { key: b.cur, limit: null, windowEnd: inSeconds(2 * BURST_S + 60) },
      { key: `c:${phone.country}:d:${utcDay(now)}`, limit: null, windowEnd: inSeconds(40 * 86_400) },
      { key: `c:${phone.country}:m:${utcMonth(now)}`, limit: null, windowEnd: inSeconds(400 * 86_400) },
    ]).catch(() => undefined)
    // D15: usage against the monthly plan (50%, 80%, 100%) is recorded once per threshold and month.
    if (customerAuthV2()) {
      const used = (await counters().read(c, [`g:m:${utcMonth(now)}`]).catch(() => ({} as Record<string, number>)))[`g:m:${utcMonth(now)}`] ?? 0
      await reportSmsThresholds(c, used, now)
    }
  }
  const id = `pv_${crypto.randomBytes(18).toString("base64url")}`
  await kvSet(c, pvKey(id), { e164: phone.e164, country: phone.country, test_number: phone.test_number, sessionInfo, created_at: Date.now(), verified: null, purpose }, TTL_S)
  return { verification_id: id, phone_masked: `${"*".repeat(Math.max(0, phone.e164.length - 4))}${phone.e164.slice(-4)}`, country: phone.country, expires_in: TTL_S, resend_after_s: settings.resend_cooldown_s, code_length: 6 }
}

function mapSendRefusal(code: string) {
  if (code === "INVALID_PHONE_NUMBER" || code === "MISSING_PHONE_NUMBER") return new FouladError("invalid_input", "Enter a valid mobile number", { reason: "invalid_phone" })
  if (code.includes("RECAPTCHA") || code === "CAPTCHA_CHECK_FAILED" || code === "INVALID_APP_CREDENTIAL") return captchaFailed()
  if (code === "TOO_MANY_ATTEMPTS_TRY_LATER" || code === "QUOTA_EXCEEDED") return limited("provider_rate_limited", "Too many codes. Try again later.", 3600_000)
  // OPERATION_NOT_ALLOWED: phone sign-in disabled in Firebase, or the SMS region policy refuses the number.
  return unavailable("phone_unavailable", "Phone sign-in is not available")
}

export type VerifyInput = { verification_id: string; code?: string | null; choice?: Choice | null }
export type VerifyContext = { linkTo?: string | null; appCheckHeader?: string | string[]; env?: Env }

/**
 * Checks the code of a verification (attempt limits, Firebase, token verification, number match) and returns the
 * pending verification with its proof. Shared by shoppers (verifyPhoneSignIn) and merchants (verifyMerchantPhoneCode).
 */
async function checkPhoneCode(c: C, input: VerifyInput, ctx: VerifyContext, purpose: PhonePurpose) {
  const env = ctx.env ?? process.env
  const { mode, settings } = await currentPhoneMode(c, env, purpose)
  if (mode === "off") throw unavailable("phone_unavailable", "Phone sign-in is not available")
  const key = pvKey(String(input.verification_id ?? ""))
  const pv = await kvGet(c, key)
  // A verification made for the other purpose answers like an unknown one.
  if (!pv || (pv.purpose ?? "shopper") !== purpose) throw new FouladError("unauthenticated", "The code expired. Ask for a new one.", { reason: "code_expired" })
  if (mode === "test_only" && !pv.test_number) throw unavailable("phone_test_only", "Phone sign-in is not available yet. Use another sign-in method.")

  let proof = pv.verified as { firebase_uid: string } | null
  if (!proof) {
    const code = String(input.code ?? "")
    if (!/^\d{6}$/.test(code)) throw new FouladError("invalid_input", "Enter the 6-digit code", { reason: "invalid_code_format" })
    // App Check on verify too (Firebase enforcement covers signInWithPhoneNumber; Core forwards the token).
    const exempt = appCheckExempt(purpose, String(pv.e164), !!pv.test_number, env)
    const appCheck = await checkAppCheck(ctx.appCheckHeader, env, { exemptWhenAbsent: exempt })
    if (exempt && !appCheck.token) noteExemption(c, String(pv.e164), "verify", env)
    const ph = hashKey(`p:${pv.e164}`)
    const attemptKey = `a:${sha(String(input.verification_id))}`
    const failKey = `f:${ph}:d:${utcDay()}`
    // Both limits are reserved atomically BEFORE the code is checked (parallel guesses cannot exceed them); a right
    // code gives the daily wrong-code slot back.
    const att = await counters().reserve(c, [
      { key: attemptKey, limit: settings.verify_attempts, windowEnd: inSeconds(TTL_S) },
      { key: failKey, limit: settings.verify_failures_per_phone_day, windowEnd: endOfUtcDay() },
    ])
    if (!att.ok) {
      if (att.key === attemptKey) await kvDel(c, key)
      throw new FouladError("unauthenticated", att.key === attemptKey ? "Too many attempts. Ask for a new code." : "Too many wrong codes for this number today. Try again tomorrow.", { reason: "too_many_attempts" })
    }
    let idToken: string
    try {
      idToken = (await signInWithPhoneNumber(pv.sessionInfo, code, appCheck.token, env)).idToken
    } catch (e) {
      if (e instanceof ProviderRefusal && e.provider_code === "INVALID_CODE") {
        const used = (await counters().read(c, [attemptKey]))[attemptKey] ?? settings.verify_attempts
        throw new FouladError("unauthenticated", "That code is not right", { reason: "invalid_code", attempts_left: Math.max(0, settings.verify_attempts - used) })
      }
      await counters().refund(c, [failKey]).catch(() => undefined)
      if (e instanceof ProviderRefusal && (e.provider_code === "SESSION_EXPIRED" || e.provider_code === "INVALID_SESSION_INFO" || e.provider_code === "MISSING_CODE")) {
        await kvDel(c, key)
        throw new FouladError("unauthenticated", "The code expired. Ask for a new one.", { reason: "code_expired" })
      }
      throw unavailable("provider_error", "The code could not be checked. Try again later.")
    }
    await counters().refund(c, [failKey]).catch(() => undefined)
    // Defence in depth: the token Firebase returned is verified like any phone token (signature, project, recent
    // confirmation, one-time use), and must be for the number Core sent the code to.
    const verified = await verifyToken(idToken, c)
    if (verified.phone !== pv.e164) throw new FouladError("unauthenticated", "The verification does not match this number", { reason: "phone_mismatch" })
    proof = { firebase_uid: verified.subject }
    await kvSet(c, key, { ...pv, verified: proof }, Math.max(1, Math.ceil((pv.created_at + TTL_S * 1000 - Date.now()) / 1000)))
  }
  return { pv, proof, mode, settings, key }
}

/**
 * Merchant phone verification through Core (sign-in and /me/phone, provider "sedra" in onboarding/phone.ts): checks
 * the code and returns what the merchant flow needs. The verification is used once.
 */
export async function verifyMerchantPhoneCode(c: C, input: { verification_id: string; code: string }, ctx: VerifyContext) {
  const { pv, proof, mode, key } = await checkPhoneCode(c, { verification_id: input.verification_id, code: input.code }, ctx, "merchant")
  await kvDel(c, key)
  return { e164: pv.e164 as string, country: (pv.country as string) ?? null, firebase_uid: proof.firebase_uid, test_number: !!pv.test_number || FICTIONAL_TEST_NUMBER.test(pv.e164), production: mode === "production" }
}

export async function verifyPhoneSignIn(c: C, input: VerifyInput, ctx: VerifyContext) {
  const { pv, proof, mode, settings, key } = await checkPhoneCode(c, input, ctx, "shopper")
  try {
    const testNumber = !!pv.test_number || FICTIONAL_TEST_NUMBER.test(pv.e164)
    const out = await phoneSignIn(c, { e164: pv.e164, country: pv.country, firebase_uid: proof.firebase_uid, test_number: testNumber, production: mode === "production" }, { linkTo: ctx.linkTo ?? null, choice: input.choice ?? null, recycleAfterDays: settings.recycle_after_days })
    await kvDel(c, key)
    return { ...out, provider: "phone" }
  } catch (e: any) {
    // Waiting for the person's choice: the verification stays valid (no new SMS) until it expires.
    if (!["phone_reassignment_check", "phone_step_up_required"].includes(e?.details?.reason)) await kvDel(c, key)
    throw e
  }
}

/** Public configuration for the phone field (no internal reasons, no limits). */
export async function phoneConfig(c: C, hints: { country: string }, env: Env = process.env, purpose: PhonePurpose = "shopper") {
  const { mode, settings, qa_test_numbers_only } = await currentPhoneMode(c, env, purpose)
  // Merchant web pages (the MCP gateway phone page) activate App Check with the Firebase web app. Public values only;
  // this is App Check configuration, not Firebase Auth: the browser never sends or verifies an SMS itself.
  const web = purpose === "merchant" && env.FIREBASE_WEB_API_KEY && env.FIREBASE_WEB_APP_ID && env.FIREBASE_APP_CHECK_SITE_KEY
    ? { api_key: env.FIREBASE_WEB_API_KEY, app_id: env.FIREBASE_WEB_APP_ID, project_id: env.FIREBASE_PROJECT_ID ?? null, site_key: env.FIREBASE_APP_CHECK_SITE_KEY }
    : null
  return {
    status: mode,
    // Additive: true on a QA storefront (qa mode): the phone field is shown, and only Firebase test numbers (no SMS) are accepted.
    ...(qa_test_numbers_only ? { qa_test_numbers_only: true } : {}),
    countries: supportedPhoneCountries(settings.extra_countries).map(({ iso2, dial_code, name }) => ({ iso2, dial_code, name })),
    default_country: phoneCountry(hints.country, settings.extra_countries)?.iso2 ?? "BH",
    code_length: 6,
    resend_after_s: settings.resend_cooldown_s,
    // Two tokens from the same site key: `assessment_token` with action sedra_phone_start (Core assesses it) and
    // `token` with action sendVerificationCode (Firebase checks it). A token can be assessed only once.
    // ios_site_key (additive): the iOS reCAPTCHA Enterprise key, so the app does not compile one in; null = phone not available on iOS.
    recaptcha: { version: "enterprise" as const, site_key: env.SEDRA_PHONE_RECAPTCHA_SITE_KEY || null, ios_site_key: env.SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY || null, action: "sendVerificationCode", assessment_action: CORE_RECAPTCHA_ACTION },
    app_check: { required: appCheckRequired(env), header: "X-Firebase-AppCheck", ...(purpose === "merchant" ? { web } : {}) },
  }
}

/**
 * The unit a per-source limit counts. IPv4 is one address. An IPv6 subscriber controls a whole /64 and can rotate through
 * its addresses at will, so IPv6 is counted per /64 (security review of #80, finding 3). IPv4-mapped IPv6 counts as IPv4.
 */
export function ipBucket(ip: string): string {
  const v = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v)
  if (mapped) return mapped[1]
  if (!v.includes(":")) return v
  const [head, tail] = v.split("::")
  const h = head ? head.split(":") : []
  const t = tail !== undefined && tail ? tail.split(":") : []
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return v
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`
}
