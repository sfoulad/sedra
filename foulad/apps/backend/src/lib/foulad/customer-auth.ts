import crypto from "crypto"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createCustomersWorkflow } from "@medusajs/medusa/core-flows"
import { FouladError } from "./errors"
import { rejectToken, verifyApple, verifyGoogle, verifyJwt } from "./app-auth"
import { appleEmailAuthoritative, asciiEmail, emailProven, googleEmailAuthoritative, ilikeExact, linkRequired } from "./identity-policy"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import jwt from "jsonwebtoken"
import { sendEmail } from "./email"
import { isTestEmail } from "./test-accounts"
import { QA_CUSTOMER_FLAG, QA_OAUTH_PROVIDER, isQaOAuthProvider, testCredential } from "./qa-auth"
export { QA_OAUTH_PROVIDER, isQaOAuthProvider }
import { customerAuthStatus, offeredSignInMethods } from "./customer-auth-status"
import { customerAuthV2, customerAuthV2Mode, inQaContext } from "./customer-auth-v2"
import { jwtExpiresIn } from "./customer-session"
import { assertEmailBudget } from "./email-budget"
import { EMAIL_CODE_LIMITS, emailCodeSendCheck, emailCodeVerifyCheck, lockout, markVerifiedFrom, recordEmailCodeFailure } from "./email-code-limits"
import { kvClaimOnce, withLock } from "./onboarding/kv"
import { loadPhoneSmsSettings } from "./shopper-phone/settings"
import { FICTIONAL_TEST_NUMBER } from "./shopper-phone/countries"


/**
 * One Sedra customer account for every Sedra store (independent stores, marketplaces, reservation sites).
 * Shoppers are Medusa customers in the single central customer database; their sign-in methods are Medusa auth
 * identities (actor type "customer"), separate from merchant and platform users. Methods:
 * - email: passwordless 6-digit code sent to the address (proves the email);
 * - apple / google: provider ID tokens verified against the configured audiences (web Services ID / client id).
 * A new method links to an existing account only through a PROVEN email (verified, and the provider is authoritative
 * for it; see identity-policy.ts) that matches the account case-insensitively. Nothing is merged on an unverified or
 * non-authoritative email: the shopper signs in as usual and adds the method from the account
 * (POST /sedra/customer/account/sign-in-methods: recent sign-in, audited).
 * Tokens are ordinary Medusa customer JWTs, so every /store route works unchanged.
 */
type C = any
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const memory = new Map<string, { v: string; exp: number }>()
async function put(c: C, key: string, value: any, ttlS: number) {
  try { await c.resolve(Modules.CACHE).set(key, value, ttlS); return } catch {}
  memory.set(key, { v: JSON.stringify(value), exp: Date.now() + ttlS * 1000 })
}
async function get(c: C, key: string) {
  try { const v = await c.resolve(Modules.CACHE).get(key); if (v) return v } catch {}
  const m = memory.get(key)
  return m && m.exp > Date.now() ? JSON.parse(m.v) : null
}
async function drop(c: C, key: string) {
  try { await c.resolve(Modules.CACHE).invalidate(key) } catch {}
  memory.delete(key)
}

export const normEmail = (e: string) => String(e ?? "").trim().toLowerCase()
// Printable ASCII only: case-insensitive matching folds some non-ASCII letters into ASCII ones (identity-policy.ts).
const EMAIL = /^[\x21-\x3f\x41-\x7e]{1,64}@[\x21-\x3f\x41-\x7e]{1,190}\.[\x21-\x3f\x41-\x7e]{2,24}$/
const list = (v?: string) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)

/**
 * GET /sedra/customer/auth/providers. The four booleans mean "offer this method to shoppers" (owner decision
 * 2026-11-30: an unavailable method is never shown as active): true only when the method works for real shoppers
 * (`methods.<m>.production`), or in a local development or test process (offeredSignInMethods). Phone with Firebase
 * test numbers only is therefore false in production, although Core still accepts test-number tokens for QA.
 * `methods` carries the detail per method: available, production, status, proves, reason (customer-auth-status.ts).
 */
export function customerProviders(env: Record<string, string | undefined> = process.env) {
  const methods = customerAuthStatus(env)
  // Customer authentication v2 (ADR 0019): email codes are not a customer method. Reported off so clients show nothing
  // (the merchant email code keeps its own status in customerAuthStatus and its own routes).
  if (customerAuthV2(env)) {
    const offered = offeredSignInMethods(env)
    // qa mode (a QA context only): phone counts while it works with Firebase test numbers alone (no SMS), so a test business's storefront can show it.
    const qaPhone = customerAuthV2Mode(env) === "qa" && !offered.phone && methods.phone.status === "test_only"
    // Same for Apple and Google: while a provider is configured but not yet switched to production (status test_only), a QA
    // context (a test business's storefront, qa mode) offers it so the owner can validate one real sign-in. Never when the
    // status is off, never outside a QA context, never for a real business (they never run in one).
    const qaOAuth = (m: "apple" | "google") => customerAuthV2Mode(env) === "qa" && inQaContext() && !offered[m] && methods[m]?.status === "test_only"
    const qaApple = qaOAuth("apple"), qaGoogle = qaOAuth("google")
    return { ...offered, ...(qaPhone ? { phone: true } : {}), ...(qaApple ? { apple: true } : {}), ...(qaGoogle ? { google: true } : {}), email: false, methods: { ...methods, email: { available: false, production: false, status: "off" as const, proves: "email" as const, reason: "not_offered_to_customers" as const } }, customer_auth_v2: true, ...(qaPhone ? { qa_test_numbers_only: true } : {}), ...(qaApple || qaGoogle ? { qa_test_only_providers: true } : {}) }
  }
  return { ...offeredSignInMethods(env), methods, customer_auth_v2: false }
}

/* ---------------------------------------------------------------- passwordless email */

/**
 * Automated tests only: reserved test addresses with a test credential (qa-auth.ts) get the code back instead of an
 * email. Returns which credential ("dev" | "qa"), recorded on the code so verification knows how it was obtained.
 */
function testCode(email: string, devSecret?: string | null) {
  return devSecret && isTestEmail(email) ? testCredential(devSecret) : null
}

