/**
 * Premium mobile-first sign-in (D15 slice 5, owner decisions 2026-12-02), English and Arabic. Only rendered with customer
 * authentication v2 on (Core announces it); with it off the earlier pages are untouched.
 * Standard: skills v1.14.0 commerce experience (one short step, return to the same cart, errors in plain words, RTL, no dark patterns).
 * - ONE shared SignInPanel (store login, central hub, checkout gate): mobile number first (only when Core reports it operational), then the official
 *   Google and Apple buttons as equal alternatives; no email, no password entry, no "Sedra account" button. No guest entry (guest checkout is prohibited,
 *   owner 2026-12-04). A small recovery link leads to the guarded claim page for an earlier email and password account.
 * - GoogleButton / AppleButton follow the official Google Identity and Sign in with Apple web branding, drawn inline (no external image, script or font).
 * - International numbers: a country selector that opens on the merchant's country; the number is typed in its national form or with +.
 * - The code field is `autocomplete="one-time-code"` (iOS/Android keyboard suggestions) with `inputmode="numeric"`; WebOTP and the resend
 *   countdown come from the one nonce script of the code page (phone-signin.ts).
 * - Errors are mapped from Core's reason codes to translated sentences; Core's English text is never shown.
 * - Nothing here loads a tracker or a third-party script: the phone entry page loads only what Firebase App Check and reCAPTCHA need
 *   (ADR 0018), the code page nothing at all.
 */
import type { FC } from "hono/jsx"
import { raw } from "hono/html"
import type { Locale } from "./i18n"

