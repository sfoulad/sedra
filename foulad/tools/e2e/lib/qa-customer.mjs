import fs from "node:fs"
// Signed-in QA customer for the acceptance suites (D15, SEDRA_CUSTOMER_AUTH_V2=qa).
//
// On businesses flagged settings.test_business (qa-shop, qa-market) Core refuses guest checkout (payment-session creation and
// completion answer 401 sign_in_required, bookings' deposits too) and closes customer email codes and email+password sign-in
// in the QA context. A customer signed in with a Firebase TEST number (fictional +1 NXX 555-01XX range, no SMS is sent) counts
// as a verified contact, but only for carts made up entirely of test businesses. This module signs such a customer in.
//
//   QA_PHONE_NUMBER   a Firebase test number, e.g. +16505550102 (fallback +16505550103)
//   QA_PHONE_CODE     the 6-digit code the owner set for that number in the Firebase console
//   (optional second identity, only for checks that need two different customers:
//    QA_PHONE_NUMBER_2 / QA_PHONE_CODE_2, see signInQaCustomer({ slot: 2 }))
//
// The code is a secret: it is read from the environment, sent to Core and never printed, logged or put in an error message.
// Phone numbers are masked in everything this module prints or throws (the first two and last two digits stay). Nothing here is
// ever committed with a value; the operator keeps the code in the Mac Keychain and exports it for the run.
//
// Only call it against a QA business. The caller decides whether D15 applies (see qaCheckoutPolicy): with the flag off or for a
// real business the suites keep their guest and email paths and never need these variables.

/**
 * Placeholder reCAPTCHA token for a Firebase TEST number. In test_only mode Core skips its own reCAPTCHA assessment for a test
 * number and passes this token on to Firebase, which does not check it for a test number either. It is NOT a real reCAPTCHA
 * token and must never be used for a real number. At least 20 characters (the route's minimum).
 */
export const QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER = "qa-firebase-test-number-placeholder-recaptcha-token"

const ENV = {
  1: { phone: "QA_PHONE_NUMBER", code: "QA_PHONE_CODE" },
  2: { phone: "QA_PHONE_NUMBER_2", code: "QA_PHONE_CODE_2" },
}

/** +16505550102 -> +1********02: only the country digit and the last two digits are kept. */
export function maskPhone(p) {
  const s = String(p ?? "").trim()
  if (!s) return "[no number]"
  const digits = s.replace(/\D/g, "")
  if (digits.length < 6) return "[number]"
  return `${s.startsWith("+") ? "+" : ""}${digits.slice(0, 1)}${"*".repeat(Math.max(0, digits.length - 3))}${digits.slice(-2)}`
}

export class QaCustomerConfigError extends Error {
  constructor(message) { super(message); this.name = "QaCustomerConfigError" }
}
/** Firebase rejected the placeholder reCAPTCHA token for the test number (Core: reason captcha_failed). Never retried. */
export class QaCaptchaRejectedError extends Error {
  constructor(phone) {
    super(`Firebase rejected the test-number placeholder reCAPTCHA token for ${maskPhone(phone)} (phone/start answered reason captcha_failed). `
      + "Core must be told: the QA test-number sign-in cannot work until Core accepts the placeholder for a test number. Not retried.")
    this.name = "QaCaptchaRejectedError"
    this.reason = "captcha_failed"
  }
}
/**
 * Core answered phone/start with app_check_required or app_check_invalid. The suites send no App Check token (an automated client
 * cannot mint one). Core relaxes that only for a fictional test number in a QA context in qa mode (flow.ts appCheckExempt:
 * customerAuthV2Mode === "qa"); with SEDRA_CUSTOMER_AUTH_V2=1 the exemption does not apply. Never retried; not a test defect.
 */
