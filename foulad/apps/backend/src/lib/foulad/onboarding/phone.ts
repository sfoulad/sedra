import crypto from "crypto"
import { disablePushForSessions } from "../push-devices"
import { endActAsGrantsForSessions } from "../act-as-end"
import { keyLockdown } from "../shopper-phone/key-probe"
import { parsePhoneNumberFromString } from "libphonenumber-js/max"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { verifyJwt, issueSession } from "../app-auth"
import { devSessionsRestricted } from "../test-accounts"
import { QA_SESSION_PROVIDER, testCredential, testCredentialsEnabled } from "../qa-auth"
import { maskPhone } from "../redact"
import { notifyUsers } from "../push"
import { kvClaimOnce, kvCount, kvGet, kvIncr, kvIncrLocked } from "./kv"
import { phoneMode, verifyMerchantPhoneCode } from "../shopper-phone/flow"
import { phoneSmsSnapshot } from "../shopper-phone/settings"

/**
 * Verified mobile numbers for Sedra merchant accounts (owners, managers, employees).
 *
 * Sedra is the authoritative identity system; a phone verification provider only proves that the person controls
 * the number right now. Providers are replaceable (PhoneVerifier). Today:
 * - firebase: Firebase Authentication phone ID token (Spark plan; SMS codes, resend timing and per-number SMS
 *   quotas are enforced by Firebase). Enabled by FIREBASE_PROJECT_ID + SEDRA_PHONE_VERIFICATION=1.
 * - dev: automated tests only; developer secret plus a number in the fictional range +1 NXX 555-01XX.
 * Server-side protections: token signature/issuer/audience, a recent sign-in (10 minutes), one-time use of each
 * token, failed-attempt and daily limits per account, one active owner per number (no shared numbers, no takeover).
 */
type C = any
const svc = (c: C) => c.resolve(ONBOARDING_MODULE)
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
export const FICTIONAL_TEST_NUMBER = /^\+1[2-9]\d{2}55501\d{2}$/
const MAX_TOKEN_AGE_S = 600
const MAX_FAILURES_15M = 5
const MAX_CHANGES_24H = 5

export type PhoneProof = { provider: string; subject: string | null; phone_e164: string; country: string | null; credential?: "dev" | "qa" }
export interface PhoneVerifier { id: string; enabled(): boolean; production: boolean; verify(input: any, c?: C): Promise<PhoneProof> }

export function normalizePhone(raw: string, defaultCountry?: string): { e164: string; country: string | null } {
  const s = String(raw ?? "").trim()
  if (FICTIONAL_TEST_NUMBER.test(s.replace(/[\s()-]/g, ""))) return { e164: s.replace(/[\s()-]/g, ""), country: "US" }
  const p = parsePhoneNumberFromString(s, (defaultCountry as any) || undefined)
  if (!p || !p.isValid()) throw new FouladError("invalid_input", "Enter a valid mobile number with its country code", { reason: "invalid_phone" })
  const type = p.getType()
  if (type && !["MOBILE", "FIXED_LINE_OR_MOBILE"].includes(type)) throw new FouladError("invalid_input", "Use a mobile number that can receive text messages", { reason: "not_a_mobile_number" })
  return { e164: p.number, country: p.country ?? null }
}

const firebase: PhoneVerifier = {
  id: "firebase",
  production: true,
  enabled: () => !!process.env.FIREBASE_PROJECT_ID && process.env.SEDRA_PHONE_VERIFICATION === "1",
  async verify(i: { id_token?: string }) {
    const project = process.env.FIREBASE_PROJECT_ID
    // Never verify without a pinned audience (a missing project id would accept any Firebase project's token).
    if (!project) throw new FouladError("conflict", "Phone verification is not available yet", { reason: "provider_not_configured" })
    if (!i?.id_token || typeof i.id_token !== "string" || i.id_token.length > 4096) throw new FouladError("invalid_input", "Phone verification token required", { reason: "token_required" })
    let claims: any
    try {
      claims = await verifyJwt(i.id_token, "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", { issuer: `https://securetoken.google.com/${project}`, audience: project })
    } catch (e: any) {
      throw new FouladError("unauthenticated", "The phone verification could not be confirmed. Try again.", { reason: "invalid_token" })
    }
    if (claims.firebase?.sign_in_provider !== "phone" || !claims.phone_number) throw new FouladError("unauthenticated", "This is not a phone verification", { reason: "not_phone_token" })
    const authTime = Number(claims.auth_time ?? 0)
    if (!authTime || Date.now() / 1000 - authTime > MAX_TOKEN_AGE_S) throw new FouladError("unauthenticated", "The code was confirmed too long ago. Verify again.", { reason: "verification_too_old" })
    const n = normalizePhone(String(claims.phone_number))
    // ADR 0018: real numbers are verified only through Core-sent SMS (provider "sedra"), which enforces the shared
    // SMS budget. A token for a real number obtained by calling Firebase directly would skip it.
    if (!FICTIONAL_TEST_NUMBER.test(n.e164)) throw new FouladError("conflict", "Update the app to verify your mobile number", { reason: "phone_flow_required" })
    return { provider: "firebase", subject: String(claims.sub), phone_e164: n.e164, country: n.country }
  },
}