export const V2_EN = {
  title: "Sign in to continue", subtitle: "Use your mobile number. We will text you a one-time code.",
  phone_title: "Mobile number", country: "Country", number: "Mobile number", number_hint: "International numbers are welcome. Choose the country, then type your number.",
  send_code: "Send code", or_with: "or continue with", phone_continue: "Continue with mobile number", or_sep: "or", recover_q: "Had an account with an email and password?", recover_link: "Recover it", apple: "Continue with Apple", google: "Continue with Google",
  cart_kept: "Your cart is saved. You will come back to it right after you sign in.",
  code_title: "Enter the code", code_sent: "We sent a 6-digit code by text message to", wrong_number: "Wrong number?", code_label: "6-digit code", confirm: "Confirm",
  resend_wait: "Send a new code in {n} s", resend_now: "Send a new code", new_account: "Start a new account with this number",
  new_account_note: "This number has not been used for a while. To protect the previous owner, you can start a new account with it.",
  terms_note: "By continuing you agree to the", terms: "Terms", privacy: "Privacy",
  security_note: "We only use your number to sign you in and protect your account.",
  e_wrong_code: "That code is not right. Check it and try again.", e_expired: "The code expired. Send a new one.", e_attempts: "Too many wrong codes. Send a new code.",
  e_rate: "Too many requests. Please wait a little and try again.", e_phone_rate: "Too many codes were sent to this number. Please try again later.",
  e_unavailable: "Signing in is not available right now. Please try again in a moment.", e_invalid_phone: "Check the number. It does not look like a mobile number.",
  e_country: "Mobile numbers from this country cannot be used yet. Choose another country or sign in with Apple or Google.",
  e_captcha: "We could not confirm that you are not a robot. Please try again.", e_sms_limit: "Sign-in codes are paused for now. Please try again later or use Apple or Google.",
  e_not_mobile: "Use a mobile number that can receive text messages.", e_generic: "We could not sign you in. Please try again.",
  no_methods: "Signing in is not available right now. Please try again later.",
  // Claiming an earlier account (D15 slice 4)
  claim_title: "Claim your earlier account", claim_help: "Had an account with an email address and a password, or earlier orders? Prove the old account and we will connect it to your sign-in. Your orders and history stay.",
  claim_email: "Email of the earlier account", claim_password: "Password of the earlier account", claim_code: "Code we emailed you", claim_submit: "Connect my earlier account",
  claim_found: "We found an earlier account with this email. Recover it to see your previous orders.", claim_skip: "Continue without recovering it",
  claim_send_code: "Email me a code instead", claim_sent: "If an account uses that email, we sent a code to it.", claim_done: "Your earlier account is connected. Your orders are here.",
  e_claim_proof: "We could not verify that account. Check the details and try again.", e_claim_support: "This account already has orders of its own, so it cannot be connected automatically. Contact support.",
  e_claim_method: "The earlier account already has a sign-in method of this kind.", e_claim_recent: "For your security, sign in again, then connect the account within 10 minutes.", e_claim_na: "Connecting an earlier account is not available.", e_claim_locked: "Too many attempts for this account. Try again tomorrow.", e_claim_unproven: "That account's email was never verified, so an emailed code cannot connect it. Use its password, or contact support.",
  // Final confirmation (D15 criterion 8)
  confirm_title: "Review and confirm", confirm_total: "Total to pay", confirm_note: "This is the total we checked just now: prices, discounts, tax, delivery and stock.",
  changed_title: "Your order changed", changed_action: "Review the new total, then confirm again. You have not been charged.", out_of_stock: "Some items are no longer available in the quantity you chose. Update your cart.",
}
export const V2_AR: typeof V2_EN = {
  title: "سجّل الدخول للمتابعة", subtitle: "استخدم رقم هاتفك المحمول. سنرسل إليك رمزًا لمرة واحدة في رسالة نصية.",
  phone_title: "رقم الهاتف المحمول", country: "الدولة", number: "رقم الهاتف المحمول", number_hint: "الأرقام الدولية مرحّب بها. اختر الدولة ثم اكتب رقمك.",
  send_code: "أرسل الرمز", or_with: "أو تابع باستخدام", phone_continue: "المتابعة برقم الهاتف المحمول", or_sep: "أو", recover_q: "هل كان لديك حساب ببريد إلكتروني وكلمة مرور؟", recover_link: "استعده", apple: "المتابعة باستخدام Apple", google: "المتابعة باستخدام Google",
  cart_kept: "سلتك محفوظة. ستعود إليها مباشرة بعد تسجيل الدخول.",
  code_title: "أدخل الرمز", code_sent: "أرسلنا رمزًا من 6 أرقام في رسالة نصية إلى", wrong_number: "الرقم غير صحيح؟", code_label: "الرمز المكوّن من 6 أرقام", confirm: "تأكيد",
  resend_wait: "أرسل رمزًا جديدًا بعد {n} ثانية", resend_now: "أرسل رمزًا جديدًا", new_account: "ابدأ حسابًا جديدًا بهذا الرقم",
  new_account_note: "لم يُستخدم هذا الرقم منذ مدة. لحماية المالك السابق، يمكنك بدء حساب جديد به.",
  terms_note: "بالمتابعة فإنك توافق على", terms: "الشروط", privacy: "الخصوصية",
  security_note: "نستخدم رقمك فقط لتسجيل دخولك وحماية حسابك.",
  e_wrong_code: "الرمز غير صحيح. تحقق منه وحاول مرة أخرى.", e_expired: "انتهت صلاحية الرمز. أرسل رمزًا جديدًا.", e_attempts: "محاولات خاطئة كثيرة. أرسل رمزًا جديدًا.",
  e_rate: "طلبات كثيرة. يرجى الانتظار قليلًا ثم المحاولة مرة أخرى.", e_phone_rate: "أُرسلت رموز كثيرة إلى هذا الرقم. يرجى المحاولة لاحقًا.",
  e_unavailable: "تسجيل الدخول غير متاح الآن. يرجى المحاولة بعد قليل.", e_invalid_phone: "تحقق من الرقم. لا يبدو أنه رقم هاتف محمول.",
  e_country: "لا يمكن استخدام أرقام هذه الدولة بعد. اختر دولة أخرى أو سجّل الدخول بحساب Apple أو Google.",
  e_captcha: "تعذّر التأكد من أنك لست روبوتًا. يرجى المحاولة مرة أخرى.", e_sms_limit: "إرسال رموز الدخول متوقف مؤقتًا. حاول لاحقًا أو استخدم Apple أو Google.",
  e_not_mobile: "استخدم رقم هاتف محمول يستقبل الرسائل النصية.", e_generic: "تعذّر تسجيل دخولك. يرجى المحاولة مرة أخرى.",
  no_methods: "تسجيل الدخول غير متاح الآن. يرجى المحاولة لاحقًا.",
  claim_title: "استعد حسابك السابق", claim_help: "هل كان لديك حساب ببريد إلكتروني وكلمة مرور، أو طلبات سابقة؟ أثبت ملكيتك للحساب القديم وسنربطه بطريقة دخولك. تبقى طلباتك وسجلك كما هي.",
  claim_email: "البريد الإلكتروني للحساب السابق", claim_password: "كلمة مرور الحساب السابق", claim_code: "الرمز الذي أرسلناه إلى بريدك", claim_submit: "اربط حسابي السابق",
  claim_found: "وجدنا حسابًا سابقًا بهذا البريد الإلكتروني. استعده لترى طلباتك السابقة.", claim_skip: "المتابعة دون استعادته",
  claim_send_code: "أرسل إليّ رمزًا بالبريد بدلًا من ذلك", claim_sent: "إذا كان هناك حساب بهذا البريد، فقد أرسلنا إليه رمزًا.", claim_done: "تم ربط حسابك السابق. طلباتك هنا.",
  e_claim_proof: "تعذّر التحقق من ذلك الحساب. تحقق من البيانات وحاول مرة أخرى.", e_claim_support: "لهذا الحساب طلبات خاصة به، لذلك لا يمكن ربطه تلقائيًا. تواصل مع الدعم.",
  e_claim_method: "الحساب السابق لديه بالفعل طريقة دخول من هذا النوع.", e_claim_recent: "لحمايتك، سجّل الدخول مرة أخرى ثم اربط الحساب خلال 10 دقائق.", e_claim_na: "ربط حساب سابق غير متاح.", e_claim_locked: "محاولات كثيرة لهذا الحساب. حاول مرة أخرى غدًا.", e_claim_unproven: "لم يُتحقق من البريد الإلكتروني لذلك الحساب، لذا لا يمكن ربطه برمز بريدي. استخدم كلمة مروره أو تواصل مع الدعم.",
  confirm_title: "راجع طلبك وأكّده", confirm_total: "المبلغ المطلوب دفعه", confirm_note: "هذا هو الإجمالي الذي تحققنا منه الآن: الأسعار والخصومات والضريبة والتوصيل والمخزون.",
  changed_title: "تغيّر طلبك", changed_action: "راجع الإجمالي الجديد ثم أكّد مرة أخرى. لم يتم خصم أي مبلغ منك.", out_of_stock: "بعض المنتجات لم تعد متوفرة بالكمية التي اخترتها. حدّث سلتك.",
}
export const v2Text = (l: Locale | string) => (l === "ar" ? V2_AR : V2_EN)
export type V2T = typeof V2_EN

