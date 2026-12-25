/**
 * Languages of the authorization pages (English and Arabic). Pure: no Worker bindings, unit-tested.
 *
 * The page language is, in order: an explicit choice on the page (?lang=, remembered in a cookie), the assistant's
 * OAuth `ui_locales`, then the browser's Accept-Language. Anything else is English.
 */
import { isSecure, readCookie, type Locale } from "./security"

export type { Locale }
export const LOCALES: Locale[] = ["en", "ar"]
export const isLocale = (v: unknown): v is Locale => v === "en" || v === "ar"
export const dirOf = (l: Locale) => (l === "ar" ? "rtl" : "ltr")

/** The best supported language from a list of language tags with optional q-values (Accept-Language, ui_locales). */
export function negotiate(header: string | null | undefined, fallback: Locale = "en"): Locale {
  if (!header) return fallback
  let best: { l: Locale; q: number; i: number } | null = null
  header.slice(0, 512).split(/[,\s]+/).filter(Boolean).forEach((part, i) => {
    const [tag, ...params] = part.split(";")
    const base = tag.trim().toLowerCase().split("-")[0]
    if (!isLocale(base)) return
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith("q="))
    const q = qp ? Number(qp.slice(2)) : 1
    if (!(q > 0) || q > 1) return
    if (!best || q > best.q) best = { l: base, q, i }
  })
  return (best as { l: Locale } | null)?.l ?? fallback
}

export const langCookieName = (publicUrl: string) => (isSecure(publicUrl) ? "__Host-sedra_lang" : "sedra_lang")
/** Remembers an explicit language choice (not security relevant: only "en" or "ar" is ever read back). */
export const langCookie = (publicUrl: string, l: Locale) => `${langCookieName(publicUrl)}=${l}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${isSecure(publicUrl) ? "; Secure" : ""}`

export function pickLocale(request: Request, publicUrl: string, o: { explicit?: string | null; uiLocales?: string | null } = {}): Locale {
  if (isLocale(o.explicit)) return o.explicit
  const c = readCookie(request, langCookieName(publicUrl))
  if (isLocale(c)) return c
  if (o.uiLocales) {
    const u = negotiate(o.uiLocales.replace(/\s+/g, ","), "en")
    if (o.uiLocales.toLowerCase().split(/[\s,]+/).some((t) => t.split("-")[0] === u)) return u
  }
  return negotiate(request.headers.get("accept-language"))
}

/* ------------------------------------------------------------ strings */