const dev: PhoneVerifier = {
  id: "dev",
  production: false,
  // Development secret locally, QA secret anywhere (qa-auth.ts); production never accepts the development secret.
  enabled: () => testCredentialsEnabled(),
  async verify(i: { secret?: string; phone?: string }) {
    const credential = testCredential(i?.secret)
    if (!credential) throw new FouladError("unauthenticated", "Invalid developer secret", { reason: "invalid_token" })
    const p = String(i?.phone ?? "").replace(/[\s()-]/g, "")
    // Always limited to the fictional range, so developer verification can never claim a real person's number.
    if (!FICTIONAL_TEST_NUMBER.test(p)) throw new FouladError("forbidden", "Developer verification only accepts fictional test numbers (+1 NXX 555-01XX)", { reason: "test_numbers_only" })
    return { provider: "dev", subject: `dev:${p}`, phone_e164: p, country: "US", credential }
  },
}

/**
 * Core-sent SMS (ADR 0018, owner decision 2026-11-30): the code is sent by POST /sedra/app/auth/phone/start through
 * the same flow, limits and global SMS budget as shopper sign-in, and checked here with
 * `{ verification_id, code, app_check? }`. Production follows the shared SMS activation (shopper-phone/settings.ts).
 */
const sedra: PhoneVerifier = {
  id: "sedra",
  production: true,
  enabled: () => !!process.env.FIREBASE_PROJECT_ID && process.env.SEDRA_PHONE_VERIFICATION === "1" && !!process.env.FIREBASE_AUTH_SERVER_API_KEY,
  async verify(i: { verification_id?: string; code?: string; app_check?: string | null }, c?: C) {
    if (!c) throw new FouladError("internal", "Phone verification needs the container")
    if (typeof i?.verification_id !== "string" || typeof i?.code !== "string") throw new FouladError("invalid_input", "Verification id and code required", { reason: "code_required" })
    const r = await verifyMerchantPhoneCode(c, { verification_id: i.verification_id, code: i.code }, { appCheckHeader: i.app_check ?? undefined })
    return { provider: "sedra", subject: r.firebase_uid, phone_e164: r.e164, country: r.country }
  },
}

const verifiers = new Map<string, PhoneVerifier>([[sedra.id, sedra], [firebase.id, firebase], [dev.id, dev]])
export function registerPhoneVerifier(v: PhoneVerifier) { verifiers.set(v.id, v) }

export function phoneProviderStatus() {
  const live = [...verifiers.values()].filter((v) => v.enabled())
  // Real numbers: only Core-sent SMS ("sedra"), and only when the sending path itself would send to real numbers:
  // phoneMode(..., "merchant") is the one production rule (owner switch, server key, reCAPTCHA key, storefront IP
  // secret, SMS activation within limits, breaker closed, public-key lockdown proven; ADR 0018). Readiness can then
  // never say "production" while start answers test_only. The "firebase" client token is for fictional numbers only.
  const snap = phoneSmsSnapshot()
  const production = live.some((v) => v.id === "sedra") && !!snap &&
    phoneMode(process.env, snap, { open_until: snap.breaker_open_until } as any, keyLockdown(), "merchant").mode === "production"
  return {
    providers: live.filter((v) => v.id !== "dev").map((v) => v.id),
    /** Real numbers can be verified (Core-sent SMS is configured, activated and within limits). */
    production,
    test_only: !production,
  }
}

/** Abuse counters fail closed: with the shared cache (Redis) failing, verification is refused (503), never counted in memory. */
const proofLimitsDown = (_e: unknown) =>
  new FouladError("unavailable", "Phone verification is temporarily unavailable. Try again later.", { reason: "phone_unavailable" })