/** Core's reason code (details.reason, or its status) to the key of a translated sentence. Unknown reasons get the generic one. */
export const PHONE_ERROR_KEYS: Record<string, keyof V2T> = {
  invalid_code: "e_wrong_code", code_expired: "e_expired", too_many_attempts: "e_attempts", locked_out: "e_attempts", rate_limited: "e_rate", ip_rate_limited: "e_rate",
  phone_rate_limited: "e_phone_rate", resend_cooldown: "e_rate", provider_rate_limited: "e_rate", invalid_phone: "e_invalid_phone", not_a_mobile_number: "e_not_mobile",
  phone_country_not_supported: "e_country", captcha_failed: "e_captcha", sms_daily_limit_reached: "e_sms_limit", sms_monthly_limit_reached: "e_sms_limit", phone_sms_paused: "e_sms_limit",
  phone_unavailable: "e_unavailable", phone_test_only: "e_unavailable", provider_error: "e_unavailable", invalid_code_format: "e_wrong_code", attempts_exhausted: "e_attempts",
  test_number_not_configured: "e_invalid_phone",
}
export const CLAIM_ERROR_KEYS: Record<string, keyof V2T> = {
  claim_proof_failed: "e_claim_proof", claim_locked: "e_claim_locked", claim_email_unproven: "e_claim_unproven", too_many_attempts: "e_claim_locked", claim_needs_support: "e_claim_support", claim_method_conflict: "e_claim_method", recent_auth_required: "e_claim_recent", claim_not_available: "e_claim_na", rate_limited: "e_rate",
}
export const errorKey = (reason: string | null | undefined, map: Record<string, keyof V2T> = PHONE_ERROR_KEYS): keyof V2T => (reason && Object.hasOwn(map, reason) ? map[reason] : "e_generic")
/** The sentence for an error reason, in the shopper's language. */
export const v2Error = (l: Locale | string, reason: string | null | undefined, map?: Record<string, keyof V2T>) => v2Text(l)[errorKey(reason, map)] as string