/** ns separates code stores: "cust" for shoppers, "app" for merchant accounts (same rules, never interchangeable). */
export async function startEmailSignIn(c: C, emailRaw: string, locale: "en" | "ar" = "en", devSecret?: string | null, ns: "cust" | "app" | "link" | "claim" = "cust", ip?: string | null) {
  const email = normEmail(emailRaw)
  if (!EMAIL.test(email)) throw new FouladError("invalid_input", "Enter a valid email address", { reason: "invalid_email" })
  const credential = testCode(email, devSecret)
  const test = credential !== null
  if (!test) {
    const st = customerAuthStatus().email
    // Monthly sending cap reached: refused as temporarily unavailable (rechecked against the shared counter).
    if (st.reason === "monthly_limit_reached") await assertEmailBudget(c)
    else if (!st.available) throw new FouladError("conflict", "Email sign-in is not available yet", { reason: "email_not_configured" })
  }
  const key = `sedra:${ns}:otp:${sha(email)}`
  const prev = await get(c, key)
  if (prev && Date.now() - prev.sent_at < 30_000) throw new FouladError("rate_limited", "Wait a few seconds before asking for another code", { retry_after_ms: 30_000 - (Date.now() - prev.sent_at) })
  if (!test) await emailCodeSendCheck(c, ns, email, ip)
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0")
  await put(c, key, { hash: sha(`${email}:${code}`), attempts: 0, sent_at: Date.now(), credential }, 600)
  if (test) return { sent: true, delivery: "test", expires_in: 600, test_code: code }
  const ar = locale === "ar"
  // A link code ("link" namespace, never valid for signing in) says it ADDS this address to an existing account.
  const link = ns === "link"
  const claim = ns === "claim"
  const delivery = await sendEmail(c, {
    to: email,
    subject: claim
      ? (ar ? `رمز استعادة حسابك السابق في سيدرا: ${code}` : `Code to claim your earlier Sedra account: ${code}`)
      : link
      ? (ar ? `رمز إضافة هذا البريد إلى حسابك في سيدرا: ${code}` : `Code to add this email to your Sedra account: ${code}`)
      : (ar ? `رمز الدخول إلى سيدرا: ${code}` : `Your Sedra sign-in code: ${code}`),
    text: claim
      ? (ar ? `رمز ربط حسابك السابق في سيدرا بطريقة الدخول الجديدة: ${code}\nصالح لمدة 10 دقائق. إذا لم تطلبه فلا تشاركه مع أحد وتجاهل هذه الرسالة.` : `Someone asked to claim the Sedra account for this email address with a new sign-in method. The code is ${code}.\nIt is valid for 10 minutes. If this was not you, do not share the code and ignore this email.`)
      : link
      ? (ar ? `رمز إضافة هذا البريد الإلكتروني إلى حساب في سيدرا: ${code}\nصالح لمدة 10 دقائق. إذا لم تطلبه فلا تشاركه مع أحد وتجاهل هذه الرسالة.` : `Someone signed in to a Sedra account asked to add this email address to it. The code is ${code}.\nIt is valid for 10 minutes. If this was not you, do not share the code and ignore this email.`)
      : (ar ? `رمز الدخول: ${code}\nصالح لمدة 10 دقائق. إذا لم تطلبه فتجاهل هذه الرسالة.` : `Your sign-in code is ${code}.\nIt is valid for 10 minutes. If you did not ask for it, ignore this email.`),
    devCode: code,
  })
  return { sent: true, delivery, expires_in: 600 }
}

export async function verifyEmailCode(c: C, emailRaw: string, code: string, ip?: string | null) {
  const { email, credential } = await consumeEmailCode(c, emailRaw, code, "cust", ip)
  const out = await signInIdentity(c, { provider: "sedra_email", subject: email, email, emailVerified: true, emailAuthoritative: true, privateRelay: false })
  // A shopper signed in with a QA-obtained code is a QA identity for good: checkout only at test businesses.
  if (credential === "qa") await markQaCustomer(c, out.customer_id)
  return out
}

async function markQaCustomer(c: C, customerId: string) {
  const customers = c.resolve(Modules.CUSTOMER)
  const cu = await customers.retrieveCustomer(customerId)
  if (cu?.metadata?.[QA_CUSTOMER_FLAG] !== true) await customers.updateCustomers(customerId, { metadata: { ...(cu?.metadata ?? {}), [QA_CUSTOMER_FLAG]: true } })
}

/** Checks (and consumes) an email code; returns the verified, normalized email. */
export async function verifyEmailCodeOnly(c: C, emailRaw: string, code: string, ns: "cust" | "app" | "link" | "claim", ip?: string | null) {
  return (await consumeEmailCode(c, emailRaw, code, ns, ip)).email
}

/**
 * Checks (and consumes) an email code; also says which test credential obtained it (null: a mailed code).
 * Serialized per address (withLock: Redis lock in production), and the attempt is counted BEFORE the comparison, so
 * parallel guesses cannot exceed the 5 attempts of a code. Wrong mailed codes also count per (address, IP)
 * (email-code-limits.ts). Same rules for shoppers ("cust"), merchant accounts ("app") and link codes ("link").
 */
export async function consumeEmailCode(c: C, emailRaw: string, code: string, ns: "cust" | "app" | "link" | "claim", ip?: string | null): Promise<{ email: string; credential: "dev" | "qa" | null }> {
  const email = normEmail(emailRaw)
  const key = `sedra:${ns}:otp:${sha(email)}`
  return withLock(c, `otp:${ns}:${sha(email)}`, async () => {
    const st = await get(c, key)
    if (!st) throw new FouladError("unauthenticated", "The code expired. Ask for a new one.", { reason: "code_expired" })
    const mailed = st.credential !== "qa" && st.credential !== "dev"
    if (mailed) await emailCodeVerifyCheck(c, ns, email, ip)
    const attempts = Number(st.attempts ?? 0) + 1
    if (attempts > EMAIL_CODE_LIMITS.attemptsPerCode) { await drop(c, key); throw lockout("Too many attempts. Ask for a new code.", 0) }
    await put(c, key, { ...st, attempts }, 600)
    if (!/^\d{6}$/.test(String(code)) || sha(`${email}:${code}`) !== st.hash) {
      if (mailed) await recordEmailCodeFailure(c, ns, email, ip)
      if (attempts >= EMAIL_CODE_LIMITS.attemptsPerCode) await drop(c, key)
      throw new FouladError("unauthenticated", "That code is not right", { reason: "invalid_code", attempts_left: Math.max(0, EMAIL_CODE_LIMITS.attemptsPerCode - attempts) })
    }
    await drop(c, key)
    if (mailed) await markVerifiedFrom(c, ns, email, ip)
    return { email, credential: st.credential === "qa" || st.credential === "dev" ? st.credential : null }
  })
}

