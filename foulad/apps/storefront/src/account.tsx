/**
 * Sedra customer accounts in the shared storefront engine: "Continue with Apple / Google / Email" and My Account
 * on every store (scoped to that store), plus the central account at sedra.one/account (every store). Pages are
 * server-rendered with no scripts (strict CSP). Sign-in between the central account and a store uses a one-time
 * PKCE code bound to that store, never shared cookies across domains.
 */
import { Hono } from "hono"
import type { Context } from "hono"
import type { Child, FC } from "hono/jsx"
import { raw } from "hono/html"
import { getCookie, setCookie, deleteCookie } from "hono/cookie"
import { secureHeaders } from "hono/secure-headers"
import { CODE_PAGE_PATH, CODE_PAGE_SCRIPT, FIREBASE_SCRIPTS, PHONE_PAGE_SCRIPT, PHONE_SIGNIN_PATH, codePageCsp, isCodePage, isPhoneScriptPage, newNonce, phonePageConfig, phonePageCsp, recaptchaScript } from "./phone-signin"
import { Store, StoreApiError, type Env } from "./medusa"
import { dateText, money, num, type Locale } from "./i18n"
import { safeLocalPath } from "./safe-path"
import { qaOAuthStartUrl } from "./qa-link"
import { customerAuthV2, offeredMethods } from "./sign-in-methods"
import { prepLabel } from "./order-prep"
import { cookieMaxAge, rollSession, SIGNED_OUT_COOKIE, SESSION_MAX_S } from "./session"
import { revokeSessionsBestEffort, waitUntilOf } from "./sign-out"
import { AppleButton, CODE_ERROR_TEXT, CLAIM_ERROR_KEYS, CodeEntry, GoogleButton, PhoneEntry, SIGNIN_BUTTON_CSS, SIGNIN_CSS, SignInPanel, codeErrorOf, errorKey, resendLeft, v2Error, v2Text, type CodeError } from "./signin-ui"

/* ------------------------------------------------------------------ text */

const EN = {
  account: "My account", sign_in: "Sign in", continue_apple: "Continue with Apple", continue_google: "Continue with Google", continue_email: "Continue with email", continue_phone: "Continue with mobile number", phone_label: "Mobile number", country_label: "Country", phone_code_sent: "We sent a 6-digit code to", phone_new_account: "Start a new account with this number", phone_script_error: "Could not prepare the check. Reload the page and try again.", no_methods: "Sign-in isn't available right now. Please try again later.",
  continue_sedra: "Continue with your Sedra account", email: "Email", code: "Code", send_code: "Send code", verify: "Continue", code_sent: "We sent a 6-digit code to", wrong_email: "Use another email",
  one_account: "One Sedra account works on every Sedra store.", or: "or", password_login: "Sign in with a password", signed_out: "Sign out", orders: "Orders", bookings: "Reservations",
  addresses: "Addresses", wishlist: "Wishlist", profile: "Profile", security: "Sign-in and security", privacy: "Privacy", preferences: "Messages", overview: "Overview",
  no_orders: "No orders yet.", orders_empty_title: "No orders yet", orders_empty_text: "When you place an order it will show here, with its status.", wishlist_empty_title: "Your wishlist is empty", wishlist_empty_text: "Tap the heart on a product to save it for later.", addresses_empty_title: "No saved addresses", addresses_empty_text: "Save an address once and use it at checkout.", start_shopping: "Start shopping", add_address_action: "Add an address", no_bookings: "No reservations yet.", no_items: "Nothing here yet.", order: "Order", placed: "Placed", total: "Total", paid: "Paid", outstanding: "To pay",
  delivery: "Delivery", payment: "Payment", items: "Items", request_cancel: "Request cancellation", request_return: "Request a return", reason: "Reason", send: "Send", reorder: "Buy again",
  tracking: "Tracking", requests: "Requests", req_status: { requested: "Received", in_review: "In review", accepted: "Accepted", declined: "Declined", resolved: "Resolved" } as Record<string, string>, req_hint: "The store reviews your request. Updates appear here.", how_to_pay: "How to pay", add_address: "Add an address", label: "Label", home: "Home", work: "Work", other: "Other", area: "Area", block: "Block",
  road: "Road", building: "Building", flat: "Flat", city: "City", country: "Country", phone: "Phone", postal: "Postal code", instructions: "Delivery instructions", default_addr: "Default address",
  save: "Save", remove: "Remove", edit: "Edit", first_name: "First name", last_name: "Last name", language: "Preferred language", methods: "Sign-in methods", remove_method: "Remove",
  last_method: "You cannot remove your only sign-in method.", export: "Download my data", delete_account: "Delete my account", delete_note: "Orders and receipts stay with the stores (legal records); your name, contact details and sign-in are removed.",
  type_delete: "Type DELETE to confirm", marketing: "Offers and news from this store", transactional: "Order, payment, delivery and booking messages are always sent.",
  all_stores: "All your Sedra stores", view_all: "See all your orders across Sedra", saved: "Saved.", save_item: "Save", saved_item: "Saved", claim: "Find my earlier guest orders", claimed: "orders added", claim_none: "No guest orders were found for a verified email. Sign in with an email code to find orders placed with your email.",
  status: { received: "Received", preparing: "Being prepared", shipped: "On the way", delivered: "Delivered", canceled: "Cancelled" } as Record<string, string>,
  prep: { accepted: "Accepted by the store", preparing: "The store is preparing your order", ready: "Ready", ready_pickup: "Ready for pickup", ready_dispatch: "Ready, about to be sent out" } as Record<string, string>,
  pay: { not_paid: "Not paid", partially_paid: "Partly paid", paid: "Paid", partially_refunded: "Partly refunded", refunded: "Refunded" } as Record<string, string>,
  back_to_store: "Back to the store", upcoming: "Upcoming", past: "Past", unavailable: "No longer available",
  link_required: "A Sedra account already uses this email. Sign in with the method you used before.",
  add_method: "Add a sign-in method", add_google: "Add Google", add_apple: "Add Apple", add_email: "Add an email address", linked: "Sign-in method added.",
  link_in_use: "This sign-in method already belongs to another Sedra account. Nothing was changed.", link_reauth: "For your security, sign in again, then add the method within 10 minutes.",
  link_failed: "The sign-in method could not be added. Start again.", link_not_bound: "This request was not started from this browser and account. Start again.",
  error_wait: "Please wait a few seconds before asking for another code.",
  error_code: "That code did not work. Check it or ask for a new one.", error_signin: "We could not sign you in. Please try again.", guest: "Continue as guest", terms_note: "By continuing you agree to the", terms: "Terms", notifications: "Notifications", help: "Help and support", welcome: "Welcome",
}
const AR: typeof EN = {
  account: "حسابي", sign_in: "تسجيل الدخول", continue_apple: "المتابعة باستخدام Apple", continue_google: "المتابعة باستخدام Google", continue_email: "المتابعة بالبريد الإلكتروني", continue_phone: "المتابعة برقم الهاتف", phone_label: "رقم الهاتف المحمول", country_label: "الدولة", phone_code_sent: "أرسلنا رمزًا من 6 أرقام إلى", phone_new_account: "إنشاء حساب جديد بهذا الرقم", phone_script_error: "تعذّر تجهيز التحقق. أعد تحميل الصفحة وحاول مرة أخرى.", no_methods: "تسجيل الدخول غير متاح حاليًا. يرجى المحاولة لاحقًا.",
  continue_sedra: "المتابعة بحسابك في سيدرا", email: "البريد الإلكتروني", code: "الرمز", send_code: "أرسل الرمز", verify: "متابعة", code_sent: "أرسلنا رمزًا من 6 أرقام إلى", wrong_email: "استخدم بريدًا آخر",
  one_account: "حساب سيدرا واحد لكل متاجر سيدرا.", or: "أو", password_login: "الدخول بكلمة المرور", signed_out: "تسجيل الخروج", orders: "الطلبات", bookings: "الحجوزات",
  addresses: "العناوين", wishlist: "المفضلة", profile: "الملف الشخصي", security: "الدخول والأمان", privacy: "الخصوصية", preferences: "الرسائل", overview: "نظرة عامة",
  no_orders: "لا توجد طلبات بعد.", orders_empty_title: "لا توجد طلبات بعد", orders_empty_text: "عند تقديم طلب سيظهر هنا مع حالته.", wishlist_empty_title: "قائمة المفضلة فارغة", wishlist_empty_text: "اضغط على القلب في أي منتج لحفظه لوقت لاحق.", addresses_empty_title: "لا توجد عناوين محفوظة", addresses_empty_text: "احفظ عنوانك مرة واحدة واستخدمه عند إتمام الشراء.", start_shopping: "ابدأ التسوق", add_address_action: "أضف عنوانًا", no_bookings: "لا توجد حجوزات بعد.", no_items: "لا شيء هنا بعد.", order: "الطلب", placed: "تاريخ الطلب", total: "الإجمالي", paid: "المدفوع", outstanding: "المتبقي",
  delivery: "التوصيل", payment: "الدفع", items: "المنتجات", request_cancel: "طلب إلغاء", request_return: "طلب إرجاع", reason: "السبب", send: "إرسال", reorder: "اشترِ مرة أخرى",
  tracking: "التتبع", requests: "الطلبات المرسلة", req_status: { requested: "تم الاستلام", in_review: "قيد المراجعة", accepted: "مقبول", declined: "مرفوض", resolved: "تمت المعالجة" } as Record<string, string>, req_hint: "يراجع المتجر طلبك. تظهر التحديثات هنا.", how_to_pay: "طريقة الدفع", add_address: "إضافة عنوان", label: "التسمية", home: "المنزل", work: "العمل", other: "أخرى", area: "المنطقة", block: "المجمع",
  road: "الطريق", building: "المبنى", flat: "الشقة", city: "المدينة", country: "الدولة", phone: "الهاتف", postal: "الرمز البريدي", instructions: "تعليمات التوصيل", default_addr: "العنوان الافتراضي",
  save: "حفظ", remove: "حذف", edit: "تعديل", first_name: "الاسم الأول", last_name: "اسم العائلة", language: "اللغة المفضلة", methods: "طرق الدخول", remove_method: "إزالة",
  last_method: "لا يمكنك إزالة طريقة الدخول الوحيدة.", export: "تنزيل بياناتي", delete_account: "حذف حسابي", delete_note: "تبقى الطلبات والإيصالات لدى المتاجر (سجلات نظامية)، وتُحذف بياناتك وطرق الدخول.",
  type_delete: "اكتب DELETE للتأكيد", marketing: "العروض والأخبار من هذا المتجر", transactional: "رسائل الطلبات والدفع والتوصيل والحجوزات تُرسل دائمًا.",
  all_stores: "كل متاجرك في سيدرا", view_all: "عرض كل طلباتك في سيدرا", saved: "تم الحفظ.", save_item: "حفظ", saved_item: "محفوظ", claim: "العثور على طلباتي السابقة كضيف", claimed: "طلبات أضيفت", claim_none: "لم نعثر على طلبات كضيف لبريد إلكتروني موثّق. سجّل الدخول برمز البريد الإلكتروني للعثور على الطلبات المسجلة ببريدك.",
  status: { received: "تم الاستلام", preparing: "قيد التجهيز", shipped: "في الطريق", delivered: "تم التسليم", canceled: "ملغى" },
  prep: { accepted: "قبل المتجر طلبك", preparing: "يجهّز المتجر طلبك", ready: "جاهز", ready_pickup: "جاهز للاستلام", ready_dispatch: "جاهز، وسيُرسل قريبًا" },
  pay: { not_paid: "غير مدفوع", partially_paid: "مدفوع جزئيًا", paid: "مدفوع", partially_refunded: "مسترد جزئيًا", refunded: "مسترد" },
  back_to_store: "العودة إلى المتجر", upcoming: "القادمة", past: "السابقة", unavailable: "لم يعد متاحًا",
  link_required: "يوجد حساب في سيدرا بهذا البريد الإلكتروني. سجّل الدخول بالطريقة التي استخدمتها من قبل.",
  add_method: "إضافة طريقة دخول", add_google: "إضافة Google", add_apple: "إضافة Apple", add_email: "إضافة بريد إلكتروني", linked: "تمت إضافة طريقة الدخول.",
  link_in_use: "طريقة الدخول هذه مرتبطة بحساب آخر في سيدرا. لم يتغير شيء.", link_reauth: "لحمايتك، سجّل الدخول مرة أخرى، ثم أضف الطريقة خلال 10 دقائق.",
  link_failed: "تعذّرت إضافة طريقة الدخول. ابدأ من جديد.", link_not_bound: "لم يبدأ هذا الطلب من هذا المتصفح وهذا الحساب. ابدأ من جديد.",
  error_wait: "يرجى الانتظار بضع ثوانٍ قبل طلب رمز جديد.",
  error_code: "لم ينجح هذا الرمز. تحقق منه أو اطلب رمزًا جديدًا.", error_signin: "تعذّر تسجيل دخولك. يرجى المحاولة مرة أخرى.", guest: "المتابعة كضيف", terms_note: "بالمتابعة فإنك توافق على", terms: "الشروط", notifications: "الإشعارات", help: "المساعدة والدعم", welcome: "أهلًا بك",
}
export const accountText = (l: Locale) => (l === "ar" ? AR : EN)
type T = typeof EN
const date = (d: any, l: Locale) => dateText(d, l)
const COOKIE = { httpOnly: true, secure: true, sameSite: "Lax" as const }
/** Store return from the central sign-in: one automatic restart when the code cannot be used in this browser (account.tsx /account/sso). */
export const SSO_RETRY_COOKIE = "fos_sso_retry"
const SSO_RETRYABLE = new Set<string | null>(["verifier_missing", "code_mismatch", "invalid_code"])

