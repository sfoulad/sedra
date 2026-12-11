import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { tenantFor } from "./tenant-access"
import type { Actor } from "./authz"
import { audit } from "./admin-audit"
import { maskEmail, maskPhone } from "./redact"
import { isProductionRuntime } from "./runtime-env"
import { sendEmail } from "./email"
import { profileRow } from "./business-profile"
import { counters, endOfUtcDay, hashKey, inSeconds, utcDay, type Reservation } from "./shopper-phone/counters"
import { parseShopperPhone } from "./shopper-phone/countries"
import { merchantCountryOf } from "./shopper-phone/merchant-country"
import { loadPhoneSmsSettings } from "./shopper-phone/settings"
import { startPhoneSignIn, verifyMerchantPhoneCode, type StartInput } from "./shopper-phone/flow"

/**
 * Business contact verification: proof that the business's public phone and email are reachable (merchant side; not
 * shopper sign-in). An additive signal on the business profile: it never changes commercial activation, business
 * verification or any gate. Owners and managers only; platform "Act as Business" sessions are refused (they cannot
 * receive the code, so they must not be able to mark a contact verified).
 *
 * What is verified is the business's OWN profile value (contact.phone, contact.email), read on the server: the client
 * never names the target. Verified state is stored in foulad_business_contact_verification and counts only while the
 * profile still holds that value (compared at read time and cleared when the profile changes, clearOnContactChange).
 *
 * Phone: the SMS goes through the existing Core flow (ADR 0018, purpose "merchant"): same App Check and reCAPTCHA
 * checks, same global SMS budget, country allowlist and test-only mode. Real SMS is OFF until the owner activates it,
 * so until then only configured fictional test numbers work and nothing is ever sent to a real number. Firebase owns
 * the SMS code; Core binds the verification id to this business and number.
 * Email: Core generates a 6-digit code, stores only an HMAC of it (bound to business, channel and address), and sends
 * it through email.ts sendEmail (the provider abstraction, budget and dev behaviour of every other email). The code is
 * never logged and never passed as `devCode`.
 *
 * Limits (Postgres counters, ADR 0018 store): a resend cooldown per business and channel, per business per hour and
 * day, per target address or number across all businesses (so one business cannot mail-bomb another's contact), and
 * wrong codes per business and channel per day. Each code allows 5 attempts, counted BEFORE comparing, with one
 * conditional UPDATE, so parallel guesses cannot exceed it. Confirmation consumes the challenge with one conditional
 * UPDATE, so a code works once (replay and parallel confirmations: exactly one wins).
 *
 * Flags, both default OFF: SEDRA_BUSINESS_EMAIL_OTP=1, SEDRA_BUSINESS_PHONE_OTP=1 (phone additionally needs the
 * merchant phone flow, SEDRA_PHONE_VERIFICATION=1, and follows its own test-only rules).
 */
type C = any
type Env = Record<string, string | undefined>
export type ContactChannel = "phone" | "email"
export const CONTACT_CHANNELS: readonly ContactChannel[] = ["phone", "email"]

export const CONTACT_OTP = {
  ttlSeconds: 600,
  maxAttempts: 5,
  cooldownSeconds: 60,
  perBusinessHour: 5,
  perBusinessDay: 10,
  perTargetHour: 3,
  perTargetDay: 5,
  wrongPerBusinessDay: 15,
  codeLength: 6,
} as const

const TABLE = "foulad_business_contact_verification"
export const contactOtpEnabled = (channel: ContactChannel, env: Env = process.env) =>
  (channel === "email" ? env.SEDRA_BUSINESS_EMAIL_OTP : env.SEDRA_BUSINESS_PHONE_OTP) === "1"

const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const newId = () => `bcv_${crypto.randomBytes(12).toString("hex")}`
const mask = (channel: ContactChannel, v: string) => (channel === "email" ? maskEmail(v) : maskPhone(v)) as string

/* ---------------------------------------------------------------- delivery */

export type OtpMessage = { channel: ContactChannel; to: string; code: string; locale: "en" | "ar"; tenantId: string }
/** How an email code leaves Core. The phone code is sent by the Core phone flow, never through here. */
export interface EmailOtpDelivery { send(c: C, m: OtpMessage): Promise<void> }