export class QaAppCheckRequiredError extends Error {
  constructor(phone, reason) {
    super(`Core refused the QA test-number sign-in for ${maskPhone(phone)} at phone/start: reason ${reason}. The suite sends no App Check token. `
      + "Core exempts a configured fictional test number from App Check only in a QA context (a flagged test business's publishable key or a signed QA link), "
      + "with SEDRA_CUSTOMER_AUTH_V2=qa or =1. Check that the key is a test business's and the number is configured. Not retried.")
    this.name = "QaAppCheckRequiredError"
    this.reason = reason
  }
}
export class QaCustomerSignInError extends Error {
  constructor(step, status, reason, phone) {
    super(`QA customer sign-in failed at ${step} for ${maskPhone(phone)}: HTTP ${status}${reason ? ` reason ${reason}` : ""}`)
    this.name = "QaCustomerSignInError"
    this.step = step
    this.status = status
    this.reason = reason ?? null
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const trimBase = (b) => String(b ?? "").replace(/\/$/, "")

async function call(base, method, path, { token, pk, body } = {}, { retries = 0 } = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(trimBase(base) + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(pk ? { "x-publishable-api-key": pk } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await r.json().catch(() => null)
    if (r.status === 429 && i < retries) { await sleep(Math.min(65_000, (json?.error?.details?.retry_after_ms ?? 10_000) + 500)); continue }
    return { status: r.status, json }
  }
}

/** The QA number and code for a slot, or a clear error naming what is missing (never the values). */
export function qaPhoneFromEnv(env = process.env, slot = 1) {
  const names = ENV[slot]
  if (!names) throw new QaCustomerConfigError(`unknown QA customer slot ${slot}`)
  const phone = String(env[names.phone] ?? "").trim()
  const code = String(env[names.code] ?? "").trim()
  const missing = [!phone && names.phone, !code && names.code].filter(Boolean)
  if (missing.length) {
    throw new QaCustomerConfigError(`${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set. The server reports customer authentication v2 (D15) for this business, so checkout needs a signed-in `
      + `QA customer: export ${names.phone} (a Firebase test number, +1 NXX 555-01XX) and ${names.code} (the code the owner set for it in the Firebase console; keep it in the Keychain, never in the repository).`)
  }
  return { phone, code }
}

/**
 * Signs in the QA customer by phone code against Core's shopper phone flow and returns { token, customer_id }.
 *   POST /sedra/customer/auth/phone/start  { phone, recaptcha: { version: "v2", token: <placeholder> } }  -> { verification_id }
 *   POST /sedra/customer/auth/phone/verify { verification_id, code }                                    -> { token, customer_id, ... }
 * The publishable key (a test business's) puts the request in the QA context, where phone sign-in is open for test numbers only.
 */
/**
 * Session cache (QA_SESSION_CACHE): Core limits sign-ins per number (per_phone_hour, per_phone_day), test numbers included. When the
 * variable names a file path, the first sign-in of a run is written to `<path>.slot<N>.json` (mode 600) and later calls, from this
 * suite or another suite of the same run, reuse it while GET /store/customers/me still accepts the token. `fresh: true` always
 * signs in anew (and replaces the cached session), e.g. after the account was deleted. Without the variable nothing is cached.
 */
function cacheFile(env, slot) {
  const p = env.QA_SESSION_CACHE
  return p ? `${p}.slot${slot}.json` : null
}
function readCachedSession(env, slot) {
  const f = cacheFile(env, slot)
  if (!f || !fs.existsSync(f)) return null
  try {
    const s = JSON.parse(fs.readFileSync(f, "utf8"))
    return typeof s?.token === "string" && typeof s?.customer_id === "string" ? s : null
  } catch { return null }
}
function writeCachedSession(env, slot, session) {
  const f = cacheFile(env, slot)
  if (!f) return
  fs.writeFileSync(f, JSON.stringify(session), { mode: 0o600 })
  fs.chmodSync(f, 0o600)
}
/** Forgets the cached session of a slot (call after deleting that account). */
export function clearQaSessionCache({ env = process.env, slot = 1 } = {}) {
  const f = cacheFile(env, slot)
  if (f && fs.existsSync(f)) fs.rmSync(f)
}

export async function signInQaCustomer({ base, publishableKey, env = process.env, slot = 1, fresh = false, wrongCodeFirst = false } = {}) {
  if (!base) throw new QaCustomerConfigError("signInQaCustomer: base is required")
  if (!publishableKey) throw new QaCustomerConfigError("signInQaCustomer: publishableKey is required (a test business's key puts the request in the QA context)")
  if (!fresh && !wrongCodeFirst) {
    const cached = readCachedSession(env, slot)
    if (cached) {
      const me = await call(base, "GET", "/store/customers/me", { token: cached.token, pk: publishableKey })
      if (me.status === 200 && me.json?.customer?.id === cached.customer_id) return { token: cached.token, customer_id: cached.customer_id }
      clearQaSessionCache({ env, slot })
    }
  }
  const { phone, code } = qaPhoneFromEnv(env, slot)
  const start = await call(base, "POST", "/sedra/customer/auth/phone/start", {
    pk: publishableKey,
    body: { phone, recaptcha: { version: "v2", token: QA_TEST_NUMBER_RECAPTCHA_PLACEHOLDER } },
  }, { retries: 3 })
  const startReason = start.json?.error?.details?.reason
  if (startReason === "captcha_failed") throw new QaCaptchaRejectedError(phone)
  if (startReason === "app_check_required" || startReason === "app_check_invalid") throw new QaAppCheckRequiredError(phone, startReason)
  const vid = start.json?.verification_id
  if (start.status !== 200 || typeof vid !== "string" || !vid) throw new QaCustomerSignInError("phone/start", start.status, startReason, phone)
  // wrongCodeFirst: one code request covers the wrong-code check too (a wrong code leaves attempts on the same verification).
  let wrongCode = null
  if (wrongCodeFirst) {
    const w = await call(base, "POST", "/sedra/customer/auth/phone/verify", { pk: publishableKey, body: { verification_id: vid, code: code === "000000" ? "111111" : "000000" } })
    wrongCode = { status: w.status, reason: w.json?.error?.details?.reason ?? null }
  }
  const verify = await call(base, "POST", "/sedra/customer/auth/phone/verify", { pk: publishableKey, body: { verification_id: vid, code } }, { retries: 2 })
  const token = verify.json?.token
  const customerId = verify.json?.customer_id
  if (verify.status !== 200 || typeof token !== "string" || typeof customerId !== "string") {
    // phone_reassignment_check and phone_step_up_required wait for a person's choice: never answered automatically (it would
    // orphan the QA account); the reason is enough for the operator.
    throw new QaCustomerSignInError("phone/verify", verify.status, verify.json?.error?.details?.reason, phone)
  }
  writeCachedSession(env, slot, { token, customer_id: customerId })
  return wrongCodeFirst ? { token, customer_id: customerId, wrongCode } : { token, customer_id: customerId }
}

/** Attaches an existing cart to the signed-in customer (a cart created with Authorization: Bearer is attached already). */
export async function attachCartToCustomer({ base, publishableKey, cartId, token }) {
  const r = await call(base, "POST", `/store/carts/${cartId}/customer`, { token, pk: publishableKey, body: {} })
  if (r.status !== 200) throw new Error(`attaching cart ${cartId} to the QA customer failed: HTTP ${r.status}`)
  return r.json?.cart ?? null
}

/**
 * What the server says about checkout for this business: creates ONE empty cart (no items, nothing completed) with the
 * business's publishable key and reads GET /store/foulad/carts/:id/checkout-policy. customer_auth_v2 is true for a cart made
 * up only of test businesses when SEDRA_CUSTOMER_AUTH_V2=qa (or =1), false otherwise (flag unset, or a real business).
 * Suites branch on this: true -> the D15 behaviour, false -> the guest and email behaviour exactly as before.
 */
export async function qaCheckoutPolicy({ base, publishableKey, regionId = null }) {
  let region = regionId
  if (!region) region = (await call(base, "GET", "/store/regions?limit=1", { pk: publishableKey })).json?.regions?.[0]?.id
  const cart = (await call(base, "POST", "/store/carts", { pk: publishableKey, body: region ? { region_id: region } : {} })).json?.cart
  if (!cart?.id) throw new Error("checkout policy probe: could not create a cart")
  const p = await call(base, "GET", `/store/foulad/carts/${cart.id}/checkout-policy`, { pk: publishableKey }, { retries: 3 })
  if (p.status !== 200 || !p.json?.checkout) throw new Error(`checkout policy probe: HTTP ${p.status}`)
  const c = p.json.checkout
  return { customer_auth_v2: c.customer_auth_v2 === true, sign_in_required: c.sign_in_required === true, sign_in_methods: c.sign_in_methods ?? null, checkout: c }
}

/** Convenience: the mode flag only. */
export const customerAuthV2Reported = async (opts) => (await qaCheckoutPolicy(opts)).customer_auth_v2

/** Header that carries the checkout confirmation token on payment-session creation and on cart completion. */
export const CHECKOUT_CONFIRMATION_HEADER = "x-sedra-checkout-confirmation"

/**
 * D15 final confirmation (checkout-confirmation.ts): with customer_auth_v2 true, payment-session creation and cart completion need
 * the one-time token Core issues for the cart as it stands (prices, tax, delivery fee and stock revalidated). Call it AFTER the
 * shipping method is set and BEFORE the first payment session; send the returned `headers` on both calls. Core answers a guest
 * 401 sign_in_required, and 403 checkout_confirmation_not_available when D15 does not apply to the cart.
 */
export async function confirmCheckout({ base, publishableKey, cartId, token }) {
  const r = await call(base, "POST", `/store/foulad/carts/${cartId}/checkout-confirmation`, { token, pk: publishableKey, body: {} }, { retries: 3 })
  const c = r.json?.confirmation
  if (r.status !== 200 || !c?.token) throw new Error(`checkout confirmation for cart ${cartId} failed: HTTP ${r.status}${r.json?.error?.details?.reason ? ` reason ${r.json.error.details.reason}` : ""}`)
  if (c.can_confirm !== true) throw new Error(`checkout confirmation for cart ${cartId}: Core says the cart cannot be confirmed (stock or payment amount)`)
  return { token: c.token, headers: { [CHECKOUT_CONFIRMATION_HEADER]: c.token }, total: c.total, currency_code: c.currency_code }
}

/**
 * Whether a response is Core's guest refusal: 401 with details.reason sign_in_required (cart payment session and completion, and
 * online booking hold, confirm and payment all use it). Returns null when it is, else a short description of what came back, for the
 * assertion message. Pure; never prints a body.
 */
export function guestRefusalMismatch(r) {
  const reason = r?.json?.error?.details?.reason ?? null
  if (r?.status === 401 && reason === "sign_in_required") return null
  return `expected 401 sign_in_required, got ${r?.status ?? "no response"}${reason ? ` reason ${reason}` : ""}${r?.json?.error?.code ? ` code ${r.json.error.code}` : ""}`
}

/**
 * What a business's public checkout settings must report once guest checkout is prohibited platform-wide (owner 2026-12-04, customer
 * authentication v2 on): guest_checkout false, sign_in_required true, policy "sign_in_required", guest_checkout_prohibited true. Takes
 * the `checkout` object of GET /store/foulad/tenant and returns the list of mismatches (empty when it conforms). Pure.
 */
export function checkoutSettingsMismatches(checkout) {
  const c = checkout ?? {}
  const out = []
  if (c.guest_checkout !== false) out.push(`guest_checkout is ${JSON.stringify(c.guest_checkout)}, expected false`)
  if (c.sign_in_required !== true) out.push(`sign_in_required is ${JSON.stringify(c.sign_in_required)}, expected true`)
  if (c.policy !== "sign_in_required") out.push(`policy is ${JSON.stringify(c.policy)}, expected "sign_in_required"`)
  if (c.guest_checkout_prohibited !== true) out.push(`guest_checkout_prohibited is ${JSON.stringify(c.guest_checkout_prohibited)}, expected true`)
  return out
}