/* ------------------------------------------------------------------ shared components */

/**
 * Sign-in errors in the shopper's language (SFX-15): Core's English reasons are mapped to translated messages and the
 * original text is never shown.
 */
export const authError = (t: T, raw: string) =>
  /not available|not configured/i.test(raw) ? t.no_methods : /wait|too many|rate/i.test(raw) ? t.error_wait : /code|expired|invalid/i.test(raw) ? t.error_code : t.error_signin

/**
 * Only the sign-in methods the providers endpoint reports as available are shown (SFX-07): the email code form when
 * email is configured, Apple and Google when their web clients are, the central Sedra account when it can sign anyone
 * in, and password sign-in (store only) as the main action when email is off.
 */
export const SignInChoices: FC<{ t: T; providers: any; base: string; next?: string; error?: string; email?: string; codeSent?: boolean; passwordHref?: string; sedraHref?: string; guestHref?: string; phoneHref?: string }> = ({ t, providers, base, next, error, email, codeSent, passwordHref, sedraHref, guestHref, phoneHref }) => {
  const central = !!(providers?.email || providers?.apple || providers?.google || providers?.phone)
  return (
  <div class="auth-card">
    <h1>{t.sign_in}</h1>
    <p class="muted">{t.one_account}</p>
    {error ? <div class="alert" role="alert">{authError(t, error)}</div> : null}
    {codeSent ? (
      <form method="post" action={`${base}/email/verify`} class="stack">
        <p>{t.code_sent} <strong>{email}</strong></p>
        <input type="hidden" name="email" value={email} />
        {next ? <input type="hidden" name="next" value={next} /> : null}
        <label for="code">{t.code}</label>
        <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength={6} required />
        <button class="btn" type="submit">{t.verify}</button>
        <a class="small" href={`${base}/login${next ? `?next=${encodeURIComponent(next)}` : ""}`}>{t.wrong_email}</a>
      </form>
    ) : (
      <div class="stack">
        {providers?.apple ? <AppleButton href={`${base}/via/apple${next ? `?next=${encodeURIComponent(next)}` : ""}`} label={t.continue_apple} /> : null}
        {providers?.google ? <GoogleButton href={`${base}/via/google${next ? `?next=${encodeURIComponent(next)}` : ""}`} label={t.continue_google} /> : null}
        {sedraHref && central ? <a class="btn sso" href={sedraHref}>{t.continue_sedra}</a> : null}
        {providers?.phone && phoneHref ? <a class="btn sso" href={`${phoneHref}${next ? `?next=${encodeURIComponent(next)}` : ""}`}>{t.continue_phone}</a> : null}
        {providers?.email ? (
          <form method="post" action={`${base}/email`} class="stack">
            {next ? <input type="hidden" name="next" value={next} /> : null}
            <label for="em">{t.email}</label>
            <input id="em" name="email" type="email" autocomplete="email" required value={email ?? ""} />
            <button class="btn ghost" type="submit">{t.continue_email}</button>
          </form>
        ) : null}
        {passwordHref ? (providers?.email ? <a class="small muted" href={passwordHref}>{t.password_login}</a> : <a class="btn" href={passwordHref}>{t.password_login}</a>) : null}
        {!central && !passwordHref ? <p class="muted">{t.no_methods}</p> : null}
        {guestHref ? <a class="btn ghost" href={guestHref}>{t.guest}</a> : null}
        <p class="small muted">{t.terms_note} <a href="https://sedra.one/terms">{t.terms}</a> · <a href="https://sedra.one/privacy">{t.privacy}</a></p>
      </div>
    )}
  </div>
  )
}

export const AccountNav: FC<{ t: T; base: string; active: string; central?: boolean }> = ({ t, base, active, central }) => (
  <nav class="acct-nav" aria-label={t.account}>
    {[["", t.overview], ["/orders", t.orders], ["/bookings", t.bookings], ["/addresses", t.addresses], ["/wishlist", t.wishlist], ["/profile", t.profile], ...(central ? [["/security", t.security], ["/preferences", t.preferences]] : [])].map(([p, label]) =>
      <a href={`${base}${p}`} class={active === p ? "on" : ""} aria-current={active === p ? "page" : undefined}>{label}</a>)}
    <form method="post" action={`${base}/logout`}><button class="linkish" type="submit">{t.signed_out}</button></form>
  </nav>
)

/** A named empty state (D16): a heading, one sentence and one recovery action; the styles come from the storefront layout. */
const AcctEmpty: FC<{ id: string; heading: string; text: string; href: string; label: string }> = ({ id, heading, text, href, label }) => (
  <section class="state" aria-labelledby={id}><h2 id={id}>{heading}</h2><p>{text}</p><div class="row"><a class="btn" href={href}>{label}</a></div></section>
)

export const OrderRows: FC<{ t: T; l: Locale; orders: any[]; base: string; showMerchant?: boolean; shopHref?: string }> = ({ t, l, orders, base, showMerchant, shopHref }) =>
  orders.length ? (
    <div class="order-list">
      {orders.map((o) => (
        <a class="order-row" href={`${base}/orders/${o.id}`}>
          {o.first_item?.thumbnail ? <img src={o.first_item.thumbnail} alt="" width="56" height="56" loading="lazy" /> : <span class="ph" />}
          <span class="grow">
            <strong>{showMerchant && o.merchant ? `${o.merchant.name} · ` : ""}#{o.display_id}</strong>
            <span class="small muted" style="display:block">{date(o.created_at, l)} · {t.status[o.delivery_status] ?? o.delivery_status} · {t.pay[o.payment_state] ?? o.payment_state}</span>
          </span>
          <span class="price">{money(o.total, o.currency_code, l)}{o.outstanding > 0 ? <span class="small muted" style="display:block">{t.outstanding}: {money(o.outstanding, o.currency_code, l)}</span> : null}</span>
        </a>
      ))}
    </div>
  ) : shopHref ? <AcctEmpty id="orders-empty" heading={t.orders_empty_title} text={t.orders_empty_text} href={shopHref} label={t.start_shopping} /> : <p class="muted">{t.no_orders}</p>

export const OrderDetail: FC<{ t: T; l: Locale; o: any; base: string; storeLink?: string | null }> = ({ t, l, o, base, storeLink }) => (
  <>
    <div class="row" style="justify-content:space-between">
      <h1>{t.order} #{o.display_id}</h1>
      <span class="chip">{t.status[o.delivery_status] ?? o.delivery_status}</span>
    </div>
    <p class="muted">{o.merchant?.name ? `${o.merchant.name} · ` : ""}{t.placed} {date(o.created_at, l)}</p>
    <ol class="steps">{["received", "preparing", "shipped", "delivered"].map((s, i, a) => <li class={a.indexOf(o.delivery_status) >= i ? "done" : ""}>{t.status[s]}</li>)}</ol>
    {prepLabel(t, o) ? <p class="small">{prepLabel(t, o)}</p> : null}
    <div class="two">
      <div class="panel">
        <h2>{t.items}</h2>
        <table class="lines">{o.items.map((i: any) => <tr><td>{i.thumbnail ? <img src={i.thumbnail} alt="" /> : null}</td><td>{i.title}{i.variant_title ? <span class="small muted" style="display:block">{i.variant_title}</span> : null}</td><td>× {i.quantity}</td><td class="price">{money(i.total, o.currency_code, l)}</td></tr>)}</table>
        <div class="totals">
          <div><span>{t.total}</span><span class="price">{money(o.totals.total, o.currency_code, l)}</span></div>
          <div><span>{t.paid}</span><span class="price">{money(o.paid, o.currency_code, l)}</span></div>
          {o.outstanding > 0 ? <div class="grand"><span>{t.outstanding}</span><span class="price">{money(o.outstanding, o.currency_code, l)}</span></div> : null}
        </div>
      </div>
      <div>
        <div class="panel">
          <h2>{t.payment}</h2>
          <p>{t.pay[o.payment_state] ?? o.payment_state}</p>
          {o.payment_method?.instructions ? (
            <>
              <h3>{t.how_to_pay}: {l === "ar" ? o.payment_method.instructions.name_ar : o.payment_method.instructions.name_en}</h3>
              {(l === "ar" ? o.payment_method.instructions.instructions_ar : o.payment_method.instructions.instructions_en) ? <p>{l === "ar" ? o.payment_method.instructions.instructions_ar : o.payment_method.instructions.instructions_en}</p> : null}
              {o.payment_method.instructions.bank ? <p class="small" dir="ltr">{o.payment_method.instructions.bank.bank_name} · {o.payment_method.instructions.bank.account_name}<br />IBAN {o.payment_method.instructions.bank.iban}</p> : null}
            </>
          ) : null}
        </div>
        <div class="panel">
          <h2>{t.delivery}</h2>
          <p>{o.shipping_method ?? "-"}</p>
          {o.shipping_address ? <p class="small muted">{[o.shipping_address.address_1, o.shipping_address.address_2, o.shipping_address.city].filter(Boolean).join(", ")}</p> : null}
          {o.tracking.map((x: any) => <p class="small">{t.tracking}: {x.url ? <a href={x.url} rel="noopener">{x.number || x.url}</a> : x.number}</p>)}
        </div>
        {o.requests.length ? (
          <div class="panel">
            <h2>{t.requests}</h2>
            {o.requests.map((r: any) => <p class="small">{r.kind === "cancel" ? t.request_cancel : t.request_return} · <strong>{t.req_status[r.status] ?? r.status_label?.[l] ?? r.status}</strong> · <time datetime={r.updated_at ?? r.at}>{date(r.updated_at ?? r.at, l)}</time></p>)}
            {o.requests.some((r: any) => r.open ?? r.status === "requested") ? <p class="small muted">{t.req_hint}</p> : null}
          </div>
        ) : null}
        <div class="panel stack">
          <form method="post" action={`${base}/orders/${o.id}/reorder`}><button class="btn" type="submit">{t.reorder}</button></form>
          {o.can_request_cancel || o.can_request_return ? (
            <form method="post" action={`${base}/orders/${o.id}/request`} class="stack">
              <input type="hidden" name="kind" value={o.can_request_cancel ? "cancel" : "return"} />
              <label for="rs">{t.reason}</label><textarea id="rs" name="reason" required minlength={3} maxlength={500} rows={2} />
              <button class="btn ghost" type="submit">{o.can_request_cancel ? t.request_cancel : t.request_return}</button>
            </form>
          ) : null}
          {storeLink ? <a class="small" href={storeLink}>{t.back_to_store}</a> : null}
        </div>
      </div>
    </div>
  </>
)