/** Default: the existing email provider abstraction (no provider configured: development logs without the code, production refuses). */
const providerDelivery: EmailOtpDelivery = {
  async send(c, m) {
    const minutes = Math.round(CONTACT_OTP.ttlSeconds / 60)
    const text = [
      `Your Sedra code to verify your business email is ${m.code}. It expires in ${minutes} minutes. If you did not ask for it, ignore this email.`,
      "",
      `رمز «سيدرا» لتأكيد البريد الإلكتروني لنشاطك التجاري هو ${m.code}. تنتهي صلاحيته خلال ${minutes} دقائق. إذا لم تطلبه فتجاهل هذه الرسالة.`,
    ].join("\n")
    // No devCode on purpose: the code must never reach a log.
    await sendEmail(c, { to: m.to, subject: "Sedra: verify your business email | سيدرا: تأكيد البريد الإلكتروني", text, tenantId: m.tenantId })
  },
}
let delivery: EmailOtpDelivery = providerDelivery
/** Tests only: replace the delivery (a recording fake). Pass null to restore the provider. */
export function setEmailOtpDeliveryForTests(d: EmailOtpDelivery | null) { delivery = d ?? providerDelivery }
export function recordingEmailDelivery() {
  const sent: OtpMessage[] = []
  return { sent, send: async (_c: C, m: OtpMessage) => { sent.push(m) } } satisfies EmailOtpDelivery & { sent: OtpMessage[] }
}

/* ---------------------------------------------------------------- normalisation and hashing */

const pepper = (env: Env = process.env) => {
  const s = env.APP_JWT_SECRET || env.JWT_SECRET
  if (s) return s
  if (isProductionRuntime(env)) throw new FouladError("unavailable", "Verification is not available right now", { reason: "otp_not_configured" })
  return "dev-only-jwt_secret"
}
/** HMAC of an email code, bound to the business, channel and address (a leaked hash is useless elsewhere). */
export const codeHash = (tenantId: string, channel: ContactChannel, target: string, code: string, env: Env = process.env) =>
  crypto.createHmac("sha256", pepper(env)).update(`sedra-business-contact-otp|${tenantId}|${channel}|${target}|${code}`).digest("hex")
const equalHex = (a: string, b: string) => {
  const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex")
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y)
}

export function normalizeEmail(raw: string) { return String(raw ?? "").trim().toLowerCase() }

async function phoneContext(c: C, tenantId: string, env: Env) {
  const country = await merchantCountryOf(c, tenantId)
  const extra = (await loadPhoneSmsSettings(c).catch(() => null))?.settings.extra_countries ?? []
  return { country, extra, env }
}
/** The number as E.164, or null when it cannot be verified by SMS (landline, unsupported country, unlisted test number). */
export async function normalizePhone(c: C, tenantId: string, raw: string, env: Env = process.env): Promise<string | null> {
  try {
    const x = await phoneContext(c, tenantId, env)
    return parseShopperPhone(raw, x.country, env, x.extra).e164
  } catch { return null }
}
async function normalizeTarget(c: C, tenantId: string, channel: ContactChannel, raw: string, env: Env) {
  if (channel === "email") return normalizeEmail(raw)
  const x = await phoneContext(c, tenantId, env)
  return parseShopperPhone(raw, x.country, env, x.extra).e164 // throws invalid_phone, not_a_mobile_number, ...
}

/* ---------------------------------------------------------------- rows (single conditional statements) */

type Row = { verified_value: string | null; verified_at: Date | null; verified_by: string | null; pending_target: string | null; pending_ref: string | null; pending_expires_at: Date | null; pending_attempts: number }
async function readRow(c: C, tenantId: string, channel: ContactChannel): Promise<Row | null> {
  const { rows } = await pg(c).raw(`select verified_value, verified_at, verified_by, pending_target, pending_ref, pending_expires_at, pending_attempts from ${TABLE} where tenant_id = ? and channel = ? and deleted_at is null`, [tenantId, channel])
  return rows[0] ?? null
}
async function ensureRow(c: C, tenantId: string, channel: ContactChannel) {
  await pg(c).raw(`insert into ${TABLE} (id, tenant_id, channel, created_at, updated_at) values (?, ?, ?, now(), now()) on conflict (tenant_id, channel) where deleted_at is null do nothing`, [newId(), tenantId, channel])
}
const clearPending = (c: C, tenantId: string, channel: ContactChannel, ref?: string) =>
  pg(c).raw(`update ${TABLE} set pending_target = null, pending_ref = null, pending_expires_at = null, pending_attempts = 0, pending_started_by = null, updated_at = now() where tenant_id = ? and channel = ? and deleted_at is null${ref ? " and pending_ref = ?" : ""}`, ref ? [tenantId, channel, ref] : [tenantId, channel])