/** Only values the code page may show: the enum travels in the query string, never Core's text. */
export const ERROR_CODES = ["wrong_code", "expired", "attempts", "rate", "unavailable", "choice", "generic"] as const
export type CodeError = (typeof ERROR_CODES)[number]
export const codeErrorOf = (reason: string | null | undefined): CodeError => {
  const k = reason ? PHONE_ERROR_KEYS[reason] : undefined
  return k === "e_wrong_code" ? "wrong_code" : k === "e_expired" ? "expired" : k === "e_attempts" ? "attempts" : k === "e_rate" || k === "e_phone_rate" ? "rate" : k === "e_unavailable" || k === "e_sms_limit" ? "unavailable" : "generic"
}
export const CODE_ERROR_TEXT: Record<CodeError, keyof V2T> = { wrong_code: "e_wrong_code", expired: "e_expired", attempts: "e_attempts", rate: "e_rate", unavailable: "e_unavailable", choice: "new_account_note", generic: "e_generic" }

/** Cooldown left before a new code may be asked for, from the moment the last one was sent (seconds). */
export const resendLeft = (sentAtMs: number, cooldownS: number, nowMs = Date.now()) => Math.max(0, Math.ceil(cooldownS - (nowMs - sentAtMs) / 1000))
export const arDigits = (s: string) => s.replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)])

/* ------------------------------------------------------------------ styles */

/** Official Google and Apple web button styles (one text, reused by the legacy sign-in page). Dark appearance: data-theme=dark, or system under prefers-color-scheme:dark. */
export const SIGNIN_BUTTON_CSS = `
.sbtn{position:relative;display:flex;align-items:center;justify-content:center;width:100%;box-sizing:border-box;min-height:48px;padding:0 44px;border:1px solid transparent;border-radius:12px;font-size:16px;font-weight:500;line-height:1.2;text-align:center;text-decoration:none;cursor:pointer;-webkit-tap-highlight-color:transparent}
.sbtn svg{position:absolute;inset-inline-start:14px;top:50%;margin-top:-10px;width:20px;height:20px;flex:none;transform:none}
.sbtn:focus-visible{outline:3px solid #4285f4;outline-offset:2px}
.sbtn-google{background:#fff;border-color:#747775;color:#1f1f1f;font-family:Roboto,"Helvetica Neue",Arial,system-ui,sans-serif}
.sbtn-google:hover{background:#f8f9fa}
.sbtn-apple{background:#000;border-color:#000;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","Helvetica Neue",system-ui,sans-serif;font-weight:600}
:root[data-theme=dark] .sbtn-google{background:#131314;border-color:#8e918f;color:#e3e3e3}:root[data-theme=dark] .sbtn-google:hover{background:#1e1f20}
:root[data-theme=dark] .sbtn-apple{background:#fff;border-color:#fff;color:#000}
@media (prefers-color-scheme:dark){:root[data-theme=system] .sbtn-google{background:#131314;border-color:#8e918f;color:#e3e3e3}:root[data-theme=system] .sbtn-google:hover{background:#1e1f20}:root[data-theme=system] .sbtn-apple{background:#fff;border-color:#fff;color:#000}}
`