export const AddressForm: FC<{ t: T; action: string; a?: any }> = ({ t, action, a }) => (
  <form method="post" action={action} class="panel">
    <div class="form-grid">
      <div><label for="lb">{t.label}</label><input id="lb" name="label" list="labels" value={a?.label ?? ""} maxlength={40} /><datalist id="labels"><option value={t.home} /><option value={t.work} /><option value={t.other} /></datalist></div>
      <div><label for="cc">{t.country}</label><select id="cc" name="country_code">{[["bh", "Bahrain / البحرين"], ["sa", "Saudi Arabia"], ["ae", "UAE"], ["kw", "Kuwait"], ["qa", "Qatar"], ["om", "Oman"], ["gb", "United Kingdom"], ["us", "United States"]].map(([v, n]) => <option value={v} selected={(a?.country_code ?? "bh") === v}>{n}</option>)}</select></div>
      <div><label for="fn">{t.first_name}</label><input id="fn" name="first_name" autocomplete="given-name" value={a?.first_name ?? ""} /></div>
      <div><label for="ln">{t.last_name}</label><input id="ln" name="last_name" autocomplete="family-name" value={a?.last_name ?? ""} /></div>
      <div><label for="ar">{t.area}</label><input id="ar" name="area" value={a?.area ?? ""} /></div>
      <div><label for="ci">{t.city}</label><input id="ci" name="city" autocomplete="address-level2" value={a?.city ?? ""} /></div>
      <div><label for="bl">{t.block}</label><input id="bl" name="block" inputmode="numeric" value={a?.block ?? ""} /></div>
      <div><label for="rd">{t.road}</label><input id="rd" name="road" value={a?.road ?? ""} /></div>
      <div><label for="bd">{t.building}</label><input id="bd" name="building" value={a?.building ?? ""} /></div>
      <div><label for="fl">{t.flat}</label><input id="fl" name="flat" value={a?.flat ?? ""} /></div>
      <div><label for="pc">{t.postal}</label><input id="pc" name="postal_code" autocomplete="postal-code" value={a?.postal_code ?? ""} /></div>
      <div><label for="ph">{t.phone}</label><input id="ph" name="phone" type="tel" autocomplete="tel" value={a?.phone ?? "+973"} /></div>
      <div class="full"><label for="ins">{t.instructions}</label><input id="ins" name="instructions" value={a?.instructions ?? ""} maxlength={300} /></div>
      <label class="full opt"><input type="checkbox" name="is_default" value="1" checked={!!a?.is_default} /> {t.default_addr}</label>
    </div>
    <button class="btn" type="submit" style="margin-top:12px">{t.save}</button>
  </form>
)
export const addressFromForm = (f: Record<string, any>) => {
  const s = (k: string, n = 120) => { const v = String(f[k] ?? "").trim().slice(0, n); return v || null }
  return { label: s("label", 40), country_code: (s("country_code", 2) ?? "bh").toLowerCase(), first_name: s("first_name", 80), last_name: s("last_name", 80), area: s("area", 80), city: s("city", 80) ?? s("area", 80), block: s("block", 20), road: s("road", 40), building: s("building", 40), flat: s("flat", 20), postal_code: s("postal_code", 20), phone: s("phone", 30), instructions: s("instructions", 300), is_default: f.is_default === "1" }
}
const ADDR_LABELS = {
  en: { building: "Building", road: "Road", block: "Block", flat: "Flat", sep: ", " },
  ar: { building: "مبنى", road: "طريق", block: "مجمع", flat: "شقة", sep: "، " },
}
const ALIASES: Record<"building" | "road" | "block" | "flat", RegExp> = { building: /^(building|bldg\.?|مبنى|بناية)\s*/i, road: /^(road|rd\.?|طريق|شارع)\s*/i, block: /^(block|blk\.?|مجمع)\s*/i, flat: /^(flat|apt\.?|apartment|شقة)\s*/i }
/** "Building 12" stays "Building 12" (no repeated label) whichever language the shopper typed it in. */
const labelled = (k: keyof typeof ALIASES, v: any, l: Locale) => (v ? (ALIASES[k].test(String(v).trim()) ? String(v).trim() : `${ADDR_LABELS[l][k]} ${String(v).trim()}`) : null)
/** One-line address in the shopper's language: "Building 12, Flat 4, Road 3803, Block 338, Manama". */
export const addressLine = (a: any, l: Locale = "en") => {
  const L = ADDR_LABELS[l] ?? ADDR_LABELS.en
  const parts = [labelled("building", a.building, l), labelled("flat", a.flat, l), labelled("road", a.road, l), labelled("block", a.block, l), a.area ?? a.city, a.address_1 && !a.building ? a.address_1 : null].filter(Boolean)
  return (a.label ? `${a.label}: ` : "") + parts.join(L.sep)
}

export const ACCOUNT_CSS = `.auth-card{max-width:420px;margin:40px auto;padding:28px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}.auth-card h1{margin:0 0 4px}
.stack{display:grid;gap:10px}.btn.sso{width:100%;background:#000;color:#fff}.btn.sso.google{background:#fff;color:#1f1f1f;border:1px solid #dadce0}.btn.sso span{font-weight:700;margin-inline-end:6px}${SIGNIN_BUTTON_CSS}
.acct{display:grid;grid-template-columns:220px 1fr;gap:28px;margin:24px 0 48px}.acct-nav{display:flex;flex-direction:column;gap:4px}.acct-nav a{padding:8px 12px;border-radius:var(--radius);text-decoration:none}.acct-nav a.on{background:var(--surface);font-weight:600}
.linkish{background:none;border:0;padding:8px 12px;color:var(--muted);cursor:pointer;font:inherit;text-align:start}
.order-list{display:grid;gap:8px}.order-row{display:flex;gap:12px;align-items:center;padding:12px;border:1px solid var(--line);border-radius:var(--radius);text-decoration:none}.order-row img,.order-row .ph{width:56px;height:56px;border-radius:8px;object-fit:cover;background:var(--surface);flex:none}
.steps{display:flex;gap:6px;list-style:none;padding:0;margin:16px 0}.steps li{flex:1;padding:8px;border-radius:999px;background:var(--surface);text-align:center;font-size:13px;color:var(--muted)}.steps li.done{background:var(--primary);color:var(--on-primary)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.merchant-group{margin:18px 0}.merchant-group h3{margin:0 0 8px}
@media (max-width:760px){.acct{grid-template-columns:1fr}.acct-nav{flex-direction:row;flex-wrap:wrap}.acct-nav a,.acct-nav .linkish{padding:6px 10px}}`

/* ------------------------------------------------------------------ store routes (My Account scoped to this store) */

type C = Context<{ Bindings: Env }>
const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
  return { verifier, challenge }
}
export const HUB = "https://sedra.one/account"
/** How this store identifies itself to the central account: "sedra.one/<address>" or its own hostname. */
export const storeHostId = (c: C) => (c.env.BASE_PATH ? `sedra.one${c.env.BASE_PATH}` : new URL(c.req.url).hostname)

export type StoreDeps = {
  context: (c: C) => Promise<{ store: Store; ctx: any }>
  Layout: FC<any>
  signIn: (c: C, token: string) => Promise<void>
}