/* ---------------------------------------------------------------- Apple / Google ID tokens */

/**
 * Firebase Authentication ID token for a verified phone number. Like merchant phone verification
 * (onboarding/phone.ts): the SMS code must have been confirmed within the last 10 minutes (`auth_time`, which
 * Firebase keeps unchanged when it refreshes an ID token), and each token is used once, shopper and merchant flows
 * alike (one atomic marker per token, `phoneTokenUsedKey`, kept for an hour, the token's maximum lifetime).
 */
export const PHONE_TOKEN_MAX_AGE_S = 600
export const phoneTokenUsedKey = (idToken: string) => `sedra:phone:used:${sha(String(idToken))}`
export async function verifyFirebasePhone(idToken: string, container?: C) {
  const project = process.env.FIREBASE_PROJECT_ID
  if (!project || process.env.CUSTOMER_PHONE_SIGNIN !== "1") throw new FouladError("conflict", "Phone sign-in is not available", { reason: "provider_not_configured" })
  let c: any
  try { c = await verifyJwt(idToken, "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", { issuer: `https://securetoken.google.com/${project}`, audience: project }) }
  catch (e: any) { throw rejectToken("phone", "Invalid phone sign-in token", e) }
  if (c.firebase?.sign_in_provider !== "phone" || !c.phone_number) throw new FouladError("unauthenticated", "Not a phone sign-in")
  const authTime = Number(c.auth_time ?? 0)
  if (!authTime || Date.now() / 1000 - authTime > PHONE_TOKEN_MAX_AGE_S) throw new FouladError("unauthenticated", "The code was confirmed too long ago. Verify your number again.", { reason: "verification_too_old" })
  if (container && !(await kvClaimOnce(container, phoneTokenUsedKey(idToken), 3600))) throw new FouladError("unauthenticated", "This verification was already used. Verify your number again.", { reason: "token_reused" })
  return { subject: String(c.sub), phone: String(c.phone_number) }
}

/**
 * QA-confined Apple or Google sign-in (the web redirect started in a QA context: customer-oauth.ts `qa` state marker).
 *
 * QA identities live in their OWN provider namespace, `sedra_qa_google` / `sedra_qa_apple` (QA_OAUTH_PROVIDER), never under
 * `sedra_google` / `sedra_apple`. So the real Google/Apple subject is never bound to a QA customer and never flagged: when
 * production is switched on, the same person signs in for real and gets a separate, unmarked account. A QA sign-in resolves to
 * its own QA customer (found by the namespaced identity, else created with the QA flag from its first moment) and never
 * touches, joins or marks a real identity or customer, by email or otherwise. The QA customer has a placeholder email; the
 * namespaced identity records the provider's email only as sign-in data (verified contact semantics are unchanged:
 * methodEmailProven reads the recorded `email_authoritative`), and provenHolderOf ignores the QA namespace, so a QA identity can
 * never be the "proven holder" a real sign-in is joined to. The QA account can buy and book only at test businesses
 * (qa-customer.ts). It has no `sedra_amr` (not a strong method for step-up), so it cannot link or add methods.
 */
export async function signInWithProviderTokenQa(c: C, provider: "apple" | "google", idToken: string, nonce?: string, fullName?: string | null) {
  if (customerAuthV2Mode() !== "qa") throw new FouladError("conflict", "QA sign-in is not available", { reason: "qa_mode_off" })
  const real = await verifyCustomerIdent(provider, idToken, nonce, fullName, c)
  const qaProvider = QA_OAUTH_PROVIDER[provider]
  // One first sign-in at a time per subject: the unique (provider, entity_id) index would otherwise refuse the second.
  const out = await withLock(c, `qa-oauth:${qaProvider}:${sha(real.subject)}`, async () => {
    const auth = c.resolve(Modules.AUTH)
    const [pi] = await auth.listProviderIdentities({ provider: qaProvider, entity_id: real.subject }, { take: 1 })
    let authIdentityId: string | null = pi?.auth_identity_id ?? null
    let customerId: string | null = null
    if (authIdentityId) customerId = (await auth.retrieveAuthIdentity(authIdentityId)).app_metadata?.customer_id ?? null
    if (!customerId) {
      const [first, ...rest] = String(real.name ?? "").trim().split(/\s+/)
      // Born flagged: the flag is part of the account's creation, not a later step.
      const { result } = await createCustomersWorkflow(c).run({ input: { customersData: [{ email: `${qaProvider}.${sha(real.subject).slice(0, 16)}@customers.sedra.invalid`, first_name: first || null, last_name: rest.join(" ") || null, has_account: true, metadata: { sedra_account: true, created_via: qaProvider, [QA_CUSTOMER_FLAG]: true } }] } as any })
      customerId = result[0].id as string
    }
    if (!authIdentityId) {
      const created = await auth.createAuthIdentities({ provider_identities: [{ provider: qaProvider, entity_id: real.subject, user_metadata: { email: real.email, email_verified: real.emailVerified, email_authoritative: false, qa_email_proven: emailProven(real), private_relay: real.privateRelay, qa: true } }], app_metadata: { customer_id: customerId } } as any)
      authIdentityId = (Array.isArray(created) ? created[0] : created).id as string
    }
    await markQaOnlyCustomer(c, customerId!)
    return { ...mintCustomerToken(c, customerId!, authIdentityId!, qaProvider), customer_id: customerId!, provider }
  })
  await linkAudit(c, out.customer_id, "customer.sign_in.qa_oauth", "success", provider, { provider, qa: true }, { qa: true })
  return out
}

/**
 * Flags a customer as a QA identity only when EVERY sign-in method it has is in the QA namespace. A customer with any real
 * method (a real Google, Apple, phone or email identity) is refused and left untouched, so a real account can never be marked.
 */
async function markQaOnlyCustomer(c: C, customerId: string) {
  const rows = await identitiesOf(c, customerId)
  if (!rows.length || rows.some((r) => !isQaOAuthProvider(r.provider))) throw new FouladError("forbidden", "Only a QA-only account can be marked a QA identity", { reason: "qa_mark_refused" })
  await markQaCustomer(c, customerId)
}