export const SIGNIN_CSS = `
.si{max-width:440px;margin:24px auto 48px;padding:0 16px}
.si-card{padding:28px 22px;border:1px solid var(--line);border-radius:calc(var(--radius) + 6px);background:var(--surface);box-shadow:0 10px 30px color-mix(in srgb,#000 6%,transparent)}
.si h1{margin:0 0 6px;font-size:26px;line-height:1.25}.si .lead{margin:0 0 20px;color:var(--muted);font-size:16px;line-height:1.6}
.si label{display:block;margin:14px 0 6px;font-weight:600;font-size:15px}
.si input,.si select{width:100%;box-sizing:border-box;min-height:52px;padding:12px 14px;font-size:17px;border:1.5px solid var(--line);border-radius:14px;background:var(--bg,#fff);color:inherit}
.si input:focus-visible,.si select:focus-visible,.si .btn:focus-visible,.si a:focus-visible{outline:3px solid color-mix(in srgb,var(--primary,#0b5fff) 55%,transparent);outline-offset:2px}
.si .row{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:10px}.si .row>div>label{margin-top:0}
.si .btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;box-sizing:border-box;min-height:52px;margin-top:18px;border-radius:14px;font-size:17px;font-weight:700}
.si .btn.alt{margin-top:10px;background:var(--surface);color:inherit;border:1.5px solid var(--line)}.si .sbtn{margin-top:10px}.si .recover{margin:18px 0 0;font-size:14px;color:var(--muted);text-align:center;line-height:1.6}.si .recover a{display:inline-block;padding:10px 4px;min-height:24px}
.si .hint{margin:8px 0 0;font-size:14px;color:var(--muted);line-height:1.5}.si .alert{margin:0 0 16px}
.si .or{display:flex;align-items:center;gap:12px;margin:22px 0 6px;color:var(--muted);font-size:14px}.si .or::before,.si .or::after{content:"";flex:1;height:1px;background:var(--line)}
.si .fine{margin:20px 0 0;font-size:13px;color:var(--muted);line-height:1.6;text-align:center}
.si input.otp{letter-spacing:.5em;text-align:center;font-size:28px;font-variant-numeric:tabular-nums;padding-inline-start:calc(14px + .5em)}
.si .num{direction:ltr;unicode-bidi:isolate;display:inline-block}
.si .center{text-align:center;margin:16px 0 0;font-size:15px}.si .linkbtn{background:none;border:0;padding:12px;color:inherit;text-decoration:underline;font:inherit;cursor:pointer;min-height:44px}
.si .kept{display:flex;gap:8px;align-items:flex-start;margin:0 0 16px;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,#12b76a 10%,transparent);font-size:14px;line-height:1.5}
${SIGNIN_BUTTON_CSS}@media (max-width:420px){.si{margin-top:12px;padding:0 12px}.si-card{padding:22px 16px}.si .row{grid-template-columns:1fr}}
@media (prefers-reduced-motion:no-preference){.si .btn{transition:transform .08s}.si .btn:active{transform:scale(.99)}}
`

/* ------------------------------------------------------------------ components */

export type Country = { iso2: string; dial_code: string; name?: Record<string, string> }
const qs = (next?: string) => (next ? `?next=${encodeURIComponent(next)}` : "")

const GOOGLE_G = [["#EA4335", "M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"], ["#4285F4", "M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"], ["#FBBC05", "M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"], ["#34A853", "M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"]]
const APPLE_LOGO = "M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z"