/** Verifies a provider proof with abuse protection (failed attempts per account and per IP, one-time tokens). */
export async function verifyProof(c: C, providerId: string, input: any, who: { userId?: string | null; ip?: string | null }) {
  const v = verifiers.get(providerId)
  if (!v || !v.enabled()) throw new FouladError("conflict", "Phone verification is not available yet", { reason: "provider_not_configured" })
  const failKey = `sedra:phone:fail:${who.userId ?? `ip:${sha(String(who.ip ?? ""))}`}`
  let failures: number
  try { failures = await kvCount(c, failKey, true) } catch (e) { throw proofLimitsDown(e) }
  if (failures >= MAX_FAILURES_15M) throw new FouladError("rate_limited", "Too many failed attempts. Try again in 15 minutes.", { reason: "too_many_attempts", retry_after_ms: 15 * 60_000 })
  // One marker per token, shared with shopper phone sign-in (customer-auth.ts phoneTokenUsedKey), claimed atomically.
  const tokenKey = `sedra:phone:used:${sha(String(input?.id_token ?? JSON.stringify(input ?? {})))}`
  try {
    if (providerId !== "dev" && (await kvGet(c, tokenKey))) throw new FouladError("unauthenticated", "This verification was already used. Verify again.", { reason: "token_reused" })
    const proof = await v.verify(input, c)
    if (providerId !== "dev" && !(await kvClaimOnce(c, tokenKey, 3600))) throw new FouladError("unauthenticated", "This verification was already used. Verify again.", { reason: "token_reused" })
    if (devSessionsRestricted() && providerId === "dev" && !FICTIONAL_TEST_NUMBER.test(proof.phone_e164)) throw new FouladError("forbidden", "Test numbers only", { reason: "test_numbers_only" })
    return proof
  } catch (e) {
    if (e instanceof FouladError && (e.code === "unauthenticated" || e.code === "forbidden")) {
      try { await kvIncrLocked(c, failKey, 15 * 60, true) } catch (e2) { throw proofLimitsDown(e2) }
    }
    throw e
  }
}

export async function activePhone(c: C, userId: string) {
  const [row] = await svc(c).listPhoneVerifications({ user_id: userId, status: "active" }, { take: 1, order: { verified_at: "DESC" } })
  return row ?? null
}

export function phoneView(row: any | null) {
  return row
    ? { verified: true, phone_masked: maskPhone(row.phone_e164), country: row.country_code, verified_at: row.verified_at, provider: row.provider }
    : { verified: false, phone_masked: null, country: null, verified_at: null, provider: null }
}

async function auditPhone(c: C, userId: string, action: string, detail: Record<string, unknown>) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: "user", actor_id: userId, tenant_id: null, capability: action, action_class: "sensitive", status: "success", channel: "app",
      input_redacted: detail as any, result_summary: null, duration_ms: 0,
    })
  } catch {}
}

/**
 * Attaches a verified number to the signed-in account. Same number again: nothing to do. A different number replaces
 * the old one (verifying only the new number; the old number is not needed), other sessions are signed out and the
 * person is notified. A number actively used by another account is refused (phone_in_use).
 */