/** Fictional numbers (+1 NXX 555-01XX, as onboarding/phone.ts) and FIREBASE_TEST_PHONE_NUMBERS: never "verified". */
const FICTIONAL_NUMBER = /^\+1[2-9]\d{2}55501\d{2}$/
export function isTestPhoneNumber(e164: string, env: Record<string, string | undefined> = process.env) {
  const n = String(e164 ?? "").replace(/[\s()-]/g, "")
  return FICTIONAL_NUMBER.test(n) || list(env.FIREBASE_TEST_PHONE_NUMBERS).map((x) => x.replace(/[\s()-]/g, "")).includes(n)
}

/**
 * Records the verification on the phone sign-in method (provider identity user_metadata), refreshed at every phone
 * sign-in: phone_e164, phone_verified_at, phone_production (real SMS was live: SEDRA_PHONE_PRODUCTION=1) and
 * phone_test_number. customerHasVerifiedPhone trusts only a production verification of a real number.
 */
async function recordPhoneVerification(c: C, subject: string, phone: string) {
  const auth = c.resolve(Modules.AUTH)
  const [pi] = await auth.listProviderIdentities({ provider: "sedra_phone", entity_id: subject }, { take: 1 })
  if (!pi) return
  await auth.updateProviderIdentities([{ id: pi.id, user_metadata: { ...(pi.user_metadata ?? {}), phone_e164: phone, phone_verified_at: new Date().toISOString(), phone_production: process.env.SEDRA_PHONE_PRODUCTION === "1", phone_test_number: isTestPhoneNumber(phone) } }])
}

export async function signInWithProviderToken(c: C, provider: "apple" | "google" | "phone", idToken: string, nonce?: string, fullName?: string | null, linkTo?: string | null) {
  const ident = await verifyCustomerIdent(provider, idToken, nonce, fullName, c)
  if (ident.provider === "sedra_phone") {
    // ADR 0018: real numbers sign in only through Core (POST /sedra/customer/auth/phone/start and /verify), which
    // enforces the SMS spending and abuse limits; a token for a real number obtained by calling Firebase directly
    // would skip them. Only the fictional range (no SMS is ever sent) is accepted here, for QA; a real number listed
    // in FIREBASE_TEST_PHONE_NUMBERS is still a real number and must go through Core. Same identity rules as Core's
    // flow (shopper-phone/identity.ts): the number (E.164) is the identity, never joined by anything else.
    if (!FICTIONAL_TEST_NUMBER.test(String(ident.phone ?? ""))) throw new FouladError("conflict", "Use phone sign-in through Sedra", { reason: "phone_flow_required" })
    const { settings } = await loadPhoneSmsSettings(c)
    // Loaded at call time: shopper-phone/identity imports mintCustomerToken from this module (no import cycle at load).
    const { phoneSignIn } = require("./shopper-phone/identity") as typeof import("./shopper-phone/identity")
    const out = await phoneSignIn(c, { e164: ident.phone!, country: null, firebase_uid: ident.subject, test_number: true, production: false }, { linkTo: linkTo ?? null, choice: null, recycleAfterDays: settings.recycle_after_days })
    return { token: out.token, token_type: out.token_type, customer_id: out.customer_id, provider: "phone" }
  }
  return signInIdentity(c, ident, linkTo)
}

export type Ident = { provider: string; subject: string; email: string | null; emailVerified: boolean; emailAuthoritative?: boolean; privateRelay: boolean; name?: string | null; phone?: string }