/** Continue with Google, in Google's official web branding (multicolour "G" never recoloured, light and dark variants by CSS). The mark sits at the inline start, never mirrored. */
export const GoogleButton: FC<{ href: string; label: string }> = ({ href, label }) => (
  <a class="sbtn sbtn-google" href={href} data-provider="google">
    <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">{GOOGLE_G.map(([fill, d]) => <path fill={fill} d={d} />)}</svg>
    <span>{label}</span>
  </a>
)
/** Continue with Apple, in the Sign in with Apple web style: black on a light appearance, white on a dark one. The logo uses currentColor and is never mirrored. */
export const AppleButton: FC<{ href: string; label: string }> = ({ href, label }) => (
  <a class="sbtn sbtn-apple" href={href} data-provider="apple">
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d={APPLE_LOGO} /></svg>
    <span>{label}</span>
  </a>
)

const Recovery: FC<{ t: V2T; href: string }> = ({ t, href }) => <p class="recover">{t.recover_q} <a href={href}>{t.recover_link}</a></p>

/** The note about the mobile number appears only where the mobile number is offered. */
const Legal: FC<{ t: V2T; terms: string; privacy: string; phone?: boolean }> = ({ t, terms, privacy, phone }) => (
  <p class="fine">{t.terms_note} <a href={terms}>{t.terms}</a> · <a href={privacy}>{t.privacy}</a>{phone ? <><br />{t.security_note}</> : null}</p>
)

/** The mobile number step: country (opens on the merchant's), number, send. `scripts` hosts are loaded by the page, not here. */
export const PhoneEntry: FC<{ t: V2T; locale: Locale | string; countries: Country[]; defaultCountry: string; action: string; next?: string; error?: string | null; phone?: string; country?: string; apple?: string; google?: string; recoveryHref?: string; cartKept?: boolean; terms: string; privacy: string }> = (p) => (
  <div class="si"><div class="si-card">
    <h1>{p.t.title}</h1>
    <p class="lead">{p.t.subtitle}</p>
    {p.cartKept ? <p class="kept" role="status"><span aria-hidden="true">✓</span><span>{p.t.cart_kept}</span></p> : null}
    <div class="alert" id="phone-error" role="alert" hidden>{p.t.e_captcha}</div>
    {p.error ? <div class="alert" role="alert">{p.error}</div> : null}
    <form id="phone-form" method="post" action={p.action} class="stack" novalidate={false}>
      {p.next ? <input type="hidden" name="next" value={p.next} /> : null}
      <input type="hidden" name="recaptcha_token" value="" /><input type="hidden" name="assessment_token" value="" /><input type="hidden" name="app_check" value="" />
      <div class="row">
        <div><label for="ct">{p.t.country}</label>
          <select id="ct" name="country" autocomplete="country">{p.countries.map((x) => <option value={x.iso2} selected={x.iso2 === (p.country ?? p.defaultCountry)}>{x.iso2} {x.dial_code} · {x.name?.[p.locale as string] ?? x.iso2}</option>)}</select></div>
        <div><label for="ph">{p.t.number}</label>
          <input id="ph" name="phone" type="tel" inputmode="tel" autocomplete="tel-national" required dir="ltr" value={p.phone ?? ""} placeholder="3600 1234" /></div>
      </div>
      <p class="hint">{p.t.number_hint}</p>
      <button class="btn" type="submit">{p.t.send_code}</button>
    </form>
    {p.apple || p.google ? <div class="or" role="separator">{p.t.or_with}</div> : null}
    {p.google ? <GoogleButton href={p.google} label={p.t.google} /> : null}
    {p.apple ? <AppleButton href={p.apple} label={p.t.apple} /> : null}
    {p.recoveryHref ? <Recovery t={p.t} href={p.recoveryHref} /> : null}
    <Legal t={p.t} terms={p.terms} privacy={p.privacy} phone />
  </div></div>
)