/* ---------------------------------------------------------------- guards */

function guard(actor: Actor, channel: string, env: Env): ContactChannel {
  if (!CONTACT_CHANNELS.includes(channel as ContactChannel)) throw new FouladError("not_found", "Unknown contact channel", { reason: "unknown_channel" })
  const ch = channel as ContactChannel
  if (actor.type !== "user") throw new FouladError("forbidden", "Contact verification is done by a person in the Sedra app", { reason: "people_only" })
  if (actor.actingAs || actor.platformAdmin) throw new FouladError("forbidden", "A platform administrator cannot verify a business's contact details", { reason: "act_as_not_allowed" })
  if (!contactOtpEnabled(ch, env)) throw new FouladError("unavailable", "Contact verification is not available yet", { reason: "contact_otp_disabled", channel: ch })
  return ch
}

async function currentValue(c: C, tenantId: string, channel: ContactChannel): Promise<string> {
  const row = await profileRow(c, tenantId)
  const v = channel === "email" ? row?.contact_email : row?.contact_phone
  if (!v) throw new FouladError("conflict", `Save the business ${channel} in the business profile first`, { reason: "contact_value_missing", channel })
  return String(v)
}

const retryFor = (key: string) => (key.includes(":cool") ? CONTACT_OTP.cooldownSeconds * 1000 : key.endsWith(":h") ? 3_600_000 : 86_400_000)
function limitError(key: string) {
  if (key.includes(":cool")) return new FouladError("rate_limited", "Wait a moment before asking for another code", { reason: "resend_cooldown", retry_after_ms: retryFor(key) })
  return new FouladError("rate_limited", "Too many codes requested. Try again later.", { reason: "too_many_codes", retry_after_ms: retryFor(key) })
}

/* ---------------------------------------------------------------- start */

export type StartBody = { locale?: string | null; recaptcha?: StartInput["recaptcha"] | null }
export type RequestContext = { ip: string | null; appCheckHeader?: string | string[]; env?: Env }