/** Whether an erasure of this customer has started or finished (customers.eraseCustomer writes these markers). */
export async function customerBeingErased(c: C, customerId: string) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select 1 from customer where id = ? and jsonb_exists_any(coalesce(metadata, '{}'::jsonb), array['sedra_erase_claimed_at', 'sedra_erased_at'])`, [customerId])
  return (rows as any[]).length > 0
}
export const erasingRefusal = () => new FouladError("conflict", "This account is being deleted, so a sign-in method cannot be added to it", { reason: "account_deletion_in_progress" }, {
  en: "This account is being deleted, so a sign-in method cannot be added to it.", ar: "يجري حذف هذا الحساب، لذلك لا يمكن إضافة طريقة دخول إليه.",
})

/** Finds or creates the customer for a verified identity; optionally links it to the signed-in customer. */
export async function signInIdentity(c: C, id: Ident, linkTo?: string | null) {
  const auth = c.resolve(Modules.AUTH)
  const customers = c.resolve(Modules.CUSTOMER)
  const proven = emailProven(id)
  let emailConflictWith: string | null = null
  const [pi] = await auth.listProviderIdentities({ provider: id.provider, entity_id: id.subject }, { take: 1 })
  let authIdentityId: string | null = pi?.auth_identity_id ?? null
  let customerId: string | null = null
  if (authIdentityId) {
    const ai = await auth.retrieveAuthIdentity(authIdentityId)
    customerId = ai.app_metadata?.customer_id ?? null
    if (linkTo && customerId && customerId !== linkTo) throw new FouladError("conflict", "This sign-in method already belongs to another Sedra account", { reason: "identity_in_use" })
  }
  if (!customerId) {
    if (linkTo) customerId = linkTo
    else if (id.email && id.emailVerified && asciiEmail(id.email)) {
      // The registered account with this email (any case). A relay address only ever matches the account created
      // with that same relay address.
      const [cu] = await customers.listCustomers({ email: { $ilike: ilikeExact(id.email) }, has_account: true }, { take: 1 })
      if (cu && customerAuthV2()) {
        // D15 (ADR 0019, flag on): no silent join, ever. The sign-in gets its OWN account (placeholder email, the
        // proven address stays on this method) and the response says a claim is available; the person joins the two
        // only through the explicit, two-proof claim (customer-claim.ts: signed-in session plus a proof of the other account).
        emailConflictWith = cu.id
      } else if (cu) {
        // Joined only when BOTH emails are proven: this sign-in's, and the account's own (by one of its methods).
        if (!proven) throw linkRequired(id.provider, false)
        if (await customerEmailProven(c, cu)) customerId = cu.id
        // The account holds an address nobody proved (a stock email-and-password registration: possibly squatted).
        // It is never joined or changed. The person who PROVES the address gets their own account below, with a
        // placeholder email (the address stays taken in the unique (email, has_account) index), the proven method,
        // and a record for support, who can move the address later. Guest orders follow the proven method (F1).
        else {
          emailConflictWith = cu.id
          // The same person may already have their own account from an earlier proven sign-in at this address (for
          // example Google first, then an email code): join THAT account, never the unproven one, and never create a
          // second placeholder account.
          customerId = await provenHolderOf(c, id.email, cu.id)
          if (customerId) emailConflictWith = null
        }
      }
    }
    // An email already linked as a proven method of another account (for example its secondary address) is that
    // account's: join it rather than create a duplicate.
    if (!customerId && !linkTo && proven && !emailConflictWith) {
      const holder = await provenHolderOf(c, id.email!, "")
      // Flag on: never joined; the address stays with its holder and the new account gets a placeholder (claim available).
      if (customerAuthV2()) emailConflictWith = holder
      else customerId = holder
    }
    if (!customerId) {
      const [first, ...rest] = String(id.name ?? "").trim().split(/\s+/)
      // Only a proven email becomes the account's email; any other stays on the sign-in method only.
      const ownEmail = proven && !emailConflictWith
      const { result } = await createCustomersWorkflow(c).run({ input: { customersData: [{ email: ownEmail ? id.email! : `${id.provider}.${sha(id.subject).slice(0, 16)}@customers.sedra.invalid`, first_name: first || null, last_name: rest.join(" ") || null, has_account: true, metadata: { sedra_account: true, created_via: id.provider, ...(emailConflictWith ? { sedra_email_conflict: true } : {}) } }] } as any })
      customerId = result[0].id
      if (emailConflictWith) {
        // For support: which accounts conflict (ids only; the proven address is on the new account's sign-in method).
        try {
          await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "customer", actor_id: customerId, tenant_id: null, capability: "customer.account.email_conflict", action_class: "sensitive", status: "success", channel: "customer", input_redacted: { provider: id.provider }, result_summary: { unproven_account_id: emailConflictWith, new_account_id: customerId }, duration_ms: 0 })
        } catch (e: any) { c.resolve("logger")?.error?.(`[sedra] email-conflict audit write failed: ${e?.message ?? e}`) }
      }
    }
  }
  if (linkTo && (await customerBeingErased(c, linkTo))) throw erasingRefusal()
  if (!authIdentityId) {
    // Never attach to an account that is being erased. Checked before and AGAIN after the write: the erasure records its start before it
    // lists the sign-in methods, so either it sees this one and removes it, or this check sees the erasure and removes it here.
    if (await customerBeingErased(c, customerId!)) throw erasingRefusal()
    const created = await auth.createAuthIdentities({ provider_identities: [{ provider: id.provider, entity_id: id.subject, user_metadata: { email: id.email, email_verified: id.emailVerified, email_authoritative: proven, private_relay: id.privateRelay } }], app_metadata: { customer_id: customerId } } as any)
    authIdentityId = (Array.isArray(created) ? created[0] : created).id
    if (await customerBeingErased(c, customerId!)) {
      await auth.deleteAuthIdentities([authIdentityId!])
      throw erasingRefusal()
    }
  }
  return { ...mintCustomerToken(c, customerId!, authIdentityId!, id.provider), customer_id: customerId, provider: id.provider.replace(/^sedra_/, ""), ...(emailConflictWith ? { email_conflict: true, ...(customerAuthV2() ? { claim_available: true } : {}) } : {}) }
}

/** Sign-in method (provider id) -> the `sedra_amr` claim. Stable names, reused by phone OTP (#80); see ADR 0017. */
export const AMR_OF: Record<string, "email_code" | "google" | "apple" | "phone" | "emailpass"> = {
  sedra_email: "email_code", sedra_google: "google", sedra_apple: "apple", sedra_phone: "phone", emailpass: "emailpass",
}

/**
 * A Sedra customer token. Claims beyond Medusa's (ADR 0017, stable names reused by phone OTP):
 * - auth_time: when the person actually signed in (seconds); kept unchanged by refresh and the store handoff;
 * - sedra_amr: the sign-in method, derived from the provider (never from client input);
 * - sf_since: for a PHONE sign-in, the session's own sign-in time: the session sees only data created since then
 *   (step-up.ts phoneSessionCutoff). Kept by refresh and handoff.
 * `keep` re-mints a refreshed token with the original auth_time and sf_since.
 */
export function mintCustomerToken(c: C, customerId: string, authIdentityId: string, provider: string, keep: { auth_time?: number; sf_since?: number | null } = {}) {
  const { http } = c.resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
  // One clock reading for the whole token: iat, auth_time (on a fresh sign-in) and the lifetime all use it, so a second
  // boundary between two readings can never make auth_time differ from iat.
  const issuedAt = Math.floor(Date.now() / 1000)
  const authTime = keep.auth_time ?? issuedAt
  const amr = AMR_OF[provider]
  // D15 (flag on): every sign-in and refresh marks the account active (inactive accounts are closed after 24 months;
  // customer-lifecycle.ts). Best effort and lazy (that module imports this one), never blocks the sign-in.
  if (customerAuthV2()) { try { void (require("./customer-lifecycle") as typeof import("./customer-lifecycle")).touchLastSignIn(c, customerId).catch(() => undefined) } catch { /* ignore */ } }
  const sfSince = keep.sf_since ?? (amr === "phone" ? authTime : null)
  const token = generateJwtToken(
    { iat: issuedAt, actor_id: customerId, actor_type: "customer", auth_identity_id: authIdentityId, auth_provider: provider, auth_time: authTime, ...(amr ? { sedra_amr: amr } : {}), ...(sfSince ? { sf_since: sfSince } : {}), mfa_enabled: false, mfa_challenge_completed_at: null, app_metadata: { customer_id: customerId }, user_metadata: {} },
    { secret: http.jwtSecret!, expiresIn: jwtExpiresIn(http.jwtExpiresIn, authTime, issuedAt), jwtOptions: http.jwtOptions } as any
  )
  return { token, token_type: "Bearer" }
}

/* ---------------------------------------------------------------- linked sign-in methods */

export async function identitiesOf(c: C, customerId: string) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select pi.id, pi.provider, pi.entity_id, pi.user_metadata, pi.created_at, ai.id as auth_identity_id from auth_identity ai
       join provider_identity pi on pi.auth_identity_id = ai.id and pi.deleted_at is null
      where ai.deleted_at is null and ai.app_metadata->>'customer_id' = ?`, [customerId])
  return rows as any[]
}