const en = {
  privacy: "Privacy", terms: "Terms", support: "Support", switchTo: "العربية", switchToLang: "ar" as Locale, switchLabel: "اقرأ هذه الصفحة بالعربية",
  ref: "Reference", refHelp: "If you contact Sedra support, share this reference.", startAgain: "Start the connection again from your AI assistant.",
  // errors
  expiredTitle: "Your session expired", expiredBody: "This sign-in page was open too long or was already used. Nothing was connected.",
  blockedTitle: "Request blocked", blockedBody: "This request didn't come from this Sedra page, so we stopped it to protect your account. Nothing was changed.",
  unavailableTitle: "Sedra is unavailable right now", unavailableBody: "We couldn't reach Sedra. Nothing was connected. Wait a moment, then try again.",
  notConfiguredTitle: "Sign-in isn't available right now", notConfiguredBody: "This Sedra service isn't fully set up yet. Try again later, or use a connect code from the Sedra app.",
  invalidTitle: "This request can't be used", invalidBody: "Your AI assistant sent a connection request that Sedra can't accept.",
  redirectTitle: "Unsupported return address", redirectBody: "Your AI assistant asked Sedra to return to an address that isn't allowed.",
  credentialTitle: "Credential not accepted", credentialBody: "Sedra didn't accept this credential. It may be revoked, expired or mistyped.",
  incompleteTitle: "We couldn't finish connecting", incompleteBody: "Nothing was connected.",
  cannotTitle: "We can't continue", cannotBody: "Sedra couldn't load your businesses.",
  technical: "Technical details",
  // sign-in
  signInTitle: "Sign in to Sedra", signInH1: "Sign in to connect", connectH1: "Connect an AI assistant",
  signInLead: "Use your Sedra account. You'll choose the business and permissions next.",
  orEmail: "or with email", email: "Email", sendCode: "Send a sign-in code", phoneLink: "Sign in with your mobile number",
  noLoginHint: "In the Sedra app, open <strong>AI &amp; Integrations</strong>, choose <strong>Connect an AI assistant</strong> and enter the code it shows.",
  haveCode: "Have a connect code from the Sedra app?", connectCode: "Connect code", connectWithCode: "Connect with code",
  devSummary: "Developers: use a Sedra API credential", devLabel: "Sedra API credential", authorize: "Authorize",
  or: "or", cancelReturn: "Cancel and return to the assistant",
  tooMany: "Too many attempts. Wait a minute and try again.", signInAgain: "Sign in again to continue.", enterCode: "Enter the connect code from the Sedra app.",
  phoneUnavailable: "Phone sign-in is not available yet.", couldNotSend: "Could not send a code to this email.", codeFailed: "That code did not work. Ask for a new one.",
  googleUnverified: "Google sign-in could not be verified. Try again.", googleFailed: "Google sign-in failed.",
  appleCancelled: "Apple sign-in was cancelled. Choose a way to sign in to continue.", appleIncomplete: "Apple sign-in did not complete. Try again.", appleFailed: "Apple sign-in failed.",
  phoneFailed: "Phone sign-in failed.", codeInvalid: "This code is not valid, expired or was already used.",
  // email code
  codeTitle: "Enter your code", checkEmail: "Check your email", sentCode: (e: string) => `We sent a 6-digit code to <strong dir="ltr">${e}</strong>. It is valid for 10 minutes.`, code: "Code", signIn: "Sign in",
  // phone
  mobile: "Mobile number", sendCodeBtn: "Send code", sendFirst: "Send the code first", phoneSendFailed: "The code could not be sent.",
  sentSms: (p: string) => `We sent a 6-digit code to <strong dir="ltr">${p}</strong>. It is valid for 10 minutes.`,
  // client
  appWants: "An app wants to connect to your Sedra business.", verified: "Verified", verifiedSub: "Checked against the app's published client metadata and return address",
  unverifiedAt: "Unverified app published at", cimd: "Client ID Metadata Document", unverifiedSelf: (h: string) => `Unverified app: name provided by the app itself. It returns to <strong>${h}</strong>`,
  nameByApp: "Name provided by the app:", returnsTo: "Returns to:", loopback: "This returns to an app on this computer. Continue only if you started the connection yourself.",
  // consent
  consentTitle: "Allow access", consentH1: "Allow access?", signedInAs: "Signed in as", notYou: "Not you?", yourAccount: "your Sedra account",
  noBusiness: "This account has no business yet.", createBusiness: "Create your business in the Sedra app, then connect again.",
  business: "Business", test: "test", yourRole: "Your role:", connectedBefore: (n: number) => `you connected this same app ${n}×`,
  doneTitle: "Connected", doneH1: "Connected", doneReturning: (c: string) => `Returning you to ${c}…`, doneContinue: (c: string) => `Continue to ${c}`,
  doneSlow: "If nothing happens in a few seconds, use the button. Do not approve again: this connection is already set up.",
  doneFinished: (c: string) => `${c} is connected. You can close this page and return to ${c}.`,
  doneSentH1: "Already approved", doneSent: (c: string) => `This approval was already sent to ${c}. Return to ${c}. If it did not connect, start the connection again there.`,
  connectionChoice: "This app is already connected",
  replaceMode: "Replace the existing connection", replaceModeHelp: "Recommended. Your earlier connection of this same app to this business is disconnected once the new one is in use.",
  addMode: "Add another connection", addModeHelp: "Keep the earlier connection as well. Choose this only if you really want two separate connections.",
  access: "Access", readOnly: "Read only", readOnlyHelp: "Can look things up: reports, products, orders and your website. Can't change anything.",
  assistant: "Assistant", assistantHelp: "Can also prepare drafts and changes. Publishing, prices, refunds and payments still need your approval.",
  permissions: "Permissions", untick: "Untick anything you don't want to allow.", roNote: "Read only is selected, so changes are switched off. Choose Assistant to allow them.",
  view: "View", change: "Change", needsAssistant: "Needs Assistant access", offReadOnly: "Off with Read only",
  techIntro: "Permission identifiers Sedra records for this connection.", assistantOnly: "Assistant only",
  alwaysYours: "Always yours to decide", expiresAfter: "Connection expires after",
  days30: "30 days", days90: "90 days", days180: "180 days", year1: "1 year",
  deny: "Deny", allow: "Allow", changeLater: "You can change permissions or disconnect at any time in the Sedra app (AI &amp; Integrations).",
  notAccepted: "Sedra did not accept this authorization.", noScopes: "Choose at least one permission.",
  groups: { catalog: "Catalog", inventory: "Inventory", orders: "Orders", customers: "Customers", promotions: "Promotions", reports: "Reports", website: "Website", workspace: "Business memory and AI workforce", operations: "Operations", bookings: "Bookings" },
  // What a connection can do, by area (counts come from Core's tool list for the access level).
  coverH: "What the assistant can do", coverIntro: "Counts are for everything this access level allows. Unticking a permission below removes its part.",
  kView: "View", kChange: "Change", kApprove: "Needs your approval", coverNone: "Nothing in this area",
  worksAs: (role: string) => `Works as: ${role}`,
  capSummary: "Why Manager level at most?",
  capBody: "An AI connection never works above Manager level, even when you are the owner. Managers can run day-to-day work. Owner-only actions stay with you in the Sedra app: team and permissions, connections, payment gateway settings, domains, subscription changes and reversing bank matches. The assistant is also never given the sensitive payments permission, so refunds and other payment settings stay yours. This keeps the connection to the least it needs.",
  areas: { orders: "Orders and delivery", payments: "Payments", finance: "Finance and accounting", banking: "Bank accounts and matching", expenses: "Expenses", quotations: "Quotations", purchasing: "Purchasing and suppliers", customers: "Customers", helpdesk: "Helpdesk", catalog: "Products and categories", inventory: "Stock", promotions: "Promotions", marketing: "Campaigns and calendar", website: "Website, media and domains", bookings: "Bookings", marketplace: "Marketplace", reports: "Reports", business_memory: "Business memory", ai_workforce: "AI workforce", subscription: "Plan and billing", business: "Business profile and activity" } as Record<string, string>,
  roles: { owner: "Owner", manager: "Manager", staff: "Staff", viewer: "Viewer" } as Record<string, string>,
  reasons: { owner_only: "Only the owner can connect an assistant", business_suspended: "Business not active", phone_verification_required: "Verify your mobile number in the Sedra app first" } as Record<string, string>,
  // home
  homeTitle: "Sedra MCP gateway", homeLead: "Remote MCP endpoint for authorized AI assistants (bring your own AI).", guide: "Guide:", guideLink: "Connect Claude to Sedra",
}
export type Strings = typeof en

