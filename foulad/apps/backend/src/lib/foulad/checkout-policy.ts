import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { writeTenantSettingKeys } from "./tenant-settings"
import { TENANT_MODULE } from "../../modules/tenant"
import { DEVICE_MODULE } from "../../modules/device"
import { customerHasVerifiedContact, identitiesOf } from "./customer-auth"
import { isQaOAuthProvider } from "./qa-auth"
import { customerAuthStatus, offeredSignInMethods } from "./customer-auth-status"
import { FouladError, REASON_USER_MESSAGE } from "./errors"
import { cartTenantIds, customerAuthV2ForTenant, customerAuthV2ForTenants, customerAuthV2ForTenantId, customerAuthV2Mode } from "./customer-auth-v2"
import { isFlaggedTestBusiness } from "./production-metrics"

export { isFlaggedTestBusiness }

/**
 * Checkout authentication policy (ADR 0016): a Core rule, enforced for every channel on payment-session creation,
 * on cart completion (POST /store/carts/:id/complete) and on completion by a payment webhook. Browsing and carts
 * never need an account.
 *
 * 1. Flag off (SEDRA_CUSTOMER_AUTH_V2 unset: the rollback path, unchanged): guest checkout is the default for new businesses. A
 *    business may require customers to sign in (settings.checkout.guest_checkout=false); its explicit choice wins.
 *    SEDRA_SIGN_IN_REQUIRED_DEFAULT=1 switches the platform default for businesses that made no choice (unset: guest checkout).
 *    SUPERSEDED by point 5 as soon as customer authentication v2 applies: guest checkout is prohibited platform-wide (owner decision
 *    2026-12-04, ADR 0019 point 2). Nobody can newly store guest_checkout=true any more (setGuestCheckout refuses it, in every mode).
 * 2. A merchant's requirement is never bypassed. While no customer sign-in method is live, a cart that needs
 *    sign-in is refused with reason "sign_in_unavailable" (a customer who is not signed in cannot satisfy the
 *    requirement), instead of being let through as a guest.
 * 3. A cart follows the strictest policy among the businesses in it (the storefront owner and, on a marketplace,
 *    every vendor with an item in it). GET /store/sedra/carts/:id/checkout-policy tells the storefront before it
 *    collects checkout details.
 * 4. Owner decisions (2026-11-30): the signed-in owner's account must have a verified contact: a proven email
 *    (email code, or authoritative Google or Apple) or a verified phone (customerHasVerifiedContact). A password-only
 *    account is refused with "contact_unverified" until the shopper verifies one. Only methods operational for
 *    production shoppers count (liveSignInMethods = offeredSignInMethods; test-number-only phone does not). Requiring sign-in while
 *    none is operational is refused (no_eligible_sign_in_method); existing settings are never rewritten.
 * 5. Customer authentication v2 (D15, ADR 0019; release flag SEDRA_CUSTOMER_AUTH_V2=1, default off, customer-auth-v2.ts; "qa" applies it
 *    only to businesses flagged settings.test_business and to carts made up only of them, a real business is unchanged).
 *    Owner decision 2026-12-04 (permanent; supersedes the 2026-12-03 amendment that let a merchant allow guests): guest checkout is
 *    PROHIBITED for every business, marketplace and custom domain. Under v2 sign-in is always required and a stored
 *    settings.checkout.guest_checkout is ignored by the server (resolveCheckoutPolicy), whatever its value; the setting can no
 *    longer be set to true by anyone, assistants included. A marketplace cart and a cart that belongs to no business are held to the
 *    same rule. Sign-in needs an authenticated customer with a verified
 *    contact, and email codes and passwords are not sign-in methods for customers (liveSignInMethods reports email as off;
 *    phone counts; there is no password account, a guest is a guest). With no method live a cart that requires sign-in is
 *    refused (sign_in_unavailable), never opened to guests. Exempt, as before: in-person device vending carts (Core completes
 *    them for a device; isDeviceVendCart). Online bookings follow the same rule (booking/payment-sign-in.ts). Offline and assisted
 *    sales are recorded by authenticated staff (capabilities/orders-manage.ts orders.create, ADR 0019 point 6), not by this policy.
 */