/**
 * Whether a sign-in method's email is proven to Sedra. Rows created since the linking policy carry
 * `email_authoritative`; older rows are judged by the same rules from what they stored (a Google Workspace row
 * cannot be recognised without `hd`, so it counts as not proven until the shopper signs in again).
 */
export function methodEmailProven(r: { provider: string; entity_id?: string; user_metadata?: any }) {
  // A QA identity (sedra_qa_google / sedra_qa_apple) never proves an email to Sedra, whatever its row says: not for claiming guest orders,
  // account recovery, lifecycle notices or step-up. Its email counts only as a verified contact on test-business carts (checkout-policy.ts).
  if (isQaOAuthProvider(r.provider)) return false
  const m = r.user_metadata ?? {}
  if (typeof m.email_authoritative === "boolean") return m.email_authoritative && !!m.email
  if (r.provider === "sedra_email") return true
  const verified = m.email_verified === true || m.email_verified === "true"
  if (r.provider === "sedra_google") return googleEmailAuthoritative(m.email ?? null, verified, undefined)
  if (r.provider === "sedra_apple") return appleEmailAuthoritative(m.email ?? null, verified, m.private_relay === true)
  return false
}

/**
 * The registered customer (other than `exceptId`) that already has a PROVEN sign-in method for `email`: an email code
 * for it, or a provider method recorded as authoritative for it. The oldest such method wins. Null when none.
 */
export async function provenHolderOf(c: C, email: string, exceptId: string): Promise<string | null> {
  const e = String(email).toLowerCase()
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `/* sedra_proven_holder */ select cu.id as customer_id from provider_identity pi
       join auth_identity ai on ai.id = pi.auth_identity_id and ai.deleted_at is null
       join customer cu on cu.id = ai.app_metadata->>'customer_id' and cu.deleted_at is null and cu.has_account = true
      where pi.deleted_at is null and cu.id <> ? and pi.provider not like 'sedra\\_qa\\_%'
        and ((pi.provider = 'sedra_email' and lower(pi.entity_id) = ?)
          or (lower(pi.user_metadata->>'email') = ? and pi.user_metadata->>'email_authoritative' = 'true'))
      order by pi.created_at asc limit 1`, [exceptId, e, e])
  return (rows as any[])[0]?.customer_id ?? null
}

/** Whether a registered customer's own email is proven by one of its sign-in methods (an email code, or a proven provider email). */
export async function customerEmailProven(c: C, cu: { id: string; email?: string | null }) {
  const email = String(cu.email ?? "").toLowerCase()
  if (!asciiEmail(email) || /\.invalid$/.test(email)) return false
  const rows = await identitiesOf(c, cu.id)
  return rows.some((r) => {
    if (r.provider === "sedra_email") return String(r.entity_id).toLowerCase() === email
    return methodEmailProven(r) && String(r.user_metadata?.email ?? "").toLowerCase() === email
  })
}

/**
 * Whether a registered customer has a verified contact (ADR 0016, owner decisions 2 and 3): a sign-in method with a
 * proven email (methodEmailProven: email code, or authoritative Google or Apple) or a verified phone
 * (methodPhoneVerified: a recorded production verification of a real number; customerHasVerifiedPhone). Wider than
 * customerEmailProven on purpose: when a proven address is already held by an unproven password account, the linking
 * policy (ADR 0017) creates a separate account with a placeholder email and keeps the proven address only on its
 * sign-in method; that account must qualify.
 */
export async function customerHasVerifiedContact(c: C, customerId: string) {
  return (await identitiesOf(c, customerId)).some((r) => methodEmailProven(r) || methodPhoneVerified(r))
}

const RECENT_SIGN_IN_MIN = 10
/**
 * When the shopper actually signed in: the `auth_time` claim Sedra puts in its own customer tokens (mintCustomerToken,
 * carried unchanged through the store handoff). Medusa's stock /auth/token/refresh mints tokens without it, and `iat`
 * is renewed by refreshes, so it is never used: no `auth_time` means "not a recent sign-in".
 */
export function customerAuthTime(authorization?: string): number | null {
  const token = String(authorization ?? "").replace(/^Bearer\s+/i, "")
  const t = (jwt.decode(token) as any)?.auth_time
  return typeof t === "number" && Number.isFinite(t) ? t : null
}

/** The `sedra_amr` claim of a customer token (the sign-in method), or null. Verified by step-up.ts before use. */
export function customerAmr(authorization?: string): string | null {
  const t = (jwt.decode(String(authorization ?? "").replace(/^Bearer\s+/i, "")) as any)?.sedra_amr
  return typeof t === "string" ? t : null
}

/** The `sf_since` claim of a customer token (a phone session's visibility window), or null. */
export function customerSfSince(authorization?: string): number | null {
  const t = (jwt.decode(String(authorization ?? "").replace(/^Bearer\s+/i, "")) as any)?.sf_since
  return typeof t === "number" && Number.isFinite(t) ? t : null
}

/** Server-only revocation marker on a customer's auth identities (app_metadata is never writable by the shopper). */
export const TOKENS_VALID_AFTER = "sedra_tokens_valid_after"

/**
 * Customer tokens are stateless JWTs, so revocation is a server-side "valid after" marker. It is written in two cases:
 * - a support recovery (account-recovery.ts), and
 * - the shopper's own sign-out (revokeCustomerSessions below, POST /sedra/customer/account/sessions/revoke).
 * The marker is `app_metadata.sedra_tokens_valid_after` (seconds) on the shopper's auth identities (server-only; never in customer
 * metadata, which stock store routes let the shopper write). A token whose auth identity is gone is refused. Once a marker is set,
 * only a token from a sign-in AFTER it is accepted: its sign-in time is `auth_time` (Sedra's own tokens carry it and a refresh or the
 * store handoff keep it unchanged, so a refreshed or handed-off copy is refused too), else `iat`; a token with neither is refused.
 * Checked centrally by the customer token guard (store-customer-metadata-guard.ts: every /store/* and /sedra|foulad/customer/* request
 * that carries a customer bearer token), by the customer route wrapper, the store handoff and token refresh.
 */
export function tokenSignedInAfterMarker(appMetadata: any, claims: any): boolean {
  const after = Number(appMetadata?.[TOKENS_VALID_AFTER] ?? 0)
  if (!after) return true
  const at = typeof claims?.auth_time === "number" ? claims.auth_time : typeof claims?.iat === "number" ? claims.iat : null
  return at !== null && at > after
}

