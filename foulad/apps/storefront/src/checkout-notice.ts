/**
 * Checkout authentication notice (pure, unit-tested). Core decides the policy for the cart (the strictest business
 * in it) and enforces it on payment and completion; the storefront explains it BEFORE collecting contact and
 * address details, in English and Arabic, from GET /store/sedra/carts/:id/checkout-policy.
 * A business that requires sign-in also requires a verified contact (owner decisions 2026-11-30): a password-only
 * account must verify an email (email code, Google or Apple) or a phone number before it can order.
 */
type Bi = { en: string; ar: string }

export type CartCheckoutPolicy = {
  sign_in_required: boolean
  sign_in_available: boolean
  /** A requirement also needs a verified contact (email or phone) on the account. */
  verified_contact_required?: boolean
  reason: null | "business_policy" | "marketplace_strictest" | "sign_in_unavailable"
  businesses: { handle: string; name: string }[]
  /** The sign-in methods live for this cart (Core: production only). */
  sign_in_methods?: { phone?: boolean; apple?: boolean; google?: boolean; email?: boolean }
  /** Email and password registration is open (the account still has to verify a contact before ordering). */
  password_registration?: boolean
  /** Customer authentication v2 is on (D15): sign-in only by mobile number, Apple or Google; checkout needs a confirmation. */
  customer_auth_v2?: boolean
  may_checkout: boolean
  refusal_reason: null | "sign_in_required" | "cart_not_signed_in" | "sign_in_unavailable" | "contact_unverified"
  /** Core's wording for this shopper (single source of the copy). */
  user_message?: Bi | null
  /** Core's note that a password account must verify a contact (shown with a sign-in request). */
  registration_note?: Bi | null
}

export type CheckoutNotice = {
  /** true: do not show the checkout forms (details cannot lead to an order). */
  block: boolean
  /** true: offer the sign-in link. */
  signIn: boolean
  /** true: offer the verify link (the sign-in choices: email code, Google, Apple, phone). */
  verify: boolean
  /** true: offer the email and password registration link (/account/register?next=/checkout). */
  register: boolean
  /** true: guests may check out (flag-off rollback only; always false with customer authentication v2). */
  guestAllowed: boolean
  message: string | null
}

const names = (p: CartCheckoutPolicy) => p.businesses.map((b) => b.name).filter(Boolean).join(", ")
const pick = (b: Bi | null | undefined, ar: boolean) => (b ? (ar ? b.ar : b.en) : null)
const NONE: CheckoutNotice = { block: false, signIn: false, verify: false, register: false, guestAllowed: false, message: null }

export function checkoutNotice(p: CartCheckoutPolicy | null, locale: "en" | "ar" | string, loggedIn: boolean): CheckoutNotice {
  const ar = locale === "ar"
  // Guest checkout is prohibited under customer authentication v2 (owner 2026-12-04): never offered there, whatever Core says. Only the flag-off
  // rollback path (ADR 0016) still reports guestAllowed.
  if (!p || !p.sign_in_required) return { ...NONE, signIn: !loggedIn, guestAllowed: !p?.customer_auth_v2 }
  if (p.may_checkout) return NONE
  if (p.reason === "sign_in_unavailable" || !p.sign_in_available) {
    // Wording comes from Core (CHECKOUT_AUTH_COPY); the fallback only covers an older API. No registration link:
    // a new password account could not verify a contact while no eligible method is operational.
    return { ...NONE, block: true, message: pick(p.user_message, ar) ?? (ar ? "يتطلب هذا المتجر حسابًا لإتمام الطلب." : "This store requires an account to order.") }
  }
  if (p.refusal_reason === "contact_unverified") {
    return { ...NONE, block: true, verify: true, message: pick(p.user_message, ar) ?? (ar ? "أكّد بريدك الإلكتروني أو رقم هاتفك لإتمام طلبك." : "Verify your email or phone number to place your order.") }
  }
  if (p.refusal_reason === "cart_not_signed_in" && loggedIn) {
    return { ...NONE, block: true, signIn: true, message: ar ? "هذه السلة ليست مرتبطة بحسابك. سجّل الدخول بالحساب الصحيح لإتمام الطلب." : "This cart is not linked to your account. Sign in with the right account to place your order." }
  }
  // Customer authentication v2 has no password accounts: no registration link and no note about verifying a password account.
  const note = p.customer_auth_v2 ? null : pick(p.registration_note, ar)
  const withNote = (m: string) => (note ? `${m} ${note}` : m)
  const register = !!p.password_registration && !loggedIn && !p.customer_auth_v2
  if (p.reason === "marketplace_strictest") {
    const n = names(p)
    return {
      ...NONE, block: true, signIn: true, register,
      message: withNote(ar
        ? `يتطلب بائع واحد أو أكثر في سلتك${n ? ` (${n})` : ""} حسابًا لإتمام الطلب، لذا يلزم تسجيل الدخول لهذه السلة كاملة.`
        : `One or more sellers in your cart${n ? ` (${n})` : ""} require an account to order, so this whole cart needs you to sign in.`),
    }
  }
  return { ...NONE, block: true, signIn: true, register, message: withNote(ar ? "يتطلب هذا المتجر تسجيل الدخول لإتمام الطلب." : "This store requires you to sign in to place an order.") }
}