export async function attachVerifiedPhone(c: C, userId: string, proof: PhoneProof, currentSessionId?: string | null) {
  const s = svc(c)
  const [taken] = await s.listPhoneVerifications({ phone_e164: proof.phone_e164, status: "active" }, { take: 1 })
  if (taken && taken.user_id !== userId) {
    await auditPhone(c, userId, "account.phone.conflict", { phone: maskPhone(proof.phone_e164) })
    throw new FouladError("conflict", "This mobile number is already verified on another Sedra account", { reason: "phone_in_use" })
  }
  const current = await activePhone(c, userId)
  if (current && current.phone_e164 === proof.phone_e164) {
    await s.updatePhoneVerifications({ id: current.id, verified_at: new Date(), provider: proof.provider, provider_subject: proof.subject })
    return { changed: false, phone: phoneView({ ...current, verified_at: new Date(), provider: proof.provider }) }
  }
  if (current) {
    const changes = await kvIncr(c, `sedra:phone:changes:${userId}`, 24 * 3600)
    if (changes > MAX_CHANGES_24H) throw new FouladError("rate_limited", "Too many number changes today. Try again tomorrow.", { reason: "too_many_changes" })
    await s.updatePhoneVerifications({ id: current.id, status: "replaced", replaced_at: new Date(), reason: "changed_by_user" })
  }
  let row
  try {
    row = await s.createPhoneVerifications({ user_id: userId, phone_e164: proof.phone_e164, country_code: proof.country, provider: proof.provider, provider_subject: proof.subject, status: "active", verified_at: new Date() })
  } catch (e: any) {
    // Lost a race for the same number (unique active index).
    if (current) await s.updatePhoneVerifications({ id: current.id, status: "active", replaced_at: null, reason: null })
    throw new FouladError("conflict", "This mobile number is already verified on another Sedra account", { reason: "phone_in_use" })
  }
  if (current) {
    // Session security: keep this device signed in, sign out every other session of the account.
    const access = c.resolve(APP_ACCESS_MODULE)
    const sessions = await access.listAppSessions({ user_id: userId, revoked_at: null }, { take: 200 })
    const others = sessions.filter((x: any) => x.id !== currentSessionId && !String(x.provider).startsWith("rotated:"))
    if (others.length) await access.updateAppSessions(others.map((x: any) => ({ id: x.id, revoked_at: new Date() })))
    await disablePushForSessions(c, others.map((x: any) => x.id))
    await endActAsGrantsForSessions(c, others.map((x: any) => x.id), userId)
    await notifyUsers(c, [userId], {
      title: "Your mobile number was changed",
      body: `Your Sedra account now uses ${maskPhone(proof.phone_e164)}. If this was not you, contact Sedra support.`,
      data: { type: "account_security", event: "phone_changed" },
    }).catch(() => undefined)
    await auditPhone(c, userId, "account.phone.changed", { from: maskPhone(current.phone_e164), to: maskPhone(proof.phone_e164), provider: proof.provider, other_sessions_signed_out: others.length })
  } else {
    await auditPhone(c, userId, "account.phone.verified", { phone: maskPhone(proof.phone_e164), provider: proof.provider })
  }
  return { changed: !!current, phone: phoneView(row) }
}

export async function phoneHistory(c: C, userId: string) {
  const rows = await svc(c).listPhoneVerifications({ user_id: userId }, { take: 50, order: { verified_at: "DESC" }, withDeleted: false })
  return rows.map((r: any) => ({ id: r.id, phone_masked: maskPhone(r.phone_e164), status: r.status, provider: r.provider, verified_at: r.verified_at, replaced_at: r.replaced_at }))
}

/**
 * Merchant sign-in with a verified phone number. An existing account that already owns this verified number signs
 * in (no second account, no repeated verification). Otherwise a new account is created with the number verified.
 */
export async function signInWithPhone(c: C, providerId: string, input: any, ip: string | null, deviceName?: string) {
  const proof = await verifyProof(c, providerId, input, { ip })
  const access = c.resolve(APP_ACCESS_MODULE)
  const subject = proof.subject ?? `phone:${proof.phone_e164}`
  const [identity] = await access.listAppIdentities({ provider: "phone", subject }, { take: 1 })
  const [owner] = await svc(c).listPhoneVerifications({ phone_e164: proof.phone_e164, status: "active" }, { take: 1 })
  let userId: string | undefined = owner?.user_id ?? identity?.user_id
  if (!userId) {
    const { createUsersWorkflow } = await import("@medusajs/medusa/core-flows")
    const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: `phone.${sha(proof.phone_e164).slice(0, 16)}@users.sedra.invalid`, first_name: null, last_name: null }] } as any })
    userId = result[0].id
  }
  if (identity && identity.user_id !== userId) {
    // The number moved to another account after a verified change: the old phone identity no longer signs in there.
    await access.updateAppIdentities({ id: identity.id, user_id: userId, last_login_at: new Date() })
  } else if (identity) {
    await access.updateAppIdentities({ id: identity.id, last_login_at: new Date() })
  } else {
    await access.createAppIdentities({ provider: "phone", subject, email: null, email_verified: false, is_private_relay: false, user_id: userId, display_name: null, last_login_at: new Date() })
  }
  await attachVerifiedPhone(c, userId!, proof)
  // Developer-provider sessions stay developer sessions: on production they are confined to test businesses.
  // QA sessions are confined everywhere (qa-auth.ts).
  return issueSession(c, userId!, proof.provider === "dev" ? (proof.credential === "qa" ? QA_SESSION_PROVIDER : "dev") : "phone", deviceName)
}