const sessionRevoked = () => new FouladError("unauthenticated", "Please sign in again", { reason: "session_revoked" }, {
  en: "You have been signed out. Please sign in again.", ar: "تم تسجيل خروجك. يرجى تسجيل الدخول مرة أخرى.",
})

export async function assertCustomerTokenCurrent(c: C, _customerId: string, authorization?: string) {
  const claims: any = jwt.decode(String(authorization ?? "").replace(/^Bearer\s+/i, "")) ?? {}
  const authIdentityId = typeof claims.auth_identity_id === "string" ? claims.auth_identity_id : null
  // A token without an identity could never be revoked: refuse it (Sedra issues none).
  if (!authIdentityId) throw new FouladError("unauthenticated", "Please sign in again", { reason: "customer_identity_missing" })
  let auth: any
  try { auth = c.resolve(Modules.AUTH) } catch { return }
  if (!auth?.listAuthIdentities) return
  const [ai] = await auth.listAuthIdentities({ id: authIdentityId }, { take: 1 })
  if (!ai || !tokenSignedInAfterMarker(ai.app_metadata, claims)) throw sessionRevoked()
}

/** The same check for a handoff code: it carries the original sign-in time (`authTime`), not a token. */
export function assertHandoffCurrent(appMetadata: any, authTime: number | null) {
  if (!tokenSignedInAfterMarker(appMetadata, { auth_time: authTime ?? undefined })) throw sessionRevoked()
}

/**
 * Sign-out: every token this customer holds on any device, store or domain stops working (copied tokens included), because the marker
 * is set on all of the customer's auth identities and each request is checked against it. The marker never moves backwards. Seconds
 * resolution: a sign-in in the same second as the sign-out counts as before it (the shopper signs in again). Audited (no personal data).
 */
export async function revokeCustomerSessions(c: C, customerId: string, now = Math.floor(Date.now() / 1000)) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // One atomic statement: jsonb_set touches only this key (no lost concurrent app_metadata writes) and greatest() makes "never moves backwards" atomic.
  const { rows } = await pg.raw(
    `update auth_identity set app_metadata = jsonb_set(coalesce(app_metadata, '{}'::jsonb), '{${TOKENS_VALID_AFTER}}', to_jsonb(greatest(coalesce((app_metadata->>'${TOKENS_VALID_AFTER}')::bigint, 0), ?::bigint))), updated_at = now()
      where deleted_at is null and app_metadata->>'customer_id' = ? returning id`, [now, customerId])
  const n = (rows as any[]).length
  await linkAudit(c, customerId, "customer.sessions.revoke", "success", "sign_out", { identities: n })
  return { revoked: true, valid_after: now, identities: n }
}

/** A shopper adds a sign-in method only within 10 minutes of signing in (as the app's linkIdentity). */
export function requireRecentCustomerSignIn(authorization?: string) {
  const authTime = customerAuthTime(authorization)
  if (authTime === null || Date.now() / 1000 - authTime > RECENT_SIGN_IN_MIN * 60) {
    throw new FouladError("forbidden", "Please sign in again to add a sign-in method", { reason: "recent_auth_required", max_age_minutes: RECENT_SIGN_IN_MIN }, {
      en: "Please sign in again, then add the sign-in method.", ar: "يرجى تسجيل الدخول مرة أخرى، ثم إضافة طريقة الدخول.",
    })
  }
}

/**
 * The verified identity behind a provider token, without signing in: Apple, Google (ID tokens) or a verified phone
 * (Firebase). This is the fresh proof every link needs.
 */
export async function verifyCustomerIdent(provider: "apple" | "google" | "phone", idToken: string, nonce?: string, fullName?: string | null, c?: C): Promise<Ident> {
  if (provider === "phone") {
    const p = await verifyFirebasePhone(idToken, c)
    return { provider: "sedra_phone", subject: p.subject, email: null, emailVerified: false, privateRelay: false, phone: p.phone }
  }
  const id = provider === "apple" ? await verifyApple(idToken, nonce, fullName) : await verifyGoogle(idToken, nonce)
  return { provider: `sedra_${provider}`, subject: id.subject, email: id.email, emailVerified: id.emailVerified, emailAuthoritative: id.emailAuthoritative === true, privateRelay: id.privateRelay, name: id.name ?? null }
}

async function linkAudit(c: C, customerId: string, capability: string, status: "success" | "denied", provider: string, result: unknown, extra: Record<string, unknown> = {}) {
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "customer", actor_id: customerId, tenant_id: null, capability, action_class: "sensitive", status, channel: "customer", input_redacted: { provider, ...extra }, result_summary: result as any, duration_ms: 0 })
  } catch (e: any) { c.resolve("logger")?.error?.(`[sedra] customer audit write failed: ${e?.message ?? e}`) }
}

/**
 * Runs a link attempt and audits every failure (customer.sign_in_methods.link_refused) with its reason code only, no
 * personal data: a bad token, an expired or foreign link request, an old sign-in, a wrong code, a method in use.
 */
export async function withLinkAudit<T>(c: C, customerId: string, provider: string, job: () => Promise<T>): Promise<T> {
  try {
    return await job()
  } catch (e: any) {
    await linkAudit(c, customerId, "customer.sign_in_methods.link_refused", "denied", provider, { reason: String(e?.details?.reason ?? e?.code ?? "error").slice(0, 60) })
    throw e
  }
}

/**
 * Attaches a freshly proven sign-in method to the signed-in shopper (owner decision 2026-11-30: no silent merging,
 * proof of ownership, same rules for web and apps). Never creates or merges an account. Refused (409 identity_in_use):
 * a method that belongs to another account, or an email address another account already holds a PROVEN method for.
 * Success is audited here (customer.sign_in_methods.link); failures by withLinkAudit.
 */
export async function linkIdentToCustomer(c: C, customerId: string, ident: Ident) {
  const provider = ident.provider.replace(/^sedra_/, "")
  const job = async () => {
    if (ident.email && asciiEmail(ident.email) && (await provenHolderOf(c, ident.email, customerId))) {
      throw new FouladError("conflict", "This sign-in method already belongs to another Sedra account", { reason: "identity_in_use" })
    }
    await signInIdentity(c, ident, customerId)
  }
  // Concurrent links of the same email to different accounts are serialized (check-then-attach under one lock).
  if (ident.email && asciiEmail(ident.email)) await withEmailLock(c, normEmail(ident.email), job)
  else await job()
  await linkAudit(c, customerId, "customer.sign_in_methods.link", "success", provider, { provider })
}