export async function startContactVerification(c: C, actor: Actor, tenantRef: string, channelRaw: string, body: StartBody, ctx: RequestContext) {
  const env = ctx.env ?? process.env
  const t = await tenantFor(c, actor, tenantRef, "manager")
  const channel = guard(actor, channelRaw, env)
  const raw = await currentValue(c, t.id, channel)
  const target = await normalizeTarget(c, t.id, channel, raw, env)
  const existing = await readRow(c, t.id, channel)
  if (existing?.verified_value === target) throw new FouladError("conflict", "This contact is already verified", { reason: "already_verified", channel })
  if (channel === "email") pepper(env) // fail before any counter or send when production has no secret

  const now = new Date()
  const base = `bco:${t.id}:${channel}`
  const th = hashKey(`bco:${channel}:${target}`)
  const reserve: Reservation[] = [
    { key: `${base}:cool`, limit: 1, windowEnd: inSeconds(CONTACT_OTP.cooldownSeconds) },
    { key: `${base}:h`, limit: CONTACT_OTP.perBusinessHour, windowEnd: inSeconds(3600) },
    { key: `${base}:d:${utcDay(now)}`, limit: CONTACT_OTP.perBusinessDay, windowEnd: endOfUtcDay(now) },
    { key: `bco:t:${th}:h`, limit: CONTACT_OTP.perTargetHour, windowEnd: inSeconds(3600) },
    { key: `bco:t:${th}:d:${utcDay(now)}`, limit: CONTACT_OTP.perTargetDay, windowEnd: endOfUtcDay(now) },
  ]
  const r = await counters().reserve(c, reserve)
  if (!r.ok) throw limitError(r.key)
  const giveBack = () => counters().refund(c, reserve.map((k) => k.key)).catch(() => undefined)

  await ensureRow(c, t.id, channel)
  let ref: string
  // Once a message has left Core (an SMS is paid for, an email counted) NOTHING is refunded or dropped, whatever a
  // later write does: a sent message always stays counted.
  let delivered = false
  const locale = String(body.locale ?? "").toLowerCase().startsWith("ar") ? "ar" : "en"
  try {
    if (channel === "email") {
      const code = String(crypto.randomInt(0, 10 ** CONTACT_OTP.codeLength)).padStart(CONTACT_OTP.codeLength, "0")
      ref = codeHash(t.id, channel, target, code, env)
      await pg(c).raw(`update ${TABLE} set pending_target = ?, pending_ref = ?, pending_expires_at = ?, pending_attempts = 0, pending_started_by = ?, updated_at = now() where tenant_id = ? and channel = ? and deleted_at is null`, [target, ref, inSeconds(CONTACT_OTP.ttlSeconds), actor.id, t.id, channel])
      await delivery.send(c, { channel, to: target, code, locale, tenantId: t.id })
      delivered = true
    } else {
      if (!body.recaptcha) throw new FouladError("invalid_input", "A reCAPTCHA token is required to send an SMS", { reason: "recaptcha_required" })
      const sent = await startPhoneSignIn(c, { phone: raw, country: await merchantCountryOf(c, t.id), locale, recaptcha: body.recaptcha, purpose: "merchant" }, { ip: ctx.ip, appCheckHeader: ctx.appCheckHeader, env })
      delivered = true
      ref = sha(String(sent.verification_id))
      await pg(c).raw(`update ${TABLE} set pending_target = ?, pending_ref = ?, pending_expires_at = ?, pending_attempts = 0, pending_started_by = ?, updated_at = now() where tenant_id = ? and channel = ? and deleted_at is null`, [target, ref, inSeconds(CONTACT_OTP.ttlSeconds), actor.id, t.id, channel])
      await audit(c, actor, t.id, "business.contact_otp.start", "sensitive", { channel, target_masked: mask(channel, target) }, { sent: true })
      return { channel, target_masked: mask(channel, target), expires_in: CONTACT_OTP.ttlSeconds, resend_after_s: CONTACT_OTP.cooldownSeconds, code_length: CONTACT_OTP.codeLength, verification_id: sent.verification_id }
    }
  } catch (e) {
    if (delivered) throw e
    // The phone flow reports an unclear provider failure as provider_error and assumes the SMS was sent (ADR 0018): keep the slots.
    if ((e as any)?.details?.reason === "provider_error") throw e
    await giveBack()
    // Nothing was delivered: drop the challenge so a code that never left Core cannot be guessed.
    if (channel === "email") await pg(c).raw(`update ${TABLE} set pending_target = null, pending_ref = null, pending_expires_at = null, pending_attempts = 0, updated_at = now() where tenant_id = ? and channel = ? and pending_ref = ? and deleted_at is null`, [t.id, channel, ref!]).catch(() => undefined)
    throw e
  }
  await audit(c, actor, t.id, "business.contact_otp.start", "sensitive", { channel, target_masked: mask(channel, target) }, { sent: true })
  return { channel, target_masked: mask(channel, target), expires_in: CONTACT_OTP.ttlSeconds, resend_after_s: CONTACT_OTP.cooldownSeconds, code_length: CONTACT_OTP.codeLength }
}

/* ---------------------------------------------------------------- confirm */

export type ConfirmBody = { code: string; verification_id?: string | null }
const PHONE_FLOW_INVALID = new Set(["invalid_code", "invalid_code_format", "code_expired", "too_many_attempts"])