export type SignInMethods = { email: boolean; apple: boolean; google: boolean; phone: boolean }

const settingsOf = (t: any) => (typeof t?.settings === "string" ? JSON.parse(t.settings) : t?.settings) ?? {}
/**
 * Whether a new shopper can satisfy a requirement: an operational sign-in method that verifies a contact (email code,
 * Google, Apple, or production phone codes). `m` is always the operational set (liveSignInMethods).
 */
const anyMethod = (m: SignInMethods, v2 = false) => (v2 ? m.apple || m.google || m.phone : m.email || m.apple || m.google || (PHONE_SIGN_IN_ON_WEB && m.phone))

/**
 * Whether phone counts towards a requirement being satisfiable (`sign_in_available`). The Sedra web storefront has
 * no phone sign-in yet (no client JavaScript), so while phone is the only operational method a web shopper could
 * not meet the requirement: phone does not count until the storefront offers it (#80 adds it on sedra.one/account).
 * A verified phone on the account still satisfies a requirement (customerHasVerifiedContact); this only decides
 * whether a business may turn the requirement on and whether new shoppers are told sign-in is available.
 */
export const PHONE_SIGN_IN_ON_WEB = false

export function platformDefaultRequiresSignIn(env: Record<string, string | undefined> = process.env) {
  return env.SEDRA_SIGN_IN_REQUIRED_DEFAULT === "1"
}

/**
 * Methods that count as "live" for a sign-in requirement: those Core offers to shoppers (customer-auth-status.ts
 * offeredSignInMethods), i.e. production-ready (configured, validated and switched on by the owner). In production
 * this is exactly productionSignInMethods(): phone with Firebase test numbers only does not count. A local
 * development or test process also counts test-only methods, so local checkout flows keep working.
 */
export function liveSignInMethods(env: Record<string, string | undefined> = process.env): SignInMethods {
  const m = offeredSignInMethods(env)
  // v2 ("1" only here): email is not a customer sign-in method (the merchant email code keeps its own status and routes).
  // In qa mode the same is applied per business (methodsForTenant), never to the platform-wide answer.
  return customerAuthV2Mode(env) === "on" ? { ...m, email: false } : m
}

/**
 * Email and password registration (Medusa emailpass, medusa-config.ts) is always open and is not a counted sign-in
 * method. Owner decision 3 (2026-11-30): an unverified email-and-password account does NOT satisfy a business's
 * sign-in requirement until it verifies an eligible contact (customerHasVerifiedContact: an email code, an
 * authoritative Google or Apple email, or a verified phone). Registration still creates an account; the shopper then
 * verifies by signing in with one of those. This flag only drives what Sedra SAYS
 * (`password_registration`, the registration note, the storefront's registration link), never what is enforced.
 */
export const PASSWORD_REGISTRATION_OPEN = true
/** Whether password registration is open right now: never with customer authentication v2. */
const passwordRegistrationOpen = (v2: boolean) => PASSWORD_REGISTRATION_OPEN && !v2

type Bi = { en: string; ar: string }