const emailLocks = new Map<string, Promise<unknown>>()
/** Runs `job` under a lock on a normalised email: Medusa's locking module (Redis in production), else in-process. */
export async function withEmailLock<T>(c: C, email: string, job: () => Promise<T>): Promise<T> {
  let locking: any = null
  try { locking = c.resolve(Modules.LOCKING) } catch {}
  if (locking?.execute) return locking.execute(`sedra:link-email:${sha(email)}`, job, { timeout: 10 })
  const prev = emailLocks.get(email) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((r) => (release = r))
  const chained = prev.then(() => mine)
  emailLocks.set(email, chained)
  await prev
  try { return await job() } finally { release(); if (emailLocks.get(email) === chained) emailLocks.delete(email) }
}

/** The step-up gate (step-up.ts, loaded lazily: step-up.ts imports this module). */
const strongGate = (c: C, customerId: string, authorization?: string): Promise<void> => require("./step-up").requireStrongRecentSignIn(c, customerId, authorization)

/** Apps: links Apple, Google or a verified phone to the signed-in shopper (recent sign-in, fresh token, audited). */
export async function linkCustomerSignInMethod(c: C, customerId: string, authorization: string | undefined, provider: "apple" | "google" | "phone", idToken: string, nonce?: string) {
  return withLinkAudit(c, customerId, provider, async () => {
    await strongGate(c, customerId, authorization)
    const ident = await verifyCustomerIdent(provider, idToken, nonce, null, c)
    // ADR 0018: a client-obtained Firebase token never proves a REAL number (it would skip Core's SMS limits). Real
    // numbers are linked through Core's phone flow (POST /sedra/customer/auth/phone/verify with `link: true`); only
    // the fictional test range can be linked this way.
    if (ident.provider === "sedra_phone" && !FICTIONAL_TEST_NUMBER.test(String(ident.phone ?? ""))) {
      throw new FouladError("conflict", "Add your phone number through the phone verification in the Sedra app", { reason: "phone_flow_required" })
    }
    await linkIdentToCustomer(c, customerId, ident)
    if (ident.provider === "sedra_phone" && ident.phone) await recordPhoneVerification(c, ident.subject, ident.phone)
  })
}

/** Web and apps: links an email address proven by a link code sent to it (recent sign-in, audited). */
export async function linkCustomerEmail(c: C, customerId: string, authorization: string | undefined, email: string, code: string) {
  return withLinkAudit(c, customerId, "email", async () => {
    await strongGate(c, customerId, authorization)
    const { email: proven } = await consumeEmailCode(c, email, code, "link")
    await linkIdentToCustomer(c, customerId, { provider: "sedra_email", subject: proven, email: proven, emailVerified: true, emailAuthoritative: true, privateRelay: false })
  })
}

export async function listSignInMethods(c: C, customerId: string) {
  const rows = await identitiesOf(c, customerId)
  return rows.map((r) => ({
    id: r.id, method: String(r.provider).replace(/^sedra_/, ""), label: r.provider === "sedra_qa_google" ? "Google (QA)" : r.provider === "sedra_qa_apple" ? "Apple (QA)" : r.provider === "emailpass" ? "Email and password" : r.provider === "sedra_email" ? "Email code" : r.provider === "sedra_apple" ? "Apple" : r.provider === "sedra_google" ? "Google" : r.provider,
    email: r.user_metadata?.email ?? (String(r.entity_id).includes("@") ? r.entity_id : null), email_verified: r.user_metadata?.email_verified ?? r.provider === "sedra_email",
    email_authoritative: methodEmailProven(r), added_at: r.created_at,
  }))
}

export async function removeSignInMethod(c: C, customerId: string, providerIdentityId: string) {
  const rows = await identitiesOf(c, customerId)
  const r = rows.find((x) => x.id === providerIdentityId)
  if (!r) throw new FouladError("not_found", "Sign-in method not found")
  if (rows.length <= 1) throw new FouladError("conflict", "This is your only way to sign in. Add another method first.", { reason: "last_method" })
  const auth = c.resolve(Modules.AUTH)
  const siblings = rows.filter((x) => x.auth_identity_id === r.auth_identity_id)
  if (siblings.length <= 1) await auth.deleteAuthIdentities([r.auth_identity_id])
  else await auth.deleteProviderIdentities([r.id])
  return { removed: providerIdentityId }
}

/* ---------------------------------------------------------------- hub sign-in codes (redirect flows) */

/** One-time code (2 minutes) that the central account page exchanges for a token after an Apple/Google redirect. */
export async function issueCompletionCode(c: C, payload: { token: string; customer_id: string; return_to: string | null; claim_available?: boolean }) {
  const code = `sdr_cs_${crypto.randomBytes(24).toString("base64url")}`
  await put(c, `sedra:cust:complete:${sha(code)}`, payload, 120)
  return code
}
export async function takeCompletionCode(c: C, code: string) {
  const k = `sedra:cust:complete:${sha(String(code))}`
  const v = await get(c, k)
  if (!v) throw new FouladError("unauthenticated", "Sign-in expired. Try again.", { reason: "invalid_code" })
  await drop(c, k)
  return v
}

/* ---------------------------------------------------------------- verified phone (owner decision 2026-11-30) */

/** Whether a phone sign-in method row records a production verification of a real number. */
export function methodPhoneVerified(r: { provider: string; user_metadata?: any }) {
  const m = r.user_metadata ?? {}
  return r.provider === "sedra_phone" && typeof m.phone_e164 === "string" && !!m.phone_verified_at && m.phone_production === true && m.phone_test_number !== true && !isTestPhoneNumber(m.phone_e164)
}

/**
 * Whether a registered customer has a verified mobile number (owner decision 2026-11-30: a verified phone-only account
 * satisfies a business's mandatory sign-in requirement). Only phone methods with a recorded production verification
 * of a real number count (methodPhoneVerified): identities from before this record, Firebase test numbers and
 * fictional numbers never do. Not wired into checkout here: the checkout rule (PR #73) uses it.
 */
export async function customerHasVerifiedPhone(c: C, customerId: string) {
  return (await identitiesOf(c, customerId)).some((r) => methodPhoneVerified(r))
}