export async function confirmContactVerification(c: C, actor: Actor, tenantRef: string, channelRaw: string, body: ConfirmBody, ctx: Pick<RequestContext, "appCheckHeader" | "env">) {
  const env = ctx.env ?? process.env
  const t = await tenantFor(c, actor, tenantRef, "manager")
  const channel = guard(actor, channelRaw, env)
  const fail = async (e: FouladError) => { await audit(c, actor, t.id, "business.contact_otp.confirm", "sensitive", { channel }, { verified: false, reason: (e as any).details?.reason ?? null }); throw e }
  const code = String(body.code ?? "")
  if (!/^\d{6}$/.test(code)) return fail(new FouladError("invalid_input", "Enter the 6-digit code", { reason: "invalid_code_format" }))

  // Wrong-code allowance per business and channel per day, reserved before comparing (given back on a right code).
  const wrongKey = `bco:${t.id}:${channel}:wrong:d:${utcDay()}`
  const wrong = await counters().reserve(c, [{ key: wrongKey, limit: CONTACT_OTP.wrongPerBusinessDay, windowEnd: endOfUtcDay() }])
  if (!wrong.ok) return fail(new FouladError("rate_limited", "Too many wrong codes today. Try again tomorrow.", { reason: "too_many_attempts", retry_after_ms: 86_400_000 }))

  // One attempt is claimed atomically BEFORE the code is compared, so parallel guesses cannot exceed the cap.
  const { rows } = await pg(c).raw(
    `update ${TABLE} set pending_attempts = pending_attempts + 1, updated_at = now() where tenant_id = ? and channel = ? and deleted_at is null and pending_ref is not null and pending_expires_at > now() and pending_attempts < ? returning pending_target, pending_ref, pending_attempts`,
    [t.id, channel, CONTACT_OTP.maxAttempts]
  )
  if (!rows.length) {
    await counters().refund(c, [wrongKey]).catch(() => undefined)
    const row = await readRow(c, t.id, channel)
    if (row?.pending_ref && new Date(row.pending_expires_at as any) > new Date()) {
      await clearPending(c, t.id, channel, row.pending_ref)
      return fail(new FouladError("rate_limited", "Too many attempts. Ask for a new code.", { reason: "too_many_attempts" }))
    }
    return fail(new FouladError("invalid_input", "The code expired. Ask for a new one.", { reason: "code_expired" }))
  }
  const claimed = rows[0] as { pending_target: string; pending_ref: string; pending_attempts: number }
  const left = Math.max(0, CONTACT_OTP.maxAttempts - claimed.pending_attempts)
  const wrongCode = async () => {
    if (left === 0) await clearPending(c, t.id, channel, claimed.pending_ref)
    return fail(new FouladError("invalid_input", "That code is not right", { reason: "code_invalid", attempts_remaining: left }))
  }

  if (channel === "email") {
    if (!equalHex(codeHash(t.id, channel, claimed.pending_target, code, env), claimed.pending_ref)) return wrongCode()
  } else {
    const vid = String(body.verification_id ?? "")
    if (!vid || !equalHex(sha(vid), claimed.pending_ref)) return wrongCode()
    try {
      const proof = await verifyMerchantPhoneCode(c, { verification_id: vid, code }, { appCheckHeader: ctx.appCheckHeader, env })
      if (proof.e164 !== claimed.pending_target) return fail(new FouladError("invalid_input", "The verification does not match this number", { reason: "phone_mismatch" }))
    } catch (e: any) {
      const r = e instanceof FouladError ? (e.details as any)?.reason : undefined
      if (typeof r === "string" && PHONE_FLOW_INVALID.has(r)) {
        if (r === "code_expired") { await clearPending(c, t.id, channel, claimed.pending_ref); return fail(new FouladError("invalid_input", "The code expired. Ask for a new one.", { reason: "code_expired" })) }
        if (r === "too_many_attempts") { await clearPending(c, t.id, channel, claimed.pending_ref); return fail(new FouladError("rate_limited", "Too many attempts. Ask for a new code.", { reason: "too_many_attempts" })) }
        return wrongCode()
      }
      await counters().refund(c, [wrongKey]).catch(() => undefined)
      throw e
    }
  }

  // The profile must still hold the number or address the code was sent to.
  const stillCurrent = await currentValue(c, t.id, channel).then((v) => normalizeTarget(c, t.id, channel, v, env)).catch(() => null)
  if (stillCurrent !== claimed.pending_target) {
    await clearPending(c, t.id, channel, claimed.pending_ref)
    return fail(new FouladError("conflict", "The business contact changed after the code was sent. Ask for a new code.", { reason: "contact_changed" }))
  }
  // Consume: exactly one confirmation can win this statement (replays and parallel confirmations find no pending code).
  const won = await pg(c).raw(
    `update ${TABLE} set verified_value = pending_target, verified_at = now(), verified_by = ?, pending_target = null, pending_ref = null, pending_expires_at = null, pending_attempts = 0, pending_started_by = null, updated_at = now() where tenant_id = ? and channel = ? and deleted_at is null and pending_ref = ? and pending_expires_at > now() returning verified_value, verified_at`,
    [actor.id, t.id, channel, claimed.pending_ref]
  )
  if (!won.rows.length) {
    await counters().refund(c, [wrongKey]).catch(() => undefined)
    return fail(new FouladError("invalid_input", "The code expired. Ask for a new one.", { reason: "code_expired" }))
  }
  await counters().refund(c, [wrongKey]).catch(() => undefined)
  await audit(c, actor, t.id, "business.contact_otp.confirm", "sensitive", { channel, target_masked: mask(channel, claimed.pending_target) }, { verified: true })
  return { channel, verified: true, verified_value: won.rows[0].verified_value as string, verified_at: new Date(won.rows[0].verified_at).toISOString() }
}