export function storeAccountRoutes(app: Hono<{ Bindings: Env }>, d: StoreDeps) {
  const page = (ctx: any, title: string, active: string, body: Child) => (
    <d.Layout ctx={ctx} title={title} noindex>
      <style>{raw(ACCOUNT_CSS)}</style>
      <div class="acct"><AccountNav t={accountText(ctx.locale)} base="/account" active={active} /><div>{body}</div></div>
    </d.Layout>
  )
  const providersRaw = (store: Store) => store.customer("GET", "/auth/providers", undefined, { central: true }).catch(() => null)
  const loginPage = async (c: C, extra: { error?: string; email?: string; codeSent?: boolean } = {}) => {
    const { store, ctx } = await d.context(c)
    const t = accountText(ctx.locale)
    const raw_ = await providersRaw(store)
    // v2 (D15): no password link and no "continue as guest" entry.
    const v2 = customerAuthV2(raw_)
    if (v2) {
      // D15: premium mobile-first sign-in. Mobile number first (central page, which holds the SMS protections), then Apple and Google.
      // No email, no password, no guest entry. The return path and the cart are kept (via/* remembers `next`; the cart cookie stays here).
      const off = offeredMethods(raw_), x = v2Text(ctx.locale), next = safeLocalPath(c.req.query("next"), new URL(c.req.url).origin, "", "")
      const q = next ? `?next=${encodeURIComponent(next)}` : ""
      const failed = !!(extra.error || c.req.query("error"))
      // One sign-in screen: with the mobile number offered, go straight to it (the central page opens on the merchant's country, +973 for
      // Bahrain, and keeps the cart and the return path). A failed return shows the choices below with a plain sentence instead, never a loop.
      if (off.phone && !failed) return c.redirect(`/account/via/phone${q}`, 303)
      return c.html(<d.Layout ctx={ctx} title={x.title}><style>{raw(SIGNIN_CSS)}</style><SignInPanel t={x} methods={{ phone: off.phone ? `/account/via/phone${q}` : undefined, apple: off.apple ? `/account/via/apple${q}` : undefined, google: off.google ? `/account/via/google${q}` : undefined }} recoveryHref={`${HUB}/earlier`} cartKept={!!getCookie(c, "fos_cart")} error={failed ? x.e_generic : null} terms="https://sedra.one/terms" privacy="https://sedra.one/privacy" /></d.Layout>, extra.error ? 400 : 200)
    }
    return c.html(<d.Layout ctx={ctx} title={t.sign_in}><style>{raw(ACCOUNT_CSS)}</style><SignInChoices t={t} providers={offeredMethods(raw_)} base="/account" next={c.req.query("next")} sedraHref="/account/via/sedra" passwordHref={v2 ? undefined : "/account/login?password=1"} guestHref={v2 ? undefined : c.req.query("next") === "/checkout" ? "/checkout" : "/"} {...extra} /></d.Layout>, extra.error ? 400 : 200)
  }
  app.get("/account/login", async (c, next) => (c.req.query("password") ? next() : loginPage(c)))
  app.post("/account/email", async (c) => {
    const { store, ctx } = await d.context(c)
    const f = await c.req.parseBody()
    const email = String(f.email ?? "").trim().slice(0, 254)
    try {
      await store.customer("POST", "/auth/email/start", { email, locale: ctx.locale })
      return loginPage(c, { email, codeSent: true })
    } catch (e) { return loginPage(c, { email, error: e instanceof StoreApiError ? e.message : accountText(ctx.locale).sign_in }) }
  })
  app.post("/account/email/verify", async (c) => {
    const { store } = await d.context(c)
    const f = await c.req.parseBody()
    try {
      const r = await store.customer("POST", "/auth/email/verify", { email: String(f.email ?? ""), code: String(f.code ?? "").trim() })
      await d.signIn(c, r.token)
      return c.redirect(safeLocalPath(f.next, new URL(c.req.url).origin, "", "/account"), 303)
    } catch (e) { return loginPage(c, { email: String(f.email ?? ""), codeSent: true, error: e instanceof StoreApiError ? e.message : "Error" }) }
  })
  // Apple, Google and the central Sedra account: sign in at sedra.one/account, come back with a one-time code.
  app.get("/account/via/:provider", async (c) => {
    // The one automatic restart from /account/sso: if the marker it set did not come back, this browser is not keeping the
    // store's cookies (the verifier would be lost again), so stop here instead of redirecting until the browser gives up.
    if (c.req.query("retry") === "1" && getCookie(c, SSO_RETRY_COOKIE) !== "1") return c.redirect("/account/login?error=1", 303)
    const { store } = await d.context(c)
    const { verifier, challenge } = await pkce()
    setCookie(c, "fos_pkce", verifier, { ...COOKIE, path: "/", maxAge: 600 })
    const origin = new URL(c.req.url).origin + (c.env.BASE_PATH ?? "")
    const u = new URL(`${HUB}/authorize`)
    u.searchParams.set("host", storeHostId(c)); u.searchParams.set("challenge", challenge); u.searchParams.set("return", `${origin}/account/sso`)
    const via = c.req.param("provider")
    if (via === "apple" || via === "google" || via === "phone") u.searchParams.set("via", via)
    // Signed out on this store: the central page must not sign the shopper straight back in with its own session.
    if (getCookie(c, "fos_lo")) { u.searchParams.set("prompt", "login"); deleteCookie(c, "fos_lo", { path: "/" }) }
    // D15 (v2 only): come back to the same page (the cart or checkout), tell the central page the merchant's country and that a cart is kept.
    if (customerAuthV2(await providersRaw(store))) {
      const next = safeLocalPath(c.req.query("next"), new URL(c.req.url).origin, "", "")
      if (next) setCookie(c, "fos_next", next, { ...COOKIE, path: "/", maxAge: 600 })
      if (getCookie(c, "fos_cart")) u.searchParams.set("cart", "1")
      if (via === "phone") {
        const cfg: any = await store.customer("GET", `/auth/phone/config?locale=${c.req.query("lang") === "ar" ? "ar" : "en"}`).catch(() => null)
        if (/^[A-Z]{2}$/.test(cfg?.default_country ?? "")) u.searchParams.set("cc", cfg.default_country)
      }
    }
    return c.redirect(u.toString(), 302)
  })
  app.get("/account/sso", async (c) => {
    const { store } = await d.context(c)
    const code = c.req.query("code") ?? "", verifier = getCookie(c, "fos_pkce") ?? ""
    const retried = getCookie(c, SSO_RETRY_COOKIE) === "1"
    deleteCookie(c, "fos_pkce", { path: "/" })
    let reason: string | null = verifier ? null : "verifier_missing"
    if (verifier) {
      try {
        const r = await store.exchangeHandoff(code, verifier, storeHostId(c))
        await d.signIn(c, r.token)
        // D15: back to where the shopper was (their cart or checkout); the guest cart was attached to the account by signIn.
        const back = safeLocalPath(getCookie(c, "fos_next"), new URL(c.req.url).origin, "", "/account")
        deleteCookie(c, "fos_next", { path: "/" })
        if (retried) deleteCookie(c, SSO_RETRY_COOKIE, { path: "/" })
        return c.redirect(back, 303)
      } catch (e) { reason = (e instanceof StoreApiError ? e.body?.error?.details?.reason : null) ?? "exchange_failed" }
    }
    // The browser that came back is not holding this sign-in's verifier: Google or Apple handed the shopper over to another browser
    // (an in-app browser opening Safari), or the cookie was replaced. The central session was just set in THIS browser, so one fresh
    // start from here completes without asking again; PKCE stays enforced. Once only: a second failure shows the sign-in page.
    console.log(JSON.stringify({ event: "store_sso_failed", reason, retried }))
    if (!retried && SSO_RETRYABLE.has(reason)) {
      setCookie(c, SSO_RETRY_COOKIE, "1", { ...COOKIE, path: "/", maxAge: 120 })
      return c.redirect("/account/via/sedra?retry=1", 303)
    }
    if (retried) deleteCookie(c, SSO_RETRY_COOKIE, { path: "/" })
    return c.redirect("/account/login?error=1", 303)
  })
  const authed = async (c: C) => {
    const r = await d.context(c)
    if (!r.ctx.loggedIn) return null
    return r
  }
  app.get("/account", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const { store, ctx } = r, t = accountText(ctx.locale)
    const [profile, orders, bookings] = await Promise.all([store.customer("GET", "/account/profile").catch(() => null), store.customer("GET", "/account/orders?limit=5").catch(() => ({ orders: [] })), store.customer("GET", "/account/bookings").catch(() => ({ bookings: [] }))])
    if (!profile) { deleteCookie(c, "fos_ct", { path: "/" }); return c.redirect("/account/login", 303) }
    return c.html(page(ctx, t.account, "", <>
      <h1>{[profile.first_name, profile.last_name].filter(Boolean).join(" ") || t.account}</h1>
      <p class="muted">{profile.email}</p>
      <nav class="list-nav" aria-label={t.account}>
        {[["/account/orders", t.orders], ...(bookings.bookings.length ? [["/account/bookings", t.bookings]] : []), ["/account/addresses", t.addresses], ["/account/wishlist", t.wishlist], ["/account/profile", t.profile], [`${HUB}/preferences`, t.notifications], [`${HUB}/security`, t.security], ["/#contact", t.help]].map(([h, l]) => <a href={h}>{l}<span aria-hidden="true">›</span></a>)}
      </nav>
      {orders.orders.length ? <><h2 class="sub">{t.orders}</h2><OrderRows t={t} l={ctx.locale} orders={orders.orders.slice(0, 3)} base="/account" /></> : null}
      <p class="small"><a href={HUB}>{t.view_all}</a></p>
    </>))
  })
  app.get("/account/orders", async (c) => {
    const r = await authed(c); if (!r) return c.redirect(`/account/login?next=${encodeURIComponent("/account/orders" + (c.req.query("claim") ? "?claim=1" : ""))}`, 303)
    const t = accountText(r.ctx.locale), o = await r.store.customer("GET", "/account/orders?limit=50").catch(() => ({ orders: [] }))
    const claimed = c.req.query("claimed")
    return c.html(page(r.ctx, t.orders, "/orders", <>
      <h1>{t.orders}</h1>
      {claimed !== undefined ? <div class={`alert${Number(claimed) > 0 ? " ok" : " info"}`}>{Number(claimed) > 0 ? `${Number(claimed)} ${t.claimed}` : t.claim_none}</div> : null}
      <OrderRows t={t} l={r.ctx.locale} orders={o.orders} base="/account" shopHref="/products" />
      <form method="post" action="/account/claim" class="claim"><button class={`btn${c.req.query("claim") ? "" : " ghost"}`} type="submit">{t.claim}</button></form>
    </>))
  })
  // "Save this order to your account" (SFX-08): attaches guest orders placed with an email the customer has proved.
  app.post("/account/claim", async (c) => {
    const r = await authed(c); if (!r) return c.redirect(`/account/login?next=${encodeURIComponent("/account/orders?claim=1")}`, 303)
    const res = await r.store.customer("POST", "/account/claim-orders", {}).catch(() => null)
    return c.redirect(`/account/orders?claimed=${Math.max(0, Number(res?.claimed ?? 0) || 0)}`, 303)
  })
  app.get("/account/orders/:id", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const o = await r.store.customer("GET", `/account/orders/${encodeURIComponent(c.req.param("id") ?? "")}`).catch(() => null)
    if (!o) return c.redirect("/account/orders", 303)
    return c.html(page(r.ctx, `${accountText(r.ctx.locale).order} #${o.display_id}`, "/orders", <OrderDetail t={accountText(r.ctx.locale)} l={r.ctx.locale} o={o} base="/account" />))
  })
  app.post("/account/orders/:id/request", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const f = await c.req.parseBody()
    await r.store.customer("POST", `/account/orders/${encodeURIComponent(c.req.param("id") ?? "")}/request`, { kind: f.kind === "return" ? "return" : "cancel", reason: String(f.reason ?? "").slice(0, 500) }).catch(() => null)
    return c.redirect(`/account/orders/${c.req.param("id")}`, 303)
  })
  app.post("/account/orders/:id/reorder", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const items = await r.store.customer("GET", `/account/orders/${encodeURIComponent(c.req.param("id") ?? "")}/reorder`).catch(() => ({ items: [] }))
    let cartId = getCookie(c, "fos_cart")
    if (!cartId) { const cart = await r.store.call("POST", "/store/carts", { region_id: r.ctx.tenant.region_id }, { auth: true }).catch(() => null); cartId = cart?.cart?.id; if (cartId) setCookie(c, "fos_cart", cartId, { ...COOKIE, path: "/", maxAge: 60 * 60 * 24 * 30 }) }
    if (cartId) await r.store.addLineItems(cartId, items.items)
    return c.redirect("/cart", 303)
  })
  app.get("/account/bookings", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const t = accountText(r.ctx.locale), b = await r.store.customer("GET", "/account/bookings").catch(() => ({ bookings: [] }))
    return c.html(page(r.ctx, t.bookings, "/bookings", <><h1>{t.bookings}</h1>{b.bookings.length ? b.bookings.map((x: any) => <div class="panel"><strong>{x.service ?? x.reference}</strong><p class="small muted">{date(x.starts_at, r.ctx.locale)} · {x.status} · {t.pay[x.payment_status] ?? x.payment_status}{x.outstanding > 0 ? ` · ${t.outstanding} ${money(x.outstanding, x.currency_code, r.ctx.locale)}` : ""}</p></div>) : <p class="muted">{t.no_bookings}</p>}</>))
  })
  app.get("/account/addresses", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const t = accountText(r.ctx.locale), a = await r.store.customer("GET", "/account/addresses").catch(() => ({ addresses: [] }))
    return c.html(page(r.ctx, t.addresses, "/addresses", <>
      <h1>{t.addresses}</h1>
      {a.addresses.map((x: any) => <div class="panel row" style="justify-content:space-between"><span><bdi>{addressLine(x, r.ctx.locale)}</bdi>{x.is_default ? ` · ${t.default_addr}` : ""}</span><span class="row"><a href={`/account/addresses/${x.id}`}>{t.edit}</a><form method="post" action={`/account/addresses/${x.id}/delete`}><button class="linkish" type="submit">{t.remove}</button></form></span></div>)}
      {a.addresses.length ? null : <AcctEmpty id="addresses-empty" heading={t.addresses_empty_title} text={t.addresses_empty_text} href="#add-address" label={t.add_address_action} />}
      <h2 id="add-address">{t.add_address}</h2><AddressForm t={t} action="/account/addresses" />
    </>))
  })
  app.post("/account/addresses", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    await r.store.customer("POST", "/account/addresses", addressFromForm(await c.req.parseBody())).catch(() => null)
    return c.redirect(c.req.query("next") === "checkout" ? "/checkout" : "/account/addresses", 303)
  })
  app.get("/account/addresses/:id", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const t = accountText(r.ctx.locale), a = (await r.store.customer("GET", "/account/addresses").catch(() => ({ addresses: [] }))).addresses.find((x: any) => x.id === c.req.param("id"))
    if (!a) return c.redirect("/account/addresses", 303)
    return c.html(page(r.ctx, t.addresses, "/addresses", <><h1>{t.edit}</h1><AddressForm t={t} action={`/account/addresses/${a.id}`} a={a} /></>))
  })
  app.post("/account/addresses/:id", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    await r.store.customer("POST", `/account/addresses/${encodeURIComponent(c.req.param("id") ?? "")}`, addressFromForm(await c.req.parseBody())).catch(() => null)
    return c.redirect("/account/addresses", 303)
  })
  app.post("/account/addresses/:id/delete", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    await r.store.customer("DELETE", `/account/addresses/${encodeURIComponent(c.req.param("id") ?? "")}`).catch(() => null)
    return c.redirect("/account/addresses", 303)
  })
  app.get("/account/wishlist", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const t = accountText(r.ctx.locale), w = await r.store.customer("GET", "/account/wishlist").catch(() => ({ items: [] }))
    return c.html(page(r.ctx, t.wishlist, "/wishlist", <><h1>{t.wishlist}</h1>{w.items.length ? <div class="cards">{w.items.map((x: any) => <div class="panel">{x.product?.thumbnail ? <img src={x.product.thumbnail} alt="" loading="lazy" style="border-radius:8px;aspect-ratio:1;object-fit:cover;width:100%" /> : null}<p><a href={`/products/${x.product?.handle}`}>{x.product?.title ?? t.unavailable}</a>{!x.available ? <span class="small muted"> · {t.unavailable}</span> : null}</p><form method="post" action={`/account/wishlist/${x.id}/delete`}><button class="linkish" type="submit">{t.remove}</button></form></div>)}</div> : <AcctEmpty id="wishlist-empty" heading={t.wishlist_empty_title} text={t.wishlist_empty_text} href="/products" label={t.start_shopping} />}</>))
  })
  app.post("/account/wishlist", async (c) => {
    const r = await authed(c)
    const f = await c.req.parseBody()
    const back = safeLocalPath(f.back, new URL(c.req.url).origin, "", "/account/wishlist")
    if (!r) return c.redirect(`/account/login?next=${encodeURIComponent(back)}`, 303)
    await r.store.customer("POST", "/account/wishlist", { product_id: String(f.product_id ?? "") }).catch(() => null)
    return c.redirect(back, 303)
  })
  app.post("/account/wishlist/:id/delete", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    await r.store.customer("DELETE", `/account/wishlist/${encodeURIComponent(c.req.param("id") ?? "")}`).catch(() => null)
    return c.redirect("/account/wishlist", 303)
  })
  app.get("/account/profile", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const t = accountText(r.ctx.locale), p = await r.store.customer("GET", "/account/profile").catch(() => null)
    return c.html(page(r.ctx, t.profile, "/profile", <>
      <h1>{t.profile}</h1>
      {c.req.query("saved") ? <div class="alert ok">{t.saved}</div> : null}
      <form method="post" action="/account/profile" class="panel"><div class="form-grid">
        <div><label for="fn">{t.first_name}</label><input id="fn" name="first_name" value={p?.first_name ?? ""} /></div>
        <div><label for="ln">{t.last_name}</label><input id="ln" name="last_name" value={p?.last_name ?? ""} /></div>
        <div><label for="ph">{t.phone}</label><input id="ph" name="phone" type="tel" value={p?.phone ?? ""} /></div>
        <div><label for="lg">{t.language}</label><select id="lg" name="preferred_language"><option value="en" selected={p?.preferred_language !== "ar"}>English</option><option value="ar" selected={p?.preferred_language === "ar"}>العربية</option></select></div>
        <div class="full small muted">{t.email}: {p?.email ?? "-"}</div>
      </div><button class="btn" type="submit" style="margin-top:12px">{t.save}</button></form>
      <p><a href={`${HUB}/security`}>{t.security}</a> · <a href={`${HUB}/preferences`}>{t.preferences}</a></p>
    </>))
  })
  app.post("/account/profile", async (c) => {
    const r = await authed(c); if (!r) return c.redirect("/account/login", 303)
    const f = await c.req.parseBody(), s = (k: string) => String(f[k] ?? "").trim().slice(0, 80) || null
    await r.store.customer("POST", "/account/profile", { first_name: s("first_name"), last_name: s("last_name"), phone: s("phone"), preferred_language: f.preferred_language === "ar" ? "ar" : "en" }).catch(() => null)
    return c.redirect("/account/profile?saved=1", 303)
  })
}