/**
 * THE sign-in component (owner, 2026-12-03): the store's /account/login, the central sedra.one/account/signin and the dedicated checkout
 * sign-in page all render this, so every storefront shows the same methods in the same order: mobile number (primary), Google, Apple.
 * `methods` holds hrefs; an absent method is not offered. There is no guest entry: guest checkout is prohibited (owner 2026-12-04).
 * No "Sedra account" button and no password entry here; `recoveryHref` leads to the guarded claim page for an earlier email and password account.
 */
export const SignInPanel: FC<{ t: V2T; heading?: "h1" | "h2"; methods: { phone?: string; google?: string; apple?: string }; cartKept?: boolean; error?: string | null; recoveryHref?: string; terms: string; privacy: string }> = (p) => {
  const H = p.heading ?? "h1", m = p.methods, any = !!(m.phone || m.google || m.apple)
  return (
    <div class="si si-panel"><div class="si-card">
      <H>{p.t.title}</H>
      {m.phone ? <p class="lead">{p.t.subtitle}</p> : null}
      {p.cartKept ? <p class="kept" role="status"><span aria-hidden="true">✓</span><span>{p.t.cart_kept}</span></p> : null}
      {p.error ? <div class="alert" role="alert">{p.error}</div> : null}
      {m.phone ? <a class="btn" data-method="phone" href={m.phone}>{p.t.phone_continue}</a> : null}
      {m.google ? <GoogleButton href={m.google} label={p.t.google} /> : null}
      {m.apple ? <AppleButton href={m.apple} label={p.t.apple} /> : null}
      {!any ? <p class="hint">{p.t.no_methods}</p> : null}
      {p.recoveryHref ? <Recovery t={p.t} href={p.recoveryHref} /> : null}
      <Legal t={p.t} terms={p.terms} privacy={p.privacy} phone={!!m.phone} />
    </div></div>
  )
}

/** The code step. Server-rendered state (masked number, cooldown left); the one nonce script only counts down and offers WebOTP. */
export const CodeEntry: FC<{ t: V2T; locale: Locale | string; action: string; masked: string; left: number; resendHref: string; wrongHref: string; next?: string; error?: CodeError | null; choice?: boolean }> = (p) => {
  const ar = p.locale === "ar"
  const n = (v: number) => (ar ? arDigits(String(v)) : String(v))
  return (
    <div class="si"><div class="si-card" id="code-root" data-resend={String(p.left)} data-lang={ar ? "ar" : "en"}>
      <h1>{p.t.code_title}</h1>
      {p.error && p.error !== "choice" ? <div class="alert" role="alert">{p.t[CODE_ERROR_TEXT[p.error]] as string}</div> : null}
      <form method="post" action={p.action} class="stack">
        {p.next ? <input type="hidden" name="next" value={p.next} /> : null}
        {p.choice ? (
          <>
            <p class="lead">{p.t.new_account_note}</p>
            <input type="hidden" name="choice" value="new_account" />
            <button class="btn" type="submit">{p.t.new_account}</button>
          </>
        ) : (
          <>
            <p class="lead">{p.t.code_sent} <strong class="num" dir="ltr">{p.masked}</strong></p>
            <label for="code">{p.t.code_label}</label>
            <input class="otp" id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" maxlength={6} minlength={6} required autofocus dir="ltr" />
            <button class="btn" type="submit">{p.t.confirm}</button>
          </>
        )}
      </form>
      <p class="center">
        <span id="resend-text" data-wait={p.t.resend_wait} hidden={p.left <= 0}>{p.t.resend_wait.replace("{n}", n(p.left))}</span>
        <a id="resend-link" href={p.resendHref} hidden={p.left > 0}>{p.t.resend_now}</a>
      </p>
      <p class="center"><a href={p.wrongHref}>{p.t.wrong_number}</a></p>
    </div></div>
  )
}

export const signinStyle = () => <style>{raw(SIGNIN_CSS)}</style>
export { qs }