const ar: Strings = {
  privacy: "الخصوصية", terms: "الشروط", support: "الدعم", switchTo: "English", switchToLang: "en", switchLabel: "Read this page in English",
  ref: "الرقم المرجعي", refHelp: "إذا تواصلت مع دعم سيدرا، شارك هذا الرقم المرجعي.", startAgain: "ابدأ الربط من جديد من مساعدك الذكي.",
  expiredTitle: "انتهت صلاحية الجلسة", expiredBody: "بقيت صفحة تسجيل الدخول مفتوحة مدة طويلة أو استُخدمت من قبل. لم يتم ربط أي شيء.",
  blockedTitle: "تم حظر الطلب", blockedBody: "لم يصدر هذا الطلب من صفحة سيدرا هذه، لذلك أوقفناه لحماية حسابك. لم يتغير أي شيء.",
  unavailableTitle: "سيدرا غير متاحة حاليًا", unavailableBody: "تعذّر الوصول إلى سيدرا. لم يتم ربط أي شيء. انتظر قليلًا ثم حاول مرة أخرى.",
  notConfiguredTitle: "تسجيل الدخول غير متاح حاليًا", notConfiguredBody: "لم يكتمل إعداد خدمة سيدرا هذه بعد. حاول لاحقًا، أو استخدم رمز ربط من تطبيق سيدرا.",
  invalidTitle: "لا يمكن استخدام هذا الطلب", invalidBody: "أرسل مساعدك الذكي طلب ربط لا تستطيع سيدرا قبوله.",
  redirectTitle: "عنوان عودة غير مدعوم", redirectBody: "طلب مساعدك الذكي من سيدرا العودة إلى عنوان غير مسموح به.",
  credentialTitle: "لم تُقبل بيانات الاعتماد", credentialBody: "لم تقبل سيدرا بيانات الاعتماد هذه. ربما أُلغيت أو انتهت صلاحيتها أو كُتبت بشكل خاطئ.",
  incompleteTitle: "تعذّر إكمال الربط", incompleteBody: "لم يتم ربط أي شيء.",
  cannotTitle: "لا يمكن المتابعة", cannotBody: "تعذّر على سيدرا تحميل أنشطتك التجارية.",
  technical: "التفاصيل التقنية",
  signInTitle: "تسجيل الدخول إلى سيدرا", signInH1: "سجّل الدخول للربط", connectH1: "ربط مساعد ذكي",
  signInLead: "استخدم حسابك في سيدرا. ستختار النشاط التجاري والصلاحيات في الخطوة التالية.",
  orEmail: "أو بالبريد الإلكتروني", email: "البريد الإلكتروني", sendCode: "أرسل رمز الدخول", phoneLink: "سجّل الدخول برقم جوالك",
  noLoginHint: "في تطبيق سيدرا، افتح <strong>الذكاء الاصطناعي والتكاملات</strong>، واختر <strong>ربط مساعد ذكي</strong>، ثم أدخل الرمز الظاهر.",
  haveCode: "لديك رمز ربط من تطبيق سيدرا؟", connectCode: "رمز الربط", connectWithCode: "اربط بالرمز",
  devSummary: "للمطورين: استخدم بيانات اعتماد Sedra API", devLabel: "بيانات اعتماد Sedra API", authorize: "تفويض",
  or: "أو", cancelReturn: "إلغاء والعودة إلى المساعد",
  tooMany: "محاولات كثيرة. انتظر دقيقة ثم حاول مرة أخرى.", signInAgain: "سجّل الدخول مرة أخرى للمتابعة.", enterCode: "أدخل رمز الربط من تطبيق سيدرا.",
  phoneUnavailable: "تسجيل الدخول بالجوال غير متاح بعد.", couldNotSend: "تعذّر إرسال رمز إلى هذا البريد.", codeFailed: "لم يعمل هذا الرمز. اطلب رمزًا جديدًا.",
  googleUnverified: "تعذّر التحقق من تسجيل الدخول عبر Google. حاول مرة أخرى.", googleFailed: "تعذّر تسجيل الدخول عبر Google.",
  appleCancelled: "تم إلغاء تسجيل الدخول عبر Apple. اختر طريقة لتسجيل الدخول للمتابعة.", appleIncomplete: "لم يكتمل تسجيل الدخول عبر Apple. حاول مرة أخرى.", appleFailed: "تعذّر تسجيل الدخول عبر Apple.",
  phoneFailed: "تعذّر تسجيل الدخول بالجوال.", codeInvalid: "هذا الرمز غير صالح أو منتهي الصلاحية أو استُخدم من قبل.",
  codeTitle: "أدخل الرمز", checkEmail: "تحقّق من بريدك الإلكتروني", sentCode: (e: string) => `أرسلنا رمزًا من 6 أرقام إلى <strong dir="ltr">${e}</strong>. الرمز صالح لمدة 10 دقائق.`, code: "الرمز", signIn: "تسجيل الدخول",
  mobile: "رقم الجوال", sendCodeBtn: "أرسل الرمز", sendFirst: "أرسل الرمز أولًا", phoneSendFailed: "تعذّر إرسال الرمز.",
  sentSms: (p: string) => `أرسلنا رمزًا من 6 أرقام إلى <strong dir="ltr">${p}</strong>. الرمز صالح لمدة 10 دقائق.`,
  appWants: "يطلب تطبيق الربط بنشاطك التجاري في سيدرا.", verified: "موثّق", verifiedSub: "تم التحقق منه عبر بيانات التطبيق المنشورة وعنوان العودة",
  unverifiedAt: "تطبيق غير موثّق منشور على", cimd: "Client ID Metadata Document", unverifiedSelf: (h: string) => `تطبيق غير موثّق: الاسم مقدَّم من التطبيق نفسه. يعود إلى <strong>${h}</strong>`,
  nameByApp: "الاسم كما قدّمه التطبيق:", returnsTo: "يعود إلى:", loopback: "يعود هذا إلى تطبيق على هذا الجهاز. تابع فقط إذا بدأت الربط بنفسك.",
  consentTitle: "السماح بالوصول", consentH1: "السماح بالوصول؟", signedInAs: "مسجّل الدخول باسم", notYou: "لست أنت؟", yourAccount: "حسابك في سيدرا",
  noBusiness: "لا يوجد نشاط تجاري في هذا الحساب بعد.", createBusiness: "أنشئ نشاطك التجاري في تطبيق سيدرا، ثم أعد الربط.",
  business: "النشاط التجاري", test: "تجريبي", yourRole: "دورك:", connectedBefore: (n: number) => `ربطت هذا التطبيق نفسه ${n} مرة`,
  doneTitle: "تم الربط", doneH1: "تم الربط", doneReturning: (c: string) => `جارٍ إعادتك إلى ${c}…`, doneContinue: (c: string) => `المتابعة إلى ${c}`,
  doneSlow: "إذا لم يحدث شيء خلال ثوانٍ، استخدم الزر. لا توافق مرة أخرى: هذا الربط جاهز بالفعل.",
  doneFinished: (c: string) => `تم ربط ${c}. يمكنك إغلاق هذه الصفحة والعودة إلى ${c}.`,
  doneSentH1: "تمت الموافقة بالفعل", doneSent: (c: string) => `أُرسلت هذه الموافقة بالفعل إلى ${c}. عد إلى ${c}، وإذا لم يكتمل الربط فابدأه من جديد هناك.`,
  connectionChoice: "هذا التطبيق مربوط بالفعل",
  replaceMode: "استبدال الربط الحالي", replaceModeHelp: "مستحسن. يُفصل ربطك السابق لهذا التطبيق نفسه بهذا النشاط عند بدء استخدام الربط الجديد.",
  addMode: "إضافة ربط آخر", addModeHelp: "الإبقاء على الربط السابق أيضًا. اختر هذا فقط إذا كنت تريد فعلًا ربطين منفصلين.",
  access: "مستوى الوصول", readOnly: "قراءة فقط", readOnlyHelp: "يطّلع على التقارير والمنتجات والطلبات وموقعك، ولا يستطيع تغيير أي شيء.",
  assistant: "مساعد", assistantHelp: "يستطيع أيضًا إعداد المسودات والتغييرات. النشر والأسعار والمبالغ المستردة والمدفوعات تحتاج موافقتك دائمًا.",
  permissions: "الصلاحيات", untick: "ألغِ تحديد أي شيء لا تريد السماح به.", roNote: "اخترت «قراءة فقط»، لذا التغييرات متوقفة. اختر «مساعد» للسماح بها.",
  view: "عرض", change: "تعديل", needsAssistant: "يتطلب مستوى «مساعد»", offReadOnly: "غير متاح مع «قراءة فقط»",
  techIntro: "معرّفات الصلاحيات التي تسجّلها سيدرا لهذا الربط.", assistantOnly: "مستوى «مساعد» فقط",
  alwaysYours: "قرارات تبقى لك دائمًا", expiresAfter: "تنتهي صلاحية الربط بعد",
  days30: "30 يومًا", days90: "90 يومًا", days180: "180 يومًا", year1: "سنة واحدة",
  deny: "رفض", allow: "سماح", changeLater: "يمكنك تغيير الصلاحيات أو فصل الربط في أي وقت من تطبيق سيدرا (الذكاء الاصطناعي والتكاملات).",
  notAccepted: "لم تقبل سيدرا هذا التفويض.", noScopes: "اختر صلاحية واحدة على الأقل.",
  groups: { catalog: "المنتجات", inventory: "المخزون", orders: "الطلبات", customers: "العملاء", promotions: "العروض", reports: "التقارير", website: "الموقع", workspace: "ذاكرة النشاط وفريق الذكاء الاصطناعي", operations: "العمليات", bookings: "الحجوزات" },
  coverH: "ما يستطيع المساعد فعله", coverIntro: "الأرقام تخص كل ما يسمح به مستوى الوصول هذا. إلغاء تحديد صلاحية أدناه يزيل الجزء الخاص بها.",
  kView: "عرض", kChange: "تغيير", kApprove: "يحتاج موافقتك", coverNone: "لا شيء في هذا المجال",
  worksAs: (role: string) => `يعمل بصفة: ${role}`,
  capSummary: "لماذا بمستوى «مدير» كحد أقصى؟",
  capBody: "لا يعمل ربط الذكاء الاصطناعي أبدًا بمستوى أعلى من «مدير»، حتى لو كنت المالك. يستطيع المدير تسيير العمل اليومي، أما إجراءات المالك فتبقى لك في تطبيق سيدرا: الفريق والصلاحيات وعمليات الربط وإعدادات بوابات الدفع والنطاقات وتغيير الاشتراك وعكس المطابقات البنكية. ولا يُمنح المساعد صلاحية المدفوعات الحساسة، فتبقى المبالغ المستردة وإعدادات الدفع بيدك. بهذا يقتصر الربط على أقل ما يحتاجه.",
  areas: { orders: "الطلبات والتوصيل", payments: "المدفوعات", finance: "المالية والمحاسبة", banking: "الحسابات البنكية والمطابقة", expenses: "المصروفات", quotations: "عروض الأسعار", purchasing: "المشتريات والموردون", customers: "العملاء", helpdesk: "خدمة العملاء", catalog: "المنتجات والفئات", inventory: "المخزون", promotions: "العروض", marketing: "الحملات والتقويم", website: "الموقع والوسائط والنطاقات", bookings: "الحجوزات", marketplace: "السوق", reports: "التقارير", business_memory: "ذاكرة النشاط", ai_workforce: "فريق الذكاء الاصطناعي", subscription: "الباقة والفوترة", business: "ملف النشاط وسجل العمليات" },
  roles: { owner: "المالك", manager: "مدير", staff: "موظف", viewer: "مشاهد" },
  reasons: { owner_only: "يمكن للمالك فقط ربط مساعد", business_suspended: "النشاط التجاري غير نشط", phone_verification_required: "وثّق رقم جوالك في تطبيق سيدرا أولًا" },
  homeTitle: "بوابة Sedra MCP", homeLead: "نقطة MCP عن بُعد للمساعدات الذكية المفوّضة (استخدم مساعدك الخاص).", guide: "الدليل:", guideLink: "ربط Claude بسيدرا",
}

export const STRINGS: Record<Locale, Strings> = { en, ar }
export const t = (l: Locale): Strings => STRINGS[l] ?? en

/** Permission categories on the consent page, in display order. Sedra Core's SCOPE_INFO groups map onto them. */
export const GROUP_ORDER = ["catalog", "inventory", "orders", "customers", "promotions", "reports", "website", "bookings", "workspace", "operations"] as const
export type Group = (typeof GROUP_ORDER)[number]
const GROUP_OF: Record<string, Group> = { catalog: "catalog", inventory: "inventory", orders: "orders", customers: "customers", marketing: "promotions", promotions: "promotions", reports: "reports", website: "website", storefront: "website", bookings: "bookings", workspace: "workspace", memory: "workspace" }
/** The category of a permission: Core's group, else the scope's resource; anything unknown is Operations. */
export function groupOf(scope: string, coreGroup?: string | null): Group {
  return own(GROUP_OF, String(coreGroup ?? "")) ?? own(GROUP_OF, scope.split(":")[0]) ?? "operations"
}

/** A table lookup by a value from outside (Core, the request): own keys only, never Object.prototype ("__proto__"). */
export function own<V>(table: Record<string, V>, key: string | null | undefined): V | undefined {
  return typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined
}