/* ------------------------------------------------------------------ central account: sedra.one/account */

const HubLayout: FC<{ l: Locale; title: string; children?: Child }> = ({ l, title, children }) => (
  <>
    {raw("<!doctype html>")}
    <html lang={l} dir={l === "ar" ? "rtl" : "ltr"}>
      <head>
        <meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><meta name="robots" content="noindex" />
        <title>{title} · Sedra</title>
        <link rel="icon" href="https://media.sedra.one/media/brand/sedra-logo-180.png" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;600;700&family=Tajawal:wght@400;500;700&display=swap" />
        <style>{raw(`:root{--primary:#000;--accent:#000;--bg:#f8fafc;--surface:#fff;--text:#0f172a;--muted:#64748b;--line:#e2e8f0;--radius:12px;--on-primary:#fff}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 Figtree,Tajawal,system-ui,sans-serif}a{color:inherit}.wrap{max-width:1040px;margin:0 auto;padding:0 16px}
header.hub{position:sticky;top:0;z-index:5;background:rgba(255,255,255,.8);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}header.hub .wrap{display:flex;align-items:center;gap:12px;min-height:60px}header.hub img{width:30px}header.hub strong{font-size:18px}.grow{flex:1}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:11px 18px;border-radius:999px;border:0;background:#000;color:#fff;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}.btn.ghost{background:#fff;color:#000;border:1px solid var(--line)}
input,select,textarea{width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font:inherit;background:#fff}label{display:block;font-size:14px;font-weight:600;margin-bottom:4px}.panel{background:#fff;border:1px solid var(--line);border-radius:var(--radius);padding:18px;margin:12px 0}
.muted{color:var(--muted)}.small{font-size:13px}.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.two{display:grid;grid-template-columns:2fr 1fr;gap:20px}.form-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.form-grid .full{grid-column:1/-1}
.alert{padding:12px 14px;border-radius:10px;background:#fef2f2;border:1px solid #fecaca;margin:12px 0}.alert.ok{background:#f0fdf4;border-color:#bbf7d0}.chip{padding:4px 12px;border:1px solid var(--line);border-radius:999px;font-size:13px}.price{font-weight:700;font-variant-numeric:tabular-nums}
table.lines{width:100%;border-collapse:collapse}table.lines td{padding:10px 6px;border-bottom:1px solid var(--line)}table.lines img{width:48px;height:48px;border-radius:8px;object-fit:cover}.totals div{display:flex;justify-content:space-between;padding:4px 0}.totals .grand{font-weight:700;border-top:1px solid var(--line);margin-top:6px;padding-top:8px}
.opt{display:flex;gap:10px;align-items:center}.opt input{width:auto}@media (max-width:760px){.two,.form-grid{grid-template-columns:1fr}}${ACCOUNT_CSS}`)}</style>
      </head>
      <body>
        <header class="hub"><div class="wrap"><a href="/account" class="row" style="text-decoration:none"><img src="https://media.sedra.one/media/brand/sedra-icon-transparent-512.png" alt="" /><strong>Sedra</strong></a><span class="grow" /><a href={`/account/lang/${l === "ar" ? "en" : "ar"}`}>{l === "ar" ? "English" : "العربية"}</a></div></header>
        <main class="wrap">{children}</main>
      </body>
    </html>
  </>
)