/* ---------------------------------------------------------------- state (read) and change hook */

export type ChannelState = { verified: boolean; verified_at: string | null; verified_value: string | null; pending: { expires_at: string; attempts_remaining: number } | null; available: boolean }
export type ContactVerificationView = {
  phone_verified_at: string | null; phone_verified_value: string | null
  email_verified_at: string | null; email_verified_value: string | null
  phone: ChannelState; email: ChannelState
}
const EMPTY = (available: boolean): ChannelState => ({ verified: false, verified_at: null, verified_value: null, pending: null, available })

/**
 * The verified state for the business profile (additive). A channel is verified only while the profile's current
 * value is still the verified one. Never throws: without the table or on any error the contact reads as unverified.
 */
export async function contactVerificationView(c: C, tenantId: string, env: Env = process.env): Promise<ContactVerificationView> {
  // Both channels off (the default): no database access at all on every profile read.
  const flags = { phone: contactOtpEnabled("phone", env), email: contactOtpEnabled("email", env) }
  const out: ContactVerificationView = { phone_verified_at: null, phone_verified_value: null, email_verified_at: null, email_verified_value: null, phone: EMPTY(flags.phone), email: EMPTY(flags.email) }
  if (!flags.phone && !flags.email) return out
  try {
    const profile = await profileRow(c, tenantId)
    for (const channel of CONTACT_CHANNELS) {
      const row = await readRow(c, tenantId, channel)
      if (!row) continue
      const current = channel === "email" ? profile?.contact_email : profile?.contact_phone
      let normal: string | null = null
      if (current) normal = channel === "email" ? normalizeEmail(current) : await normalizePhone(c, tenantId, current, env)
      const st = out[channel]
      if (row.verified_value && normal && row.verified_value === normal) {
        st.verified = true; st.verified_value = row.verified_value; st.verified_at = new Date(row.verified_at as any).toISOString()
        out[`${channel}_verified_value`] = st.verified_value; out[`${channel}_verified_at`] = st.verified_at
      }
      if (row.pending_ref && row.pending_expires_at && new Date(row.pending_expires_at) > new Date() && normal && row.pending_target === normal) {
        st.pending = { expires_at: new Date(row.pending_expires_at).toISOString(), attempts_remaining: Math.max(0, CONTACT_OTP.maxAttempts - Number(row.pending_attempts ?? 0)) }
      }
    }
  } catch { /* unverified */ }
  return out
}

/** The state for GET .../profile/contact-verification (viewers and above). */
export async function contactVerificationFor(c: C, actor: Actor, tenantRef: string) {
  const t = await tenantFor(c, actor, tenantRef, "viewer")
  return { tenant_id: t.id, ...(await contactVerificationView(c, t.id)) }
}

/**
 * Called when the profile contact changes: a verified value or open challenge for a different number or address is
 * cleared at once (the read-time comparison already hides it; this also stops a later A -> B -> A from reviving it).
 * `patch` holds only the keys the update touched; null clears.
 */
export async function clearOnContactChange(c: C, tenantId: string, patch: { phone?: string | null; email?: string | null }, env: Env = process.env) {
  for (const channel of CONTACT_CHANNELS) {
    const raw = patch[channel]
    if (raw === undefined) continue
    const next = raw ? (channel === "email" ? normalizeEmail(raw) : await normalizePhone(c, tenantId, raw, env)) : null
    await pg(c).raw(
      `update ${TABLE} set verified_value = case when verified_value is distinct from ?::text then null else verified_value end, verified_at = case when verified_value is distinct from ?::text then null else verified_at end, verified_by = case when verified_value is distinct from ?::text then null else verified_by end, pending_target = case when pending_target is distinct from ?::text then null else pending_target end, pending_ref = case when pending_target is distinct from ?::text then null else pending_ref end, pending_expires_at = case when pending_target is distinct from ?::text then null else pending_expires_at end, pending_attempts = case when pending_target is distinct from ?::text then 0 else pending_attempts end, updated_at = now() where tenant_id = ? and channel = ? and deleted_at is null and (verified_value is distinct from ?::text or pending_target is distinct from ?::text)`,
      [next, next, next, next, next, next, next, tenantId, channel, next, next]
    )
  }
}
