/** checkoutNotice: offline, pure. */
import test from "node:test"
import assert from "node:assert/strict"
import { checkoutNotice } from "../src/checkout-notice.ts"

const base = { sign_in_required: true, sign_in_available: true, reason: "business_policy", businesses: [{ handle: "s", name: "Strict Shop" }], may_checkout: false, refusal_reason: "sign_in_required" }

test("guest checkout (default): no notice, guests allowed", () => {
  for (const p of [null, { ...base, sign_in_required: false, reason: null, businesses: [], may_checkout: true, refusal_reason: null }]) {
    const n = checkoutNotice(p, "en", false)
    assert.equal(n.block, false); assert.equal(n.guestAllowed, true); assert.equal(n.message, null)
  }
})

test("business requires sign-in: forms hidden, sign-in offered, no guest option", () => {
  const n = checkoutNotice(base, "en", false)
  assert.deepEqual([n.block, n.signIn, n.guestAllowed], [true, true, false])
  assert.match(n.message, /requires you to sign in/)
  assert.match(checkoutNotice(base, "ar", false).message, /تسجيل الدخول/)
})

test("marketplace: the strictest seller is named, before any details are collected", () => {
  const p = { ...base, reason: "marketplace_strictest" }
  assert.match(checkoutNotice(p, "en", false).message, /sellers in your cart \(Strict Shop\).*whole cart/)
  assert.match(checkoutNotice(p, "ar", false).message, /Strict Shop/)
  assert.equal(checkoutNotice(p, "en", false).block, true)
})

test("sign-in unavailable: forms hidden, Core's wording shown, no registration link (a new account could not verify)", () => {
  const um = { en: "This store requires a verified account to order, and account verification isn't available right now. Please contact the store.", ar: "يتطلب هذا المتجر حسابًا موثّقًا لإتمام الطلب، وتوثيق الحساب غير متاح حاليًا. يرجى التواصل مع المتجر." }
  const p = { ...base, sign_in_available: false, reason: "sign_in_unavailable", refusal_reason: "sign_in_unavailable", password_registration: true, user_message: um }
  for (const loc of ["en", "ar"]) {
    const n = checkoutNotice(p, loc, false)
    assert.deepEqual([n.block, n.signIn, n.verify, n.register, n.guestAllowed], [true, false, false, false, false])
    assert.equal(n.message, um[loc])
  }
  assert.equal(checkoutNotice({ ...p, user_message: undefined }, "en", false).message, "This store requires an account to order.")
})

test("signed-in password-only account: contact_unverified blocks the forms and offers verification", () => {
  const um = { en: "Verify your email or phone number to place your order: sign in with Google or Apple.", ar: "أكّد بريدك الإلكتروني أو رقم هاتفك لإتمام طلبك: سجّل الدخول باستخدام Google أو Apple." }
  const p = { ...base, verified_contact_required: true, refusal_reason: "contact_unverified", password_registration: true, user_message: um }
  for (const loc of ["en", "ar"]) {
    const n = checkoutNotice(p, loc, true)
    assert.deepEqual([n.block, n.signIn, n.verify, n.register, n.guestAllowed], [true, false, true, false, false])
    assert.equal(n.message, um[loc])
  }
})

test("not signed in, password registration open: registration offered with Core's note that the email must be verified", () => {
  const note = { en: "You can create an account with a password, but you need to verify an email or phone number before you order.", ar: "يمكنك إنشاء حساب بكلمة مرور، لكن يلزم تأكيد بريد إلكتروني أو رقم هاتف قبل الطلب." }
  const p = { ...base, password_registration: true, registration_note: note }
  const n = checkoutNotice(p, "en", false)
  assert.deepEqual([n.block, n.signIn, n.register], [true, true, true])
  assert.match(n.message, /requires you to sign in.*verify an email or phone number before you order/)
  assert.match(checkoutNotice({ ...p, reason: "marketplace_strictest" }, "ar", false).message, /تأكيد بريد إلكتروني أو رقم هاتف/)
  assert.equal(checkoutNotice({ ...p, password_registration: false }, "en", false).register, false)
})

test("signed-in owner: no notice, no guest option", () => {
  const n = checkoutNotice({ ...base, may_checkout: true, refusal_reason: null }, "en", true)
  assert.deepEqual([n.block, n.guestAllowed, n.message], [false, false, null])
})

test("guest checkout is prohibited (owner 2026-12-04): with customer authentication v2 a policy that did not require sign-in still offers no guest option", () => {
  const n = checkoutNotice({ ...base, sign_in_required: false, customer_auth_v2: true, may_checkout: true, refusal_reason: null }, "en", false)
  assert.equal(n.guestAllowed, false)
  // Flag off (rollback path, ADR 0016): unchanged.
  assert.equal(checkoutNotice({ ...base, sign_in_required: false, may_checkout: true, refusal_reason: null }, "en", false).guestAllowed, true)
})

test("v2 (D15): every cart needs sign-in, so no guest option is offered and no password registration", () => {
  const v2 = { ...base, customer_auth_v2: true, password_registration: false, registration_note: null, sign_in_methods: { email: false, apple: true, google: true, phone: true } }
  const n = checkoutNotice(v2, "en", false)
  assert.deepEqual([n.block, n.signIn, n.register, n.guestAllowed], [true, true, false, false])
  assert.match(checkoutNotice(v2, "ar", false).message, /تسجيل الدخول/)
  // Core refuses with sign_in_unavailable while no method is live: the forms stay hidden, never a guest path.
  const none = checkoutNotice({ ...v2, sign_in_available: false, reason: "sign_in_unavailable", refusal_reason: "sign_in_unavailable" }, "en", false)
  assert.deepEqual([none.block, none.signIn, none.register, none.guestAllowed], [true, false, false, false])
})