export function hubApp() {
  const hub = new Hono<{ Bindings: Env }>()
  const strictHeaders = secureHeaders({ xFrameOptions: "DENY", referrerPolicy: "same-origin", contentSecurityPolicy: { defaultSrc: ["'self'"], imgSrc: ["'self'", "https:", "data:"], styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"], fontSrc: ["https://fonts.gstatic.com"], scriptSrc: ["'none'"], formAction: ["'self'", "https://api.sedra.one"], frameAncestors: ["'none'"], baseUri: ["'self'"] } })
  // Every page is script-free except the phone sign-in page (GET /account/signin/phone), which gets its own policy
  // with a per-response nonce and exact script hosts (phone-signin.ts, ADR 0018).
  hub.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname
    const code = isCodePage(c.req.method, path)
    if (!code && !isPhoneScriptPage(c.req.method, path)) return strictHeaders(c, next)
    const nonce = newNonce()
    c.set("phoneNonce" as never, nonce as never)
    await next()
    // The code page (D15) runs one inline script and loads nothing from anywhere else.
    c.res.headers.set("content-security-policy", code ? codePageCsp(nonce) : phonePageCsp(nonce))
    c.res.headers.set("x-frame-options", "DENY")
    c.res.headers.set("referrer-policy", "same-origin")
    c.res.headers.set("x-content-type-options", "nosniff")
  })
  hub.use("*", async (c, next) => {
    if (c.req.method === "POST") { const o = c.req.header("origin"); if (o && o !== new URL(c.req.url).origin) return c.text("Cross-site request blocked", 403) }
    await next()
    c.res.headers.set("cache-control", "private, no-store")
  })
  const P = { ...COOKIE, path: "/account" }
  const L = (c: C): Locale => (getCookie(c, "sedra_lang") === "ar" ? "ar" : "en")
  // Central account pages: every read live (never the edge cache).
  const S = (c: C) => Object.assign(new Store({ ...c.env, PUBLISHABLE_KEY: "" }, getCookie(c, "sedra_ct")), { live: true })
  const API = (c: C) => c.env.MEDUSA_URL.replace(/\/$/, "")
  const safeNext = (c: C, n?: string | null) => safeLocalPath(n, new URL(c.req.url).origin, "/account")
  const page = (c: C, title: string, active: string, body: Child) => c.html(<HubLayout l={L(c)} title={title}><div class="acct"><AccountNav t={accountText(L(c))} base="/account" active={active} central /><div>{body}</div></div></HubLayout>)
  const signinPage = async (c: C, extra: any = {}) => c.html(<HubLayout l={L(c)} title={accountText(L(c)).sign_in}><SignInChoices t={accountText(L(c))} providers={offeredMethods(await S(c).customer("GET", "/auth/providers", undefined, { central: true }).catch(() => null))} base="/account/signin" phoneHref={PHONE_SIGNIN_PATH} next={extra.next ?? c.req.query("next")} {...extra} /></HubLayout>, extra.error ? 400 : 200)

  hub.get("/account/lang/:l", (c) => { setCookie(c, "sedra_lang", c.req.param("l") === "ar" ? "ar" : "en", { ...P, maxAge: 31536000 }); return c.redirect("/account", 303) })
  // ---- Customer authentication v2 (D15): premium mobile-first sign-in (signin-ui.tsx). Only when Core announces v2. ----
  const providersOf = (c: C) => S(c).customer("GET", "/auth/providers", undefined, { central: true }).catch(() => null)
  const TERMS = "https://sedra.one/terms", PRIVACY = "https://sedra.one/privacy"
  const si = (c: C, body: Child, status = 200) => c.html(<HubLayout l={L(c)} title={v2Text(L(c)).title}><style>{raw(SIGNIN_CSS)}</style>{body}</HubLayout>, status as any)
  const qsOf = (next?: string, extra: Record<string, string> = {}) => { const u = new URLSearchParams(); if (next) u.set("next", next); for (const [k, v] of Object.entries(extra)) if (v) u.set(k, v); const q = u.toString(); return q ? `?${q}` : "" }
  const nextOf = (c: C) => String(c.req.query("next") ?? "").slice(0, 1000)
  const ccOf = (c: C) => (/^[A-Za-z]{2}$/.test(c.req.query("cc") ?? "") ? String(c.req.query("cc")).toUpperCase() : "")
  /** The cart is kept through sign-in: the store's cookie never leaves the store; the store tells the hub only that it has one. */
  const cartKeptOf = (next: string) => { try { return new URL(next, "https://sedra.one").searchParams.get("cart") === "1" || /[?&]cart=1(?:&|$)/.test(decodeURIComponent(next)) } catch { return false } }
  const altLinks = (next: string, offered: { apple: boolean; google: boolean }) => ({ apple: offered.apple ? `/account/signin/via/apple${qsOf(next)}` : undefined, google: offered.google ? `/account/signin/via/google${qsOf(next)}` : undefined })
  const b64 = (o: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const unb64 = <T,>(v: string | undefined): T | null => { try { return v ? JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0)))) as T : null } catch { return null } }
  type Pv = { v: string; m: string; a: string; n: string; t: number; r: number }
  const PV_COOKIE = { ...COOKIE, path: "/account/signin", maxAge: 600 }

  hub.get("/account/signin", async (c, nx) => {
    const providers = await providersOf(c)
    if (!customerAuthV2(providers)) return nx()
    const next = nextOf(c), off = offeredMethods(providers), t = v2Text(L(c))
    if (off.phone) return c.redirect(`${PHONE_SIGNIN_PATH}${qsOf(next, { cc: ccOf(c) })}`, 303)
    return si(c, <SignInPanel t={t} methods={altLinks(next, off)} recoveryHref="/account/earlier" cartKept={cartKeptOf(next)} error={c.req.query("error") ? t.e_generic : null} terms={TERMS} privacy={PRIVACY} />)
  })
  hub.get("/account/signin", (c) => { const e = c.req.query("error"), t = accountText(L(c)); return signinPage(c, { error: e === "link_required" ? t.link_required : e ? t.sign_in : undefined }) })
  hub.get("/account/signin/login", (c) => signinPage(c))
  hub.post("/account/signin/email", async (c) => {
    const f = await c.req.parseBody(), email = String(f.email ?? "").trim().slice(0, 254), next = String(f.next ?? "")
    try { await S(c).customer("POST", "/auth/email/start", { email, locale: L(c) }, { central: true }); return signinPage(c, { email, codeSent: true, next }) }
    catch (e) { return signinPage(c, { email, next, error: e instanceof StoreApiError ? e.message : "Error" }) }
  })
  hub.post("/account/signin/email/verify", async (c) => {
    const f = await c.req.parseBody()
    try {
      const r = await S(c).customer("POST", "/auth/email/verify", { email: String(f.email ?? ""), code: String(f.code ?? "").trim() }, { central: true })
      setCookie(c, "sedra_ct", r.token, { ...P, maxAge: cookieMaxAge(r.token) })
      return c.redirect(safeNext(c, String(f.next ?? "")), 303)
    } catch (e) { return signinPage(c, { email: String(f.email ?? ""), codeSent: true, next: String(f.next ?? ""), error: e instanceof StoreApiError ? e.message : "Error" }) }
  })
  // Phone sign-in (ADR 0018). Core sends the SMS; this Worker calls Core server-side with the shopper's signed IP.
  const phoneConfig = (c: C) => S(c).customer("GET", `/auth/phone/config?locale=${L(c)}`, undefined, { central: true, headers: { "accept-language": c.req.header("accept-language") ?? "" } }).catch(() => null)
  const phoneCodeForm = (c: C, v: { verification_id: string; masked: string; app_check: string; next: string; error?: string; choice?: boolean }) => {
    const t = accountText(L(c)) as any
    return c.html(<HubLayout l={L(c)} title={t.sign_in}><div class="auth-card"><h1>{t.sign_in}</h1>{v.error ? <div class="alert">{v.error}</div> : null}
      <form method="post" action={`${PHONE_SIGNIN_PATH}/verify`} class="stack">
        <input type="hidden" name="verification_id" value={v.verification_id} /><input type="hidden" name="app_check" value={v.app_check} /><input type="hidden" name="masked" value={v.masked} />{v.next ? <input type="hidden" name="next" value={v.next} /> : null}
        {v.choice ? <><input type="hidden" name="choice" value="new_account" /><button class="btn" type="submit">{t.phone_new_account}</button></> : <>
          <p>{t.phone_code_sent} <strong dir="ltr">{v.masked}</strong></p>
          <label for="code">{t.code}</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength={6} required />
          <button class="btn" type="submit">{t.verify}</button></>}
      </form></div></HubLayout>, v.error ? 400 : 200)
  }
  const phoneEntryV2 = async (c: C, providers: any) => {
    const l = L(c), t = v2Text(l), next = nextOf(c), off = offeredMethods(providers), cc = ccOf(c)
    const core: any = off.phone ? await S(c).customer("GET", `/auth/phone/config?locale=${l}${cc ? `&country=${cc}` : ""}`, undefined, { central: true, headers: { "accept-language": c.req.header("accept-language") ?? "" } }).catch(() => null) : null
    const cfg = phonePageConfig(c.env as any, core?.recaptcha?.site_key ?? null)
    const alt = altLinks(next, off)
    const e = c.req.query("e")
    if (!core || (core.status !== "production" && core.qa_test_numbers_only !== true) || !cfg) return si(c, <SignInPanel t={t} methods={alt} recoveryHref="/account/earlier" cartKept={cartKeptOf(next)} terms={TERMS} privacy={PRIVACY} />)
    if (c.req.query("clear") === "1") deleteCookie(c, "sedra_pf", { path: "/account/signin" })
    const pf = c.req.query("clear") === "1" ? null : unb64<{ p: string; c: string }>(getCookie(c, "sedra_pf"))
    const nonce = c.get("phoneNonce" as never) as unknown as string
    return si(c, <>
      <PhoneEntry t={t} locale={l} countries={core.countries ?? []} defaultCountry={core.default_country ?? "BH"} country={pf?.c} phone={pf?.p} action={PHONE_SIGNIN_PATH} next={next} error={e ? v2Error(l, e) : null} {...alt} recoveryHref="/account/earlier" cartKept={cartKeptOf(next)} terms={TERMS} privacy={PRIVACY} />
      <script type="application/json" id="phone-cfg">{raw(JSON.stringify(cfg).replace(/</g, "\\u003c"))}</script>
      {FIREBASE_SCRIPTS.map((src) => <script nonce={nonce} src={src} />)}
      <script nonce={nonce} src={recaptchaScript(cfg.siteKey)} />
      <script nonce={nonce}>{raw(PHONE_PAGE_SCRIPT)}</script>
    </>)
  }
  hub.get(PHONE_SIGNIN_PATH, async (c, nx) => {
    const providers = await providersOf(c)
    return customerAuthV2(providers) ? phoneEntryV2(c, providers) : nx()
  })
  hub.get(PHONE_SIGNIN_PATH, async (c) => {
    const t = accountText(L(c)) as any
    const core: any = await phoneConfig(c)
    const cfg = phonePageConfig(c.env as any, core?.recaptcha?.site_key ?? null)
    if (!core || (core.status !== "production" && core.qa_test_numbers_only !== true) || !cfg) return signinPage(c, { error: t.no_methods })
    const nonce = c.get("phoneNonce" as never) as unknown as string
    const next = c.req.query("next") ?? ""
    return c.html(<HubLayout l={L(c)} title={t.sign_in}><div class="auth-card"><h1>{t.sign_in}</h1>
      <div class="alert" id="phone-error" hidden>{t.phone_script_error}</div>
      <form id="phone-form" method="post" action={PHONE_SIGNIN_PATH} class="stack">
        {next ? <input type="hidden" name="next" value={next} /> : null}
        <input type="hidden" name="recaptcha_token" value="" /><input type="hidden" name="assessment_token" value="" /><input type="hidden" name="app_check" value="" />
        <label for="ct">{t.country_label}</label>
        <select id="ct" name="country">{(core.countries ?? []).map((x: any) => <option value={x.iso2} selected={x.iso2 === core.default_country}>{x.name?.[L(c)] ?? x.iso2} ({x.dial_code})</option>)}</select>
        <label for="ph">{t.phone_label}</label><input id="ph" name="phone" type="tel" inputmode="tel" autocomplete="tel" required dir="ltr" />
        <button class="btn" type="submit">{t.send_code}</button>
      </form></div>
      <script type="application/json" id="phone-cfg">{raw(JSON.stringify(cfg).replace(/</g, "\\u003c"))}</script>
      {FIREBASE_SCRIPTS.map((src) => <script nonce={nonce} src={src} />)}
      <script nonce={nonce} src={recaptchaScript(cfg.siteKey)} />
      <script nonce={nonce}>{raw(PHONE_PAGE_SCRIPT)}</script>
    </HubLayout>)
  })
  hub.post(PHONE_SIGNIN_PATH, async (c, nx) => {
    const providers = await providersOf(c)
    if (!customerAuthV2(providers)) return nx()
    // v2: the code step is its own page (GET), so the next state lives in short-lived HttpOnly cookies, never in the URL.
    const f = await c.req.parseBody(), next = String(f.next ?? "").slice(0, 1000)
    const appCheck = String(f.app_check ?? "").slice(0, 4000)
    const phone = String(f.phone ?? "").slice(0, 32), country = String(f.country ?? "").slice(0, 2)
    setCookie(c, "sedra_pf", b64({ p: phone, c: country }), PV_COOKIE)
    try {
      const r = await S(c).customer("POST", "/auth/phone/start", { phone, country: country || undefined, locale: L(c), recaptcha: { token: String(f.recaptcha_token ?? "").slice(0, 4000), assessment_token: String(f.assessment_token ?? "").slice(0, 4000) || undefined, version: "enterprise", client: "web" } }, { central: true, headers: appCheck ? { "x-firebase-appcheck": appCheck } : {} })
      setCookie(c, "sedra_pv", b64({ v: r.verification_id, m: r.phone_masked, a: appCheck, n: next, t: Date.now(), r: Number(r.resend_after_s ?? 60) } satisfies Pv), PV_COOKIE)
      return c.redirect(CODE_PAGE_PATH, 303)
    } catch (e) {
      const reason = e instanceof StoreApiError ? e.body?.error?.details?.reason ?? (e.status === 429 ? "rate_limited" : "provider_error") : "provider_error"
      return c.redirect(`${PHONE_SIGNIN_PATH}${qsOf(next, { e: String(reason).slice(0, 60) })}`, 303)
    }
  })
  hub.post(PHONE_SIGNIN_PATH, async (c) => {
    const f = await c.req.parseBody(), next = String(f.next ?? "")
    const appCheck = String(f.app_check ?? "").slice(0, 4000)
    try {
      const r = await S(c).customer("POST", "/auth/phone/start", { phone: String(f.phone ?? "").slice(0, 32), country: String(f.country ?? "").slice(0, 2) || undefined, locale: L(c), recaptcha: { token: String(f.recaptcha_token ?? "").slice(0, 4000), assessment_token: String(f.assessment_token ?? "").slice(0, 4000) || undefined, version: "enterprise", client: "web" } }, { central: true, headers: appCheck ? { "x-firebase-appcheck": appCheck } : {} })
      return phoneCodeForm(c, { verification_id: r.verification_id, masked: r.phone_masked, app_check: appCheck, next })
    } catch (e) { return signinPage(c, { next, error: e instanceof StoreApiError ? e.message : "Error" }) }
  })
  // v2 code page (GET, script policy: the resend countdown and WebOTP only).
  hub.get(CODE_PAGE_PATH, async (c) => {
    const st = unb64<Pv>(getCookie(c, "sedra_pv"))
    if (!st?.v) return c.redirect(PHONE_SIGNIN_PATH, 303)
    const l = L(c), t = v2Text(l), e = c.req.query("e")
    const err: CodeError | null = e && (e === "choice" || Object.hasOwn(CODE_ERROR_TEXT, e)) ? (e as CodeError) : e ? "generic" : null
    const nonce = c.get("phoneNonce" as never) as unknown as string
    c.header("Cache-Control", "no-store") // the code page is per person and per code: never stored
    return si(c, <>
      <CodeEntry t={t} locale={l} action={`${PHONE_SIGNIN_PATH}/verify`} masked={st.m} left={resendLeft(st.t, st.r)} resendHref={`${PHONE_SIGNIN_PATH}${qsOf(st.n)}`} wrongHref={`${PHONE_SIGNIN_PATH}${qsOf(st.n, { clear: "1" })}`} error={err} choice={err === "choice"} />
      <script nonce={nonce}>{raw(CODE_PAGE_SCRIPT)}</script>
    </>, err && err !== "choice" ? 400 : 200)
  })
  hub.post(`${PHONE_SIGNIN_PATH}/verify`, async (c, nx) => {
    const f = await c.req.parseBody()
    if (f.verification_id !== undefined) return nx() // the earlier page's form
    const st = unb64<Pv>(getCookie(c, "sedra_pv"))
    if (!st?.v) return c.redirect(PHONE_SIGNIN_PATH, 303)
    try {
      const body = f.choice === "new_account" ? { verification_id: st.v, choice: "new_account" } : { verification_id: st.v, code: String(f.code ?? "").trim() }
      const r = await S(c).customer("POST", "/auth/phone/verify", body, { central: true, headers: st.a ? { "x-firebase-appcheck": st.a } : {} })
      setCookie(c, "sedra_ct", r.token, { ...P, maxAge: cookieMaxAge(r.token) })
      deleteCookie(c, "sedra_pv", { path: "/account/signin" }); deleteCookie(c, "sedra_pf", { path: "/account/signin" })
      return c.redirect(safeNext(c, st.n), 303)
    } catch (e) {
      const reason = e instanceof StoreApiError ? e.body?.error?.details?.reason ?? (e.status === 429 ? "rate_limited" : "provider_error") : "provider_error"
      if (reason === "phone_reassignment_check" || reason === "phone_step_up_required") return c.redirect(`${CODE_PAGE_PATH}?e=choice`, 303)
      if (reason === "code_expired") return c.redirect(`${PHONE_SIGNIN_PATH}${qsOf(st.n, { e: "code_expired" })}`, 303)
      return c.redirect(`${CODE_PAGE_PATH}?e=${codeErrorOf(String(reason))}`, 303)
    }
  })
  hub.post(`${PHONE_SIGNIN_PATH}/verify`, async (c) => {
    const f = await c.req.parseBody(), next = String(f.next ?? ""), appCheck = String(f.app_check ?? "").slice(0, 4000)
    const v = { verification_id: String(f.verification_id ?? "").slice(0, 64), masked: String(f.masked ?? "").slice(0, 20), app_check: appCheck, next }
    try {
      const body = f.choice === "new_account" ? { verification_id: v.verification_id, choice: "new_account" } : { verification_id: v.verification_id, code: String(f.code ?? "").trim() }
      const r = await S(c).customer("POST", "/auth/phone/verify", body, { central: true, headers: appCheck ? { "x-firebase-appcheck": appCheck } : {} })
      setCookie(c, "sedra_ct", r.token, { ...P, maxAge: cookieMaxAge(r.token) })
      return c.redirect(safeNext(c, next), 303)
    } catch (e) {
      const reason = e instanceof StoreApiError ? e.body?.error?.details?.reason : null
      const choice = reason === "phone_reassignment_check" || reason === "phone_step_up_required"
      return phoneCodeForm(c, { ...v, choice, error: e instanceof StoreApiError ? e.message : "Error" })
    }
  })
  hub.get("/account/signin/via/:p", async (c) => {
    const p = c.req.param("p") === "apple" ? "apple" : "google"
    const returnTo = `${HUB.replace("/account", "")}${safeNext(c, c.req.query("next"))}`
    // A person who came from a QA storefront (address.ts hands the QA link over): Core starts the flow in the QA context (qa-link.ts qaOAuthStartUrl).
    const qaUrl = c.env.QA_LINK ? await qaOAuthStartUrl(fetch, API(c), p, returnTo, c.env.QA_LINK) : null
    return c.redirect(qaUrl ?? `${API(c)}/sedra/customer/auth/${p}/start?return_to=${encodeURIComponent(returnTo)}`, 302)
  })
  hub.get("/account/signin/complete", async (c) => {
    try {
      const r = await S(c).customer("POST", "/auth/complete", { code: c.req.query("code") ?? "" }, { central: true })
      setCookie(c, "sedra_ct", r.token, { ...P, maxAge: cookieMaxAge(r.token) })
      const back = r.return_to && r.return_to.startsWith(HUB.replace("/account", "")) ? new URL(r.return_to).pathname + new URL(r.return_to).search : "/account"
      // Owner 2026-12-04: Core did not join this sign-in to an earlier account at the same email (it could not prove it is theirs), so the
      // person has a NEW account. Send them to the guarded claim page, with the way on to where they were (the cart is untouched).
      if (r.claim_available === true) return c.redirect(`/account/earlier?found=1&next=${encodeURIComponent(safeNext(c, back))}`, 303)
      return c.redirect(safeNext(c, back), 303)
    } catch { return c.redirect("/account/signin?error=expired", 303) }
  })
  // A store asks the central account to sign its visitor in: one-time PKCE code bound to that store.
  hub.get("/account/authorize", async (c) => {
    const host = c.req.query("host") ?? "", challenge = c.req.query("challenge") ?? "", ret = c.req.query("return") ?? "", via = c.req.query("via")
    const okReturn = (/^sedra\.one\/[a-z0-9-]{3,40}$/.test(host) && ret === `https://${host}/account/sso`) || (/^[a-z0-9.-]{4,253}$/.test(host) && ret === `https://${host}/account/sso`)
    if (!okReturn || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return c.text("Invalid sign-in request", 400)
    // D15: the store may tell the central sign-in the merchant's country (cc, for the phone field) and that it holds a cart (cart=1, so the
    // page can say it is kept). Neither is trusted for anything but display and the default country.
    const cc = /^[A-Za-z]{2}$/.test(c.req.query("cc") ?? "") ? String(c.req.query("cc")).toUpperCase() : ""
    const cart = c.req.query("cart") === "1" ? "1" : ""
    const self = `/account/authorize?${new URLSearchParams({ host, challenge, return: ret, ...(cc ? { cc } : {}), ...(cart ? { cart } : {}) }).toString()}`
    // prompt=login (the shopper signed out on the store): forget the central session and ask for a sign-in; `self` carries no prompt.
    if (c.req.query("prompt") === "login") deleteCookie(c, "sedra_ct", { path: "/account" })
    if (c.req.query("prompt") === "login" || !getCookie(c, "sedra_ct")) {
      if (via === "apple" || via === "google") return c.redirect(`/account/signin/via/${via}?next=${encodeURIComponent(self)}`, 302)
      if (via === "phone") return c.redirect(`${PHONE_SIGNIN_PATH}?next=${encodeURIComponent(self)}${cc ? `&cc=${cc}` : ""}`, 302)
      return c.redirect(`/account/signin?next=${encodeURIComponent(self)}${cc ? `&cc=${cc}` : ""}`, 302)
    }
    try {
      const r = await S(c).customer("POST", "/auth/handoff", { host, code_challenge: challenge }, { central: true })
      return c.redirect(`${ret}?code=${encodeURIComponent(r.code)}`, 302)
    } catch { deleteCookie(c, "sedra_ct", { path: "/account" }); return c.redirect(`/account/signin?next=${encodeURIComponent(self)}`, 302) }
  })
  // Central sign-out ends the central session, so no store can sign the shopper in again through it. A store's own session cookie is
  // scoped to that store (Path=/<address> on sedra.one, or its own domain); its own Sign out ends both.
  // The "signed out at" marker (Path=/) reaches every store at sedra.one/<address>; a store session signed in before it ends there
  // (index.tsx storeSessionToken). 90 days: the longest a session can live.
  hub.post("/account/logout", async (c) => {
    // Server-side first (best effort, sign-out.ts): Core ends ALL of this customer's sessions, so every store (custom domains too) and any copied
    // token stop working. The cookie and the marker below are set whether or not Core answers.
    await revokeSessionsBestEffort(c.env, [getCookie(c, "sedra_ct")], waitUntilOf(c))
    deleteCookie(c, "sedra_ct", { path: "/account" })
    setCookie(c, SIGNED_OUT_COOKIE, String(Math.floor(Date.now() / 1000)), { ...COOKIE, path: "/", maxAge: SESSION_MAX_S })
    return c.redirect("/account/signin", 303)
  })

  // Session: 30 days rolling, 90 days at most (D15; v2 tokens only). A token used more than a day after it was minted is exchanged for a
  // fresh one and the cookie renewed; a session past its 90 days is dropped.
  const authed = async (c: C) => {
    const tok = getCookie(c, "sedra_ct")
    if (!tok) return null
    const kept = await rollSession(tok, () => new Store({ ...c.env, PUBLISHABLE_KEY: "" }, tok).refreshToken())
    if (kept === null) { deleteCookie(c, "sedra_ct", { path: "/account" }); return null }
    if (kept !== tok) setCookie(c, "sedra_ct", kept, { ...P, maxAge: cookieMaxAge(kept) })
    return Object.assign(new Store({ ...c.env, PUBLISHABLE_KEY: "" }, kept), { live: true })
  }
  const guard = (fn: (c: C, s: Store, t: T, l: Locale) => Promise<Response>) => async (c: C) => {
    const s = await authed(c)
    if (!s) return c.redirect(`/account/signin?next=${encodeURIComponent(new URL(c.req.url).pathname)}`, 303)
    try { return await fn(c, s, accountText(L(c)), L(c)) } catch (e) {
      if (e instanceof StoreApiError && e.status === 401) { deleteCookie(c, "sedra_ct", { path: "/account" }); return c.redirect("/account/signin", 303) }
      throw e
    }
  }
  hub.get("/account", guard(async (c, s, t, l) => {
    const [p, o, b, w] = await Promise.all([s.customer("GET", "/account/profile", undefined, { central: true }), s.customer("GET", "/account/orders?limit=20", undefined, { central: true }), s.customer("GET", "/account/bookings", undefined, { central: true }), s.customer("GET", "/account/wishlist", undefined, { central: true })])
    const groups = new Map<string, any[]>()
    for (const x of o.orders) { const k = x.merchant?.name ?? "-"; groups.set(k, [...(groups.get(k) ?? []), x]) }
    return page(c, t.account, "", <>
      <h1>{[p.first_name, p.last_name].filter(Boolean).join(" ") || t.account}</h1>
      <p class="muted">{p.email} · {t.all_stores}</p>
      <h2>{t.orders}</h2>
      {o.orders.length ? [...groups].map(([name, list]) => <div class="merchant-group"><h3>{name}{list[0].merchant?.website_url ? <> · <a class="small" href={list[0].merchant.website_url}>{t.back_to_store}</a></> : null}</h3><OrderRows t={t} l={l} orders={list} base="/account" /></div>) : <p class="muted">{t.no_orders}</p>}
      <h2>{t.bookings}</h2>
      {b.bookings.length ? b.bookings.slice(0, 10).map((x: any) => <div class="panel"><strong>{x.merchant.name} · {x.service ?? x.reference}</strong><p class="small muted">{date(x.starts_at, l)} · {x.status}</p></div>) : <p class="muted">{t.no_bookings}</p>}
      <p class="muted">{t.wishlist}: {num(w.items.length, l)}</p>
    </>)
  }))
  hub.get("/account/orders", guard(async (c, s, t, l) => page(c, t.orders, "/orders", <><h1>{t.orders}</h1><OrderRows t={t} l={l} orders={(await s.customer("GET", "/account/orders?limit=50", undefined, { central: true })).orders} base="/account" showMerchant /><form method="post" action="/account/claim"><button class="btn ghost" type="submit">{t.claim}</button></form></>)))
  // Claiming an earlier account (D15 slice 4): the signed-in session proves the new method, the password or a mailed code proves the old
  // account. Core joins them (the old account keeps its orders and history) and answers a token for it; the cart follows.
  // `next` (local path only) is where the person was going (their cart or checkout): kept through the claim, and offered as "continue without recovering".
  const claimNext = (c: C, v?: unknown) => { const n = String(v ?? c.req.query("next") ?? "").slice(0, 1000); return n ? safeNext(c, n) : "" }
  const claimPage = (c: C, t: ReturnType<typeof accountText>, l: Locale, msg?: { ok?: boolean; text: string }, email = "", next = claimNext(c)) => {
    const x = v2Text(l)
    const found = c.req.query("found") === "1" && !msg
    return page(c, x.claim_title, "/security", <>
      <style>{raw(SIGNIN_CSS)}</style>
      <div class="si" style="margin:0"><div class="si-card">
        <h1>{x.claim_title}</h1><p class="lead">{x.claim_help}</p>
        {found ? <div class="alert ok" role="status" id="claim-found">{x.claim_found}</div> : null}
        {msg ? <div class={`alert${msg.ok ? " ok" : ""}`} role={msg.ok ? "status" : "alert"}>{msg.text}</div> : null}
        <form method="post" action="/account/earlier" class="stack">
          {next ? <input type="hidden" name="next" value={next} /> : null}
          <label for="ce">{x.claim_email}</label><input id="ce" name="email" type="email" inputmode="email" autocomplete="email" required value={email} />
          <label for="cp">{x.claim_password}</label><input id="cp" name="password" type="password" autocomplete="current-password" />
          <label for="cc">{x.claim_code}</label><input id="cc" name="code" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" maxlength={6} />
          <button class="btn" type="submit">{x.claim_submit}</button>
          <button class="btn alt" type="submit" formaction="/account/earlier/code" formnovalidate>{x.claim_send_code}</button>
          {next ? <a class="small" id="claim-skip" href={next}>{x.claim_skip}</a> : null}
        </form>
      </div></div>
    </>)
  }
  const claimMsg = (e: unknown, l: Locale) => ({ text: v2Text(l)[errorKey(e instanceof StoreApiError ? e.body?.error?.details?.reason : null, CLAIM_ERROR_KEYS)] as string })
  hub.get("/account/earlier", guard(async (c, _s, t, l) => claimPage(c, t, l)))
  hub.post("/account/earlier/code", guard(async (c, s, t, l) => {
    const body = await c.req.parseBody(), email = String(body.email ?? "").trim().slice(0, 254), next = claimNext(c, body.next)
    try { await s.customer("POST", "/account/claim/email-code", { email, locale: l }, { central: true }); return claimPage(c, t, l, { ok: true, text: v2Text(l).claim_sent }, email, next) }
    catch (e) { return claimPage(c, t, l, claimMsg(e, l), email, next) }
  }))
  hub.post("/account/earlier", guard(async (c, s, t, l) => {
    const f = await c.req.parseBody(), email = String(f.email ?? "").trim().slice(0, 254), password = String(f.password ?? ""), code = String(f.code ?? "").trim(), next = claimNext(c, f.next)
    try {
      const r = await s.customer("POST", "/account/claim/earlier", password ? { email, password } : { email, code }, { central: true })
      if (r.token) setCookie(c, "sedra_ct", r.token, { ...P, maxAge: cookieMaxAge(r.token) })
      return c.redirect(next || "/account/orders?claimed=1", 303)
    } catch (e) { return claimPage(c, t, l, claimMsg(e, l), email, next) }
  }))
  hub.post("/account/claim", guard(async (c, s, t) => { const r = await s.customer("POST", "/account/claim-orders", {}, { central: true }); return page(c, t.orders, "/orders", <><div class="alert ok">{r.claimed} {t.claimed}</div><a class="btn" href="/account/orders">{t.orders}</a></>) }))
  hub.get("/account/orders/:id", guard(async (c, s, t, l) => {
    const o = await s.customer("GET", `/account/orders/${encodeURIComponent(c.req.param("id") ?? "")}`, undefined, { central: true })
    return page(c, `${t.order} #${o.display_id}`, "/orders", <OrderDetail t={t} l={l} o={o} base="/account" storeLink={o.merchant?.website_url} />)
  }))
  hub.post("/account/orders/:id/request", guard(async (c, s) => { const f = await c.req.parseBody(); await s.customer("POST", `/account/orders/${encodeURIComponent(c.req.param("id") ?? "")}/request`, { kind: f.kind === "return" ? "return" : "cancel", reason: String(f.reason ?? "").slice(0, 500) }, { central: true }).catch(() => null); return c.redirect(`/account/orders/${c.req.param("id")}`, 303) }))
  hub.post("/account/orders/:id/reorder", guard(async (c, s) => { const o = await s.customer("GET", `/account/orders/${encodeURIComponent(c.req.param("id") ?? "")}`, undefined, { central: true }); return c.redirect(o.merchant?.website_url ? `${o.merchant.website_url}/account/orders/${o.id}` : "/account", 303) }))
  hub.get("/account/bookings", guard(async (c, s, t, l) => { const b = await s.customer("GET", "/account/bookings", undefined, { central: true }); return page(c, t.bookings, "/bookings", <><h1>{t.bookings}</h1>{b.bookings.length ? b.bookings.map((x: any) => <div class="panel"><strong>{x.merchant.name} · {x.service ?? x.reference}</strong><p class="small muted">{date(x.starts_at, l)} · {x.status} · {t.pay[x.payment_status] ?? x.payment_status}</p></div>) : <p class="muted">{t.no_bookings}</p>}</>) }))
  hub.get("/account/addresses", guard(async (c, s, t, l) => { const a = await s.customer("GET", "/account/addresses", undefined, { central: true }); return page(c, t.addresses, "/addresses", <><h1>{t.addresses}</h1>{a.addresses.map((x: any) => <div class="panel row" style="justify-content:space-between"><span><bdi>{addressLine(x, l)}</bdi>{x.is_default ? ` · ${t.default_addr}` : ""}</span><form method="post" action={`/account/addresses/${x.id}/delete`}><button class="linkish" type="submit">{t.remove}</button></form></div>)}<h2>{t.add_address}</h2><AddressForm t={t} action="/account/addresses" /></>) }))
  hub.post("/account/addresses", guard(async (c, s) => { await s.customer("POST", "/account/addresses", addressFromForm(await c.req.parseBody()), { central: true }).catch(() => null); return c.redirect("/account/addresses", 303) }))
  hub.post("/account/addresses/:id/delete", guard(async (c, s) => { await s.customer("DELETE", `/account/addresses/${encodeURIComponent(c.req.param("id") ?? "")}`, undefined, { central: true }).catch(() => null); return c.redirect("/account/addresses", 303) }))
  hub.get("/account/wishlist", guard(async (c, s, t) => { const w = await s.customer("GET", "/account/wishlist", undefined, { central: true }); return page(c, t.wishlist, "/wishlist", <><h1>{t.wishlist}</h1>{w.items.length ? <div class="cards">{w.items.map((x: any) => <div class="panel"><strong>{x.product?.title ?? t.unavailable}</strong><p class="small muted">{x.merchant?.name}</p></div>)}</div> : <p class="muted">{t.no_items}</p>}</>) }))
  hub.get("/account/profile", guard(async (c, s, t) => { const p = await s.customer("GET", "/account/profile", undefined, { central: true }); return page(c, t.profile, "/profile", <><h1>{t.profile}</h1>{c.req.query("saved") ? <div class="alert ok">{t.saved}</div> : null}<form method="post" action="/account/profile" class="panel"><div class="form-grid"><div><label for="fn">{t.first_name}</label><input id="fn" name="first_name" value={p.first_name ?? ""} /></div><div><label for="ln">{t.last_name}</label><input id="ln" name="last_name" value={p.last_name ?? ""} /></div><div><label for="ph">{t.phone}</label><input id="ph" name="phone" type="tel" value={p.phone ?? ""} /></div><div><label for="lg">{t.language}</label><select id="lg" name="preferred_language"><option value="en" selected={p.preferred_language !== "ar"}>English</option><option value="ar" selected={p.preferred_language === "ar"}>العربية</option></select></div><div class="full small muted">{t.email}: {p.email ?? "-"}</div></div><button class="btn" type="submit" style="margin-top:12px">{t.save}</button></form></>) }))
  hub.post("/account/profile", guard(async (c, s) => { const f = await c.req.parseBody(), v = (k: string) => String(f[k] ?? "").trim().slice(0, 80) || null; await s.customer("POST", "/account/profile", { first_name: v("first_name"), last_name: v("last_name"), phone: v("phone"), preferred_language: f.preferred_language === "ar" ? "ar" : "en" }, { central: true }).catch(() => null); return c.redirect("/account/profile?saved=1", 303) }))
  hub.get("/account/security", guard(async (c, s, t, l) => {
    const m = await s.customer("GET", "/account/sign-in-methods", undefined, { central: true })
    const prov: any = await s.customer("GET", "/auth/providers", undefined, { central: true }).catch(() => ({}))
    const has = (p: string) => m.methods.some((x: any) => x.method === p)
    const err = c.req.query("error"), sent = c.req.query("email_sent")
    const linkErr: Record<string, string> = { link_in_use: t.link_in_use, link_reauth: t.link_reauth, link_failed: t.link_failed, link_not_bound: t.link_not_bound }
    return page(c, t.security, "/security", <>
      <h1>{t.security}</h1>
      {err ? <div class="alert">{linkErr[err] ?? t.last_method}</div> : null}
      {c.req.query("linked") ? <div class="alert ok">{t.linked}</div> : null}
      <div class="panel"><h2>{t.add_method}</h2>
        {prov?.google && !has("google") ? <p><GoogleButton href="/account/security/link/google" label={t.add_google} /></p> : null}
        {prov?.apple && !has("apple") ? <p><AppleButton href="/account/security/link/apple" label={t.add_apple} /></p> : null}
        {prov?.email ? (sent
          ? <form method="post" action="/account/security/link/email/verify" class="row"><input type="hidden" name="email" value={sent} /><input name="code" inputmode="numeric" autocomplete="one-time-code" placeholder={t.code} style="max-width:160px" /><button class="btn" type="submit">{t.verify}</button></form>
          : <form method="post" action="/account/security/link/email" class="row"><input type="email" name="email" placeholder={t.email} style="max-width:260px" /><button class="btn ghost" type="submit">{t.add_email}</button></form>) : null}
      </div>
      {prov?.customer_auth_v2 ? <p class="small"><a href="/account/earlier">{v2Text(l).claim_title}</a></p> : null}
      <div class="panel"><h2>{t.methods}</h2>{m.methods.map((x: any) => <div class="row" style="justify-content:space-between;padding:6px 0"><span>{x.label}{x.email ? ` · ${x.email}` : ""}</span>{m.methods.length > 1 ? <form method="post" action={`/account/security/${x.id}/remove`}><button class="linkish" type="submit">{t.remove_method}</button></form> : null}</div>)}</div>
      <div class="panel"><h2>{t.privacy}</h2><p><a href="/account/export">{t.export}</a></p><p class="small muted">{t.delete_note}</p><form method="post" action="/account/delete" class="row"><input name="confirm" placeholder={t.type_delete} style="max-width:220px" /><button class="btn ghost" type="submit">{t.delete_account}</button></form></div>
    </>)
  }))
  // Link mode (owner decision 2026-11-30): add a method to THIS account with a fresh sign-in by that method. Core binds
  // the flow to the session (customer + recent sign-in) and to this browser (a random secret kept in an HttpOnly
  // cookie; Core stores only its SHA-256), so a flow started by someone else can never attach to this account.
  const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
  const sha256hex = async (v: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))))
  const linkError = (e: unknown) => {
    const reason = e instanceof StoreApiError ? e.body?.error?.details?.reason : null
    return reason === "identity_in_use" ? "link_in_use" : reason === "recent_auth_required" || reason === "step_up_required" ? "link_reauth" : reason === "link_not_bound" ? "link_not_bound" : "link_failed"
  }
  // A GET (a plain link): browsers apply the page's form-action CSP to the redirect chain of a form post, and the chain
  // ends at Apple or Google. Starting a link from another site only ever adds the visitor's own provider account to
  // the visitor's own Sedra account, after they sign in with it.
  hub.get("/account/security/link/:p{apple|google}", guard(async (c, s) => {
    const binding = hex(crypto.getRandomValues(new Uint8Array(32)))
    try {
      const r = await s.customer("POST", "/account/link/start", { provider: c.req.param("p"), binding_hash: await sha256hex(binding) }, { central: true })
      setCookie(c, "sedra_lb", binding, { ...P, maxAge: 600 })
      return c.redirect(r.url, 302)
    } catch (e) { return c.redirect(`/account/security?error=${linkError(e)}`, 303) }
  }))
  hub.get("/account/security/link/complete", guard(async (c, s) => {
    const binding = getCookie(c, "sedra_lb") ?? ""
    deleteCookie(c, "sedra_lb", { path: "/account" })
    try {
      await s.customer("POST", "/account/link/complete", { code: c.req.query("code") ?? "", binding }, { central: true })
      return c.redirect("/account/security?linked=1", 303)
    } catch (e) { return c.redirect(`/account/security?error=${linkError(e)}`, 303) }
  }))
  hub.post("/account/security/link/email", guard(async (c, s, _t, l) => {
    const email = String((await c.req.parseBody()).email ?? "").trim().slice(0, 254)
    try { await s.customer("POST", "/account/link/email/start", { email, locale: l }, { central: true }); return c.redirect(`/account/security?email_sent=${encodeURIComponent(email)}`, 303) }
    catch (e) { return c.redirect(`/account/security?error=${linkError(e)}`, 303) }
  }))
  hub.post("/account/security/link/email/verify", guard(async (c, s) => {
    const f = await c.req.parseBody()
    try { await s.customer("POST", "/account/link/email/verify", { email: String(f.email ?? ""), code: String(f.code ?? "").trim() }, { central: true }); return c.redirect("/account/security?linked=1", 303) }
    catch (e) { return c.redirect(`/account/security?error=${linkError(e)}`, 303) }
  }))
  hub.post("/account/security/:id/remove", guard(async (c, s) => { try { await s.customer("DELETE", `/account/sign-in-methods/${encodeURIComponent(c.req.param("id") ?? "")}`, undefined, { central: true }); return c.redirect("/account/security", 303) } catch { return c.redirect("/account/security?error=last", 303) } }))
  hub.get("/account/export", guard(async (c) => {
    const r = await fetch(`${API(c)}/sedra/customer/account/export`, { headers: { authorization: `Bearer ${getCookie(c, "sedra_ct")}` } })
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="sedra-account.json"', "cache-control": "no-store" } })
  }))
  hub.post("/account/delete", guard(async (c) => {
    const f = await c.req.parseBody()
    const r = await fetch(`${API(c)}/sedra/customer/account/delete`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${getCookie(c, "sedra_ct")}` }, body: JSON.stringify({ confirm: String(f.confirm ?? "") }) })
    if (!r.ok) return c.redirect("/account/security?error=confirm", 303)
    deleteCookie(c, "sedra_ct", { path: "/account" })
    return c.redirect("/account/signin", 303)
  }))
  hub.get("/account/preferences", guard(async (c, s, t) => {
    const p = await s.customer("GET", "/account/preferences", undefined, { central: true })
    return page(c, t.preferences, "/preferences", <><h1>{t.preferences}</h1><p class="muted">{t.transactional}</p>{p.businesses.map((b: any) => <form method="post" action="/account/preferences" class="panel row" style="justify-content:space-between"><input type="hidden" name="tenant_id" value={b.tenant_id} /><span><strong>{b.name}</strong><span class="small muted" style="display:block">{t.marketing}</span></span><label class="opt"><input type="checkbox" name="marketing_consent" value="1" checked={b.marketing_consent} /> <button class="btn ghost" type="submit">{t.save}</button></label></form>)}</>)
  }))
  hub.post("/account/preferences", guard(async (c, s) => { const f = await c.req.parseBody(); await s.customer("POST", "/account/preferences", { tenant_id: String(f.tenant_id ?? ""), marketing_consent: f.marketing_consent === "1" }, { central: true }).catch(() => null); return c.redirect("/account/preferences", 303) }))
  hub.all("*", (c) => c.redirect("/account", 302))
  return hub
}