/** Operational methods that verify a shopper's contact, as words. */
function proofMethods(m: SignInMethods): { en: string[]; ar: string[] } {
  const en: string[] = [], ar: string[] = []
  if (m.email) { en.push("an email code"); ar.push("رمز يُرسل إلى بريدك") }
  if (m.google) { en.push("Google"); ar.push("Google") }
  if (m.apple) { en.push("Apple"); ar.push("Apple") }
  if (m.phone) { en.push("a phone code"); ar.push("رمز يُرسل إلى هاتفك") }
  return { en, ar }
}
const orJoin = (xs: string[], or: string) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} ${or} ${xs[xs.length - 1]}`)

/**
 * All checkout-authentication wording, in one place. Clients show user_message from the API (the storefront's
 * sign_in_unavailable and contact_unverified notices too).
 */
export const CHECKOUT_AUTH_COPY = {
  /** To merchants (app, assistants): sign-in required while no counted customer sign-in method is live. */
  merchant_unavailable: {
    en: "This business requires customers to sign in, but no eligible customer sign-in method (email code, Google or Apple) is available to shoppers right now, so new or unverified shoppers can't check out. Signed-in customers with a verified email or phone still can. Turn off the requirement, or wait until a method is available.",
    ar: "يشترط هذا النشاط التجاري تسجيل دخول العملاء، لكن لا توجد حاليًا طريقة دخول مؤهلة (رمز البريد أو Google أو Apple) متاحة للمتسوقين، لذا لا يستطيع المتسوقون الجدد أو غير الموثّقين إتمام الشراء. يستطيع العملاء المسجّلون ببريد أو هاتف مؤكد إتمامه. أوقف هذا الاشتراط، أو انتظر حتى تتوفر طريقة دخول.",
  } as Bi,
  /** v2 (ADR 0019): the same warning for the platform-wide rule, naming the methods customers actually have. */
  merchant_unavailable_v2: {
    en: "Customers must sign in to order, but no customer sign-in method (mobile number, Apple or Google) is available to shoppers right now, so checkout is closed until one is. Sedra never lets guests through instead.",
    ar: "يجب على العملاء تسجيل الدخول لإتمام الطلب، لكن لا توجد حاليًا طريقة دخول متاحة للعملاء (رقم الهاتف المحمول أو Apple أو Google)، لذا يتوقف الدفع حتى تتوفر طريقة. لا تسمح سيدرا بالشراء كضيف بدلًا من ذلك.",
  } as Bi,
  /** Refusal when a merchant tries to require sign-in while no eligible method is operational (decision 4). */
  activation_refused: REASON_USER_MESSAGE.no_eligible_sign_in_method as Bi,
  /** Shown with a sign-in request while password registration is open: a new password account is not enough on its own. */
  registration_note: { en: "You can create an account with a password, but you need to verify an email or phone number before you order.", ar: "يمكنك إنشاء حساب بكلمة مرور، لكن يلزم تأكيد بريد إلكتروني أو رقم هاتف قبل الطلب." } as Bi,
  shopper: {
    sign_in_required: (_m: SignInMethods) => ({ message: "Please sign in to complete your order.", user_message: { en: "Sign in to place your order", ar: "سجّل الدخول لإتمام طلبك" } }),
    cart_not_signed_in: (_m: SignInMethods) => ({ message: "Sign in with the account this cart belongs to, then place your order.", user_message: { en: "Sign in with your account to place your order", ar: "سجّل الدخول بحسابك لإتمام طلبك" } }),
    sign_in_unavailable: (_m: SignInMethods) => {
      const user_message = { ...REASON_USER_MESSAGE.sign_in_unavailable }
      return { message: user_message.en, user_message }
    },
    contact_unverified: (m: SignInMethods) => {
      const p = proofMethods(m)
      const user_message = p.en.length
        ? { en: `Verify your email or phone number to place your order: sign in with ${orJoin(p.en, "or")}.`, ar: `أكّد بريدك الإلكتروني أو رقم هاتفك لإتمام طلبك: سجّل الدخول باستخدام ${orJoin(p.ar, "أو")}.` }
        : { en: "This store requires a verified email or phone number to order, and verification isn't available right now. Please contact the store.", ar: "يتطلب هذا المتجر بريدًا إلكترونيًا أو رقم هاتف مؤكدًا لإتمام الطلب، والتأكيد غير متاح حاليًا. يرجى التواصل مع المتجر." }
      return { message: user_message.en, user_message }
    },
  },
}

/**
 * Policy summary for platform admins (admin business detail): the persistent warning when a stored requirement cannot
 * be met because no eligible method is operational (checkout refused; ADR 0016, decision 4).
 */
export function checkoutPolicySummary(t: any, methods: SignInMethods = liveSignInMethods()) {
  const p: any = checkoutPolicy(t, methods)
  return { sign_in_required: p.sign_in_required, sign_in_available: p.sign_in_available, source: p.source, checkout_blocked_reason: p.checkout_blocked_reason ?? null, warning: p.warning ?? null, warning_user_message: p.warning_user_message ?? null }
}

/** @deprecated name kept for callers; see CHECKOUT_AUTH_COPY.merchant_unavailable (en). */
export const SIGN_IN_UNAVAILABLE_WARNING = CHECKOUT_AUTH_COPY.merchant_unavailable.en

/**
 * Pure policy resolution (unit-tested).
 * - v2 (D15, owner 2026-12-04): sign-in is ALWAYS required. A stored settings.checkout.guest_checkout is ignored (reported only as
 *   stored_guest_setting_ignored). source is "platform"; guest_checkout is false; policy is "sign_in_required".
 * - Flag off (the rollback path, ADR 0016, unchanged): the merchant's requirement is reported and enforced as set, never dropped.
 * Additive fields since 2026-12-04: policy, guest_checkout_prohibited, stored_guest_setting_ignored and source "platform".
 */
export function resolveCheckoutPolicy(settings: any, methods: SignInMethods, requireByDefault: boolean, v2 = false) {
  const explicit = settings?.checkout?.guest_checkout
  const signInRequired = v2 ? true : typeof explicit === "boolean" ? !explicit : requireByDefault
  const available = anyMethod(methods, v2)
  return {
    guest_checkout: !signInRequired,
    sign_in_required: signInRequired,
    sign_in_available: available,
    /** "platform": the prohibition (v2). "business" and "platform_default" only describe the flag-off rollback path. */
    source: v2 ? ("platform" as const) : typeof explicit === "boolean" ? ("business" as const) : ("platform_default" as const),
    business_setting: v2 ? null : typeof explicit === "boolean" ? explicit : null,
    platform_default: v2 || requireByDefault ? ("sign_in_required" as const) : ("guest_allowed" as const),
    /** The effective rule for this business: sign-in required, or (flag off only, until v2 is switched on) guests allowed. */
    policy: signInRequired ? ("sign_in_required" as const) : ("guest_allowed_until_v2" as const),
    /** Always true: guest checkout is prohibited platform-wide (owner 2026-12-04); it takes effect as soon as v2 applies. */
    guest_checkout_prohibited: true as const,
    /** v2 only: a stored guest_checkout=true that the server now ignores (the platform admin audit lists these businesses). */
    stored_guest_setting_ignored: v2 && explicit === true,
    customer_auth_v2: v2,
    // Checkout is refused (not opened to guests) until a sign-in method is live.
    ...(signInRequired && !available ? (() => {
      const w = v2 ? CHECKOUT_AUTH_COPY.merchant_unavailable_v2 : CHECKOUT_AUTH_COPY.merchant_unavailable
      return { checkout_blocked_reason: "sign_in_unavailable" as const, warning: w.en, warning_user_message: { ...w } }
    })() : {}),
    sign_in_methods: methods,
  }
}

export type CheckoutPolicy = ReturnType<typeof resolveCheckoutPolicy>

/**
 * QA path (D15 slice 7, decided 2026-12-02): only a business flagged `settings.test_business === true` (the flag source of
 * qa-visibility.ts and production-metrics; never a handle prefix) may count a `test_only` phone method (Firebase test numbers, no
 * SMS cost) as live. A real business never does. Applies only where D15 applies to that business (customerAuthV2ForTenant):
 * email is not a customer method there, and the test-number phone method counts for a flagged test business.
 */
export function methodsForTenant(t: any, methods: SignInMethods, env: Record<string, string | undefined> = process.env, v2: boolean = customerAuthV2ForTenant(t, env)): SignInMethods {
  if (!v2) return methods
  const base = { ...methods, email: false }
  if (base.phone || !isFlaggedTestBusiness(t)) return base
  const phone = customerAuthStatus(env).phone
  return phone.status === "test_only" ? { ...base, phone: true } : base
}

/** `v2`: whether D15 applies to this business; defaults to the business itself, a cart passes its own answer (every business in it must be a test business). */
export function checkoutPolicy(t: any, methods: SignInMethods = liveSignInMethods(), env: Record<string, string | undefined> = process.env, v2: boolean = customerAuthV2ForTenant(t, env)): CheckoutPolicy {
  return resolveCheckoutPolicy(settingsOf(t), methodsForTenant(t, methods, env, v2), platformDefaultRequiresSignIn(env), v2)
}

/** Reason sent when anyone tries to allow guest checkout (owner decision 2026-12-04). */
export const GUEST_CHECKOUT_PROHIBITED = "guest_checkout_prohibited"

/** The refusal for guest_checkout=true: 403, reason guest_checkout_prohibited, en/ar message. Same for the app, the admin, MCP and API clients. */
export const guestCheckoutProhibited = () => new FouladError("forbidden", REASON_USER_MESSAGE.guest_checkout_prohibited.en, { reason: GUEST_CHECKOUT_PROHIBITED }, { ...REASON_USER_MESSAGE.guest_checkout_prohibited })

/**
 * Guest checkout can no longer be allowed (owner decision 2026-12-04, ADR 0019 point 2): guest=true is refused with
 * guest_checkout_prohibited in EVERY mode (flag off included), so no new guest setting is ever stored, by a person or by an
 * assistant. guest=false (requires sign-in; accepted for compatibility) and null (clears the stored value) are still accepted
 * and change only settings.checkout.guest_checkout. Under v2 the stored value is ignored by the server either way.
 * With the flag off, requiring sign-in while no eligible sign-in method is operational is refused (conflict,
 * reason no_eligible_sign_in_method; decision 4). Stored values are never rewritten except by this explicit call: they keep
 * being enforced as before (flag off) or ignored (v2).
 */
export async function setGuestCheckout(c: any, tenantId: string, guest: boolean | null, methods: SignInMethods = liveSignInMethods()) {
  if (guest === true) throw guestCheckoutProhibited()
  // Decision 4: requiring sign-in is refused while no eligible method is operational (flag off only). Under v2 (for this business)
  // sign-in is already the platform rule, so storing false adds nothing to refuse.
  if (guest === false && !(await customerAuthV2ForTenantId(c, tenantId)) && !anyMethod(methods, false)) {
    throw new FouladError("conflict", CHECKOUT_AUTH_COPY.activation_refused.en, { reason: "no_eligible_sign_in_method", sign_in_methods: methods }, { ...CHECKOUT_AUTH_COPY.activation_refused })
  }
  const tenants = c.resolve(TENANT_MODULE)
  const t = await tenants.retrieveTenant(tenantId)
  const s = settingsOf(t)
  const checkout = { ...(s.checkout ?? {}) }
  if (guest === null) delete checkout.guest_checkout
  else checkout.guest_checkout = guest
  // Only the checkout key is written (never a stale copy of other keys such as vat).
  const settings = await writeTenantSettingKeys(c, t.id, { checkout })
  return checkoutPolicy({ ...t, settings }, methods)
}

export type CartCheckoutPolicy = CheckoutPolicy & {
  /** Businesses in the cart (owner first). */
  tenant_ids: string[]
  /** Businesses in the cart that require sign-in (public fields only). */
  requiring: { id: string; handle: string; name: string }[]
}

/**
 * The policy that governs a cart: the strictest of the businesses in it, that is the business that owns the cart's
 * sales channel and, for a marketplace cart, every vendor with an item in it (same set as the commercial lock).
 * Strict: a failed marketplace listings lookup is retried once, then fails closed (503 unavailable) instead of
 * dropping a vendor. This applies to every marketplace cart, also one where every business allows guests.
 * null when the cart belongs to no business (no-op).
 */
export async function checkoutPolicyOfCart(c: any, cartId: string, methods: SignInMethods = liveSignInMethods()): Promise<CartCheckoutPolicy | null> {
  const ids = await cartTenantIds(c, cartId)
  // v2 ("1" only): a cart that belongs to no business is held to the platform rule too (otherwise it would complete as a guest).
  // In qa mode such a cart is not "made up of test businesses", so it stays as it was.
  if (!ids.length) return customerAuthV2Mode() === "on" ? { ...resolveCheckoutPolicy({}, methods, true, true), tenant_ids: [], requiring: [] } : null
  const tenants = c.resolve(TENANT_MODULE)
  const rows: any[] = []
  for (const id of ids) rows.push(await tenants.retrieveTenant(id))
  // One answer for the whole cart: with "qa", D15 applies only when EVERY business in it is a flagged test business.
  const v2 = customerAuthV2ForTenants(rows)
  let chosen: CheckoutPolicy | null = null
  const requiring: CartCheckoutPolicy["requiring"] = []
  rows.forEach((t, i) => {
    const p = checkoutPolicy(t, methods, process.env, v2)
    if (p.sign_in_required) requiring.push({ id: t.id ?? ids[i], handle: t.handle, name: t.name })
    // Strictest wins: a requirement beats none; then a business whose sign-in cannot be satisfied (a real business next to a test one).
    if (!chosen || (p.sign_in_required && !chosen.sign_in_required) || (p.sign_in_required && chosen.sign_in_required && chosen.sign_in_available && !p.sign_in_available)) chosen = p
  })
  return { ...(chosen as unknown as CheckoutPolicy), tenant_ids: ids, requiring }
}

const cartOwner = async (c: any, cartId: string) =>
  (await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "cart", fields: ["id", "customer_id", "customer.has_account"], filters: { id: cartId } })).data[0]

/**
 * In-person vending carts are created and completed by Core for a device (no shopper session); see devices.ts.
 * Only a server-stored vend transaction for this exact cart counts; cart metadata (client-writable) never does.
 */
export async function isDeviceVendCart(c: any, cartId: string) {
  const [vend] = await c.resolve(DEVICE_MODULE).listVendTransactions({ cart_id: cartId }, { take: 1, select: ["id", "cart_id"] })
  return !!vend && vend.cart_id === cartId
}

/** Why a cart that needs sign-in is refused: no method live → sign_in_unavailable, else the given reason. */
const refusal = <R extends string>(policy: CheckoutPolicy, reason: R) => (policy.sign_in_available ? reason : ("sign_in_unavailable" as const))

export type SignInRefusalReason = "sign_in_required" | "cart_not_signed_in" | "sign_in_unavailable" | "contact_unverified"

/** The account cart's owner has a verified contact (owner decisions 2-3, 2026-11-30; customer-auth.ts customerHasVerifiedContact). */
const ownerContactVerified = async (c: any, cart: any, tenantIds: string[] = [], v2 = false) =>
  (await customerHasVerifiedContact(c, String(cart.customer_id))) || (await qaPhoneContactVerified(c, String(cart.customer_id), tenantIds, v2)) || (await qaOAuthContactVerified(c, String(cart.customer_id), tenantIds, v2))

/**
 * QA path: a Firebase TEST number (no SMS was ever sent) verifies the contact only for carts whose businesses are ALL flagged
 * `settings.test_business` (flag on). A real business is never satisfied by a test number.
 */
async function qaPhoneContactVerified(c: any, customerId: string, tenantIds: string[], v2: boolean) {
  if (!v2 || !tenantIds.length) return false
  const tenants = c.resolve(TENANT_MODULE)
  for (const id of tenantIds) if (!isFlaggedTestBusiness(await tenants.retrieveTenant(id))) return false
  return (await identitiesOf(c, customerId)).some((r) => r.provider === "sedra_phone" && r.user_metadata?.phone_test_number === true && !!r.user_metadata?.phone_verified_at)
}

/**
 * QA path, same rule as the test number: a QA Apple/Google sign-in (sedra_qa_google / sedra_qa_apple) whose provider email was proven
 * verifies the contact only for carts whose businesses are ALL flagged `settings.test_business` (flag on). Never a real or mixed cart.
 */
async function qaOAuthContactVerified(c: any, customerId: string, tenantIds: string[], v2: boolean) {
  if (!v2 || !tenantIds.length) return false
  const tenants = c.resolve(TENANT_MODULE)
  for (const id of tenantIds) if (!isFlaggedTestBusiness(await tenants.retrieveTenant(id))) return false
  return (await identitiesOf(c, customerId)).some((r) => isQaOAuthProvider(r.provider) && r.user_metadata?.qa_email_proven === true)
}

/**
 * Whether this request may complete the cart: guests are allowed, or the cart belongs to the signed-in customer
 * account (a registered customer, not a guest record with the same email) whose email is proven. An authenticated
 * owner with a proven email satisfies the requirement; an owner whose email is not proven (a password-only account)
 * is refused with contact_unverified; anyone else is refused (sign_in_unavailable while no sign-in method is live).
 */
export async function mayCompleteCart(c: any, cartId: string, policy: CheckoutPolicy, customerId: string | null): Promise<{ ok: true } | { ok: false; reason: SignInRefusalReason }> {
  if (!policy.sign_in_required) return { ok: true }
  if (!customerId) return { ok: false, reason: refusal(policy, "sign_in_required") }
  const cart = await cartOwner(c, cartId)
  if (!cart || cart.customer_id !== customerId || !cart.customer?.has_account) return { ok: false, reason: refusal(policy, "cart_not_signed_in") }
  if (!(await ownerContactVerified(c, cart, (policy as any).tenant_ids ?? [], policy.customer_auth_v2))) return { ok: false, reason: "contact_unverified" }
  return { ok: true }
}

/**
 * Cart-level rule for paths without a shopper request (payment webhooks completing the cart, server-side
 * completions): when sign-in is required, the cart must belong to a registered customer account with a proven
 * email (contact_unverified otherwise). Device vending carts are exempt. The HTTP completion route also checks that the requester is
 * that customer (mayCompleteCart).
 */
export async function cartSignInCheck(c: any, cartId: string): Promise<{ ok: true; policy: CartCheckoutPolicy | null } | { ok: false; reason: SignInRefusalReason; policy: CartCheckoutPolicy }> {
  const policy = await checkoutPolicyOfCart(c, cartId)
  if (!policy || !policy.sign_in_required) return { ok: true, policy }
  const cart = await cartOwner(c, cartId)
  if (cart?.customer_id && cart.customer?.has_account && (await ownerContactVerified(c, cart, policy.tenant_ids ?? [], policy.customer_auth_v2))) return { ok: true, policy }
  if (await isDeviceVendCart(c, cartId)) return { ok: true, policy }
  if (cart?.customer_id && cart.customer?.has_account) return { ok: false, reason: "contact_unverified", policy }
  return { ok: false, reason: refusal(policy, "sign_in_required"), policy }
}

/** Shown with a sign-in request while password registration is open and sign-in works (a password account must still verify). */
function registrationNote(policy: CheckoutPolicy, reason: SignInRefusalReason | null): Bi | null {
  return passwordRegistrationOpen(policy.customer_auth_v2) && policy.sign_in_available && reason === "sign_in_required" ? { ...CHECKOUT_AUTH_COPY.registration_note } : null
}

/** Public, storefront-safe summary of a cart's checkout policy, for the requester (GET /store/sedra/carts/:id/checkout-policy). */
export async function cartCheckoutNotice(c: any, cartId: string, customerId: string | null) {
  const policy = await checkoutPolicyOfCart(c, cartId)
  const sign_in_methods = policy?.sign_in_methods ?? liveSignInMethods()
  const v2 = policy?.customer_auth_v2 ?? false
  if (!policy || !policy.sign_in_required) {
    return { sign_in_required: false, sign_in_available: anyMethod(sign_in_methods, v2), verified_contact_required: false, reason: null, businesses: [], sign_in_methods, password_registration: passwordRegistrationOpen(v2), customer_auth_v2: v2, may_checkout: true, refusal_reason: null, user_message: null, registration_note: null }
  }
  const r = await mayCompleteCart(c, cartId, policy, customerId)
  const reason = !policy.sign_in_available ? "sign_in_unavailable" : policy.tenant_ids.length > 1 ? "marketplace_strictest" : "business_policy"
  return {
    sign_in_required: true,
    sign_in_available: policy.sign_in_available,
    verified_contact_required: true,
    reason: reason as "business_policy" | "marketplace_strictest" | "sign_in_unavailable",
    businesses: policy.requiring.map(({ handle, name }) => ({ handle, name })),
    sign_in_methods,
    password_registration: passwordRegistrationOpen(v2),
    customer_auth_v2: v2,
    may_checkout: r.ok,
    refusal_reason: r.ok ? null : r.reason,
    // What to tell this shopper (CHECKOUT_AUTH_COPY), so clients do not keep their own copy of the wording.
    user_message: r.ok ? null : { ...CHECKOUT_AUTH_COPY.shopper[r.reason](sign_in_methods).user_message },
    registration_note: registrationNote(policy, r.ok ? null : r.reason),
  }
}

/**
 * Refusal for the store routes: Medusa-style top-level fields plus Sedra's error envelope (sendError shape), with
 * user_message as { en, ar } like errors.ts USER_MESSAGE. Wording: CHECKOUT_AUTH_COPY.
 * - sign_in_required: 401 (not signed in; sign in and retry).
 * - cart_not_signed_in: 403 (signed in, but the cart is not this customer's account cart).
 * - sign_in_unavailable: 403 (no counted sign-in method is live; contact the store).
 * - contact_unverified: 403 (the signed-in owner's email is not proven; verify it with an email code, Google or Apple).
 */
export function signInRefusal(reason: SignInRefusalReason, methods: SignInMethods, businesses?: { handle: string; name: string }[], v2: boolean = customerAuthV2Mode() === "on") {
  const details = { reason, sign_in_methods: methods, password_registration: passwordRegistrationOpen(v2), ...(businesses?.length ? { businesses } : {}) }
  const copy = CHECKOUT_AUTH_COPY.shopper[reason](methods)
  const unauth = reason === "sign_in_required"
  const error = new FouladError(unauth ? "unauthenticated" : "forbidden", copy.message, details).toJSON()
  return {
    status: unauth ? 401 : 403,
    body: { ok: false, status: "error", type: unauth ? "unauthorized" : "not_allowed", code: "sign_in_required", message: copy.message, error: { ...error, user_message: { ...copy.user_message } } },
  }
}

/** @deprecated use signInRefusal (status + body). Kept for callers of the 401 body. */
export function signInRequiredBody(reason: SignInRefusalReason, methods: SignInMethods, v2?: boolean) {
  return signInRefusal(reason, methods, undefined, v2).body
}

/** Message for the completion hook (MedusaError, no HTTP response): the reason is machine-readable at the end. */
export function signInRefusalMessage(reason: SignInRefusalReason, methods: SignInMethods = liveSignInMethods()) {
  return `${CHECKOUT_AUTH_COPY.shopper[reason](methods).message} Reason: ${reason}`
}
