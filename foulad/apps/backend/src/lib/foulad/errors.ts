export type FouladErrorCode =
  | "unauthenticated"
  | "forbidden"
  | "tenant_forbidden"
  | "tenant_required"
  | "invalid_input"
  | "not_found"
  | "rate_limited"
  | "idempotency_key_required"
  | "idempotency_conflict"
  | "conflict"
  | "not_a_member"
  | "internal"
  | "unavailable"
  | "report_window_too_large"
  | "unprocessable"

const STATUS: Record<FouladErrorCode, number> = {
  unauthenticated: 401,
  forbidden: 403,
  tenant_forbidden: 403,
  tenant_required: 400,
  invalid_input: 400,
  not_found: 404,
  rate_limited: 429,
  idempotency_key_required: 400,
  idempotency_conflict: 409,
  conflict: 409,
  not_a_member: 403,
  internal: 500,
  unavailable: 503,
  report_window_too_large: 422,
  unprocessable: 422,
}

/** Short user-facing titles per stable code (the message carries specifics). Additive field: error.user_message. */
export const USER_MESSAGE: Record<FouladErrorCode, { en: string; ar: string }> = {
  unauthenticated: { en: "Please sign in again", ar: "يرجى تسجيل الدخول مرة أخرى" },
  forbidden: { en: "You do not have permission to do this", ar: "ليست لديك صلاحية للقيام بذلك" },
  tenant_forbidden: { en: "You do not have access to this business", ar: "ليست لديك صلاحية الوصول إلى هذا النشاط التجاري" },
  tenant_required: { en: "Choose a business first", ar: "اختر نشاطًا تجاريًا أولًا" },
  invalid_input: { en: "Some details are missing or invalid", ar: "بعض البيانات ناقصة أو غير صحيحة" },
  not_found: { en: "Not found", ar: "غير موجود" },
  rate_limited: { en: "Too many requests. Try again shortly", ar: "طلبات كثيرة. حاول مرة أخرى بعد قليل" },
  idempotency_key_required: { en: "The app needs an update to do this", ar: "يحتاج التطبيق إلى تحديث للقيام بذلك" },
  idempotency_conflict: { en: "This request was already used with different details", ar: "تم استخدام هذا الطلب سابقًا ببيانات مختلفة" },
  conflict: { en: "This cannot be done in the current state", ar: "لا يمكن تنفيذ ذلك في الحالة الحالية" },
  not_a_member: { en: "You are not a team member of this business", ar: "لست عضوًا في فريق هذا النشاط التجاري" },
  internal: { en: "Something went wrong. Try again", ar: "حدث خطأ. حاول مرة أخرى" },
  unavailable: { en: "This is temporarily unavailable. Try again shortly", ar: "هذا غير متاح مؤقتًا. حاول مرة أخرى بعد قليل" },
  report_window_too_large: { en: "Choose a shorter period", ar: "اختر فترة أقصر" },
  unprocessable: { en: "These details cannot be accepted. Check them and try again", ar: "لا يمكن قبول هذه البيانات. راجعها وحاول مرة أخرى" },
}

/**
 * Stable code for an error thrown by the commerce engine (MedusaError `type`) inside a capability. Business-rule
 * outcomes keep a business code so they are never reported as server errors: not_found -> not_found,
 * invalid_data -> invalid_input, conflict / duplicate_error / not_allowed -> conflict (409, "cannot be done in the
 * current state"). Anything else is internal.
 */
export function codeForEngineErrorType(type: unknown): FouladErrorCode {
  switch (type) {
    case "not_found": return "not_found"
    case "invalid_data": return "invalid_input"
    case "conflict":
    case "duplicate_error":
    case "not_allowed": return "conflict"
    default: return "internal"
  }
}

/**
 * More specific titles for some details.reason values; they take precedence over the code's title. A suspended
 * business is not a permission problem, so it must not read "You do not have permission to do this".
 */
export const REASON_USER_MESSAGE: Record<string, { en: string; ar: string }> = {
  refund_in_progress: { en: "Another refund of this payment is in progress. Try again in a moment", ar: "هناك استرداد آخر لهذه الدفعة قيد التنفيذ. حاول مرة أخرى بعد قليل" },
  business_suspended: { en: "This business is suspended. Changes are disabled until it is reactivated", ar: "هذا النشاط التجاري موقوف. التعديلات معطلة حتى تتم إعادة تفعيله" },
  delivery_option_unavailable: { en: "This delivery option is no longer available. Please choose another.", ar: "خيار التوصيل هذا لم يعد متاحًا. يرجى اختيار خيار آخر." },
  // Checkout authentication policy (ADR 0016). The checkout copy (checkout-policy.ts CHECKOUT_AUTH_COPY) uses these
  // same texts; contact_unverified there also names the methods that are operational.
  no_eligible_sign_in_method: { en: "You can't require customers to sign in yet: no eligible sign-in method (email code, Google or Apple) is available for customers.", ar: "لا يمكنك اشتراط تسجيل دخول العملاء بعد: لا توجد طريقة دخول مؤهلة (رمز البريد أو Google أو Apple) متاحة للعملاء." },
  sign_in_unavailable: { en: "This store requires a verified account to order, and account verification isn't available right now. Please contact the store.", ar: "يتطلب هذا المتجر حسابًا موثّقًا لإتمام الطلب، وتوثيق الحساب غير متاح حاليًا. يرجى التواصل مع المتجر." },
  contact_unverified: { en: "Verify your email or phone number to place your order.", ar: "أكّد بريدك الإلكتروني أو رقم هاتفك لإتمام طلبك." },
  // Customer authentication v2 (ADR 0019): mobile number, Apple and Google only; sign-in is always required, guest checkout is prohibited (owner 2026-12-04).
  customer_sign_in_method_retired: { en: "This sign-in method is no longer available. Sign in with your mobile number, Apple or Google.", ar: "طريقة تسجيل الدخول هذه لم تعد متاحة. سجّل الدخول برقم هاتفك المحمول أو Apple أو Google." },
  // Final-confirmation revalidation (D15 criterion 8): the live texts name what changed (checkout-confirmation.ts).
  confirmation_required: { en: "Please review your order and confirm it before paying.", ar: "يُرجى مراجعة طلبك وتأكيده قبل الدفع." },
  total_changed: { en: "Your order total changed. Please review it and confirm again. You have not been charged.", ar: "تغيّر إجمالي طلبك. يُرجى مراجعته والتأكيد مرة أخرى. لم يتم خصم أي مبلغ منك." },
  stock_changed: { en: "Some items are no longer available in the quantity you chose. You have not been charged.", ar: "بعض المنتجات لم تعد متوفرة بالكمية التي اخترتها. لم يتم خصم أي مبلغ منك." },
  payment_amount_changed: { en: "The payment amount no longer matches your order total. Please confirm again. You have not been charged.", ar: "مبلغ الدفع لم يعد يطابق إجمالي طلبك. يُرجى التأكيد مرة أخرى. لم يتم خصم أي مبلغ منك." },
  // Owner decision 2026-12-04: guest checkout is prohibited platform-wide. Replaces the retired guest_checkout_not_available text.
  guest_checkout_prohibited: { en: "Guest checkout is not allowed on Sedra: every online order needs a signed-in customer. This cannot be changed for a business.", ar: "الشراء كضيف غير مسموح به في سيدرا: يتطلب كل طلب عبر الإنترنت تسجيل دخول العميل. لا يمكن تغيير ذلك لأي نشاط تجاري." },
  // A staff-recorded (offline or assisted) order needs a way to identify the customer (ADR 0019 point 6).
  staff_identification_required: { en: "Enter the customer's phone number or email, or choose an existing customer, to record this order.", ar: "أدخل رقم هاتف العميل أو بريده الإلكتروني، أو اختر عميلًا موجودًا، لتسجيل هذا الطلب." },
  staff_only: { en: "Only signed-in business staff can record an order for a customer. Online customers sign in to order.", ar: "يمكن لموظفي النشاط التجاري المسجّلين فقط تسجيل طلب لعميل. يسجّل العملاء عبر الإنترنت الدخول لإتمام طلباتهم." },
  // A staff-assisted booking: a customer_id (API credential, AI connection) must be linked to this business; a refused identity is always this one answer (owner decision 2026-12-04, interim option A).
  customer_identification_required: { en: "To book for a customer, choose a customer of this business or enter the phone number or email they signed up with. Guest bookings are not allowed.", ar: "لإجراء حجز لعميل، اختر عميلًا من عملاء هذا النشاط التجاري أو أدخل رقم الهاتف أو البريد الإلكتروني الذي سجّل به. الحجز كضيف غير مسموح به." },
  // A booking recorded by staff for a customer who is not verifiably a customer of this business never takes an online payment (Guardian condition, owner decision 2026-12-04).
  staff_recorded_no_online_payment: { en: "This booking was recorded by staff and cannot be paid online. Record the payment in the Sedra app.", ar: "تم تسجيل هذا الحجز بواسطة الموظفين ولا يمكن دفعه عبر الإنترنت. سجّل الدفعة في تطبيق سيدرا." },
  // Per-currency reports: an app build that cannot show a multi-currency total (currency-reports.ts, temporary).
  app_update_required: { en: "Update Sedra to see this report: it has sales in more than one currency", ar: "حدّث تطبيق سيدرا لعرض هذا التقرير: يتضمن مبيعات بأكثر من عملة" },
  // An incomplete report refused to a client that cannot mark it incomplete. Several causes (limits, unreadable amounts, currencies), and no version is promised to fix it.
  report_incomplete: { en: "This report can't be shown: some of its figures are incomplete, so no totals are given", ar: "لا يمكن عرض هذا التقرير: بعض أرقامه غير مكتملة، لذلك لا تُعرض أي إجماليات" },
  // Shopper phone sign-in (ADR 0018).
  phone_country_not_allowed: { en: "The United States and other +1 (NANP) countries cannot be enabled for phone sign-in: no real +1 number may receive an SMS", ar: "لا يمكن تفعيل الولايات المتحدة ودول الترقيم +1 الأخرى لتسجيل الدخول بالهاتف: لا يجوز إرسال رسالة نصية إلى أي رقم حقيقي برمز +1" },
  phone_country_not_supported: { en: "Phone sign-in is available for Bahrain, Saudi Arabia, the UAE, Kuwait, Qatar and Oman numbers", ar: "تسجيل الدخول بالهاتف متاح لأرقام البحرين والسعودية والإمارات والكويت وقطر وعُمان" },
  invalid_phone: { en: "Enter a valid mobile number", ar: "أدخل رقم هاتف محمول صحيحًا" },
  test_number_not_configured: { en: "This test number is not set up. Use a real mobile number", ar: "رقم الاختبار هذا غير مُعدّ. استخدم رقم هاتف محمول حقيقيًا" },
  phone_account_unavailable: { en: "This number cannot be used to sign in right now. Contact Sedra support", ar: "لا يمكن استخدام هذا الرقم لتسجيل الدخول حاليًا. تواصل مع دعم سيدرا" },
  not_a_mobile_number: { en: "Use a mobile number that can receive text messages", ar: "استخدم رقم هاتف محمول يستقبل الرسائل النصية" },
  phone_unavailable: { en: "Phone sign-in is not available. Use another sign-in method", ar: "تسجيل الدخول بالهاتف غير متاح. استخدم طريقة أخرى لتسجيل الدخول" },
  phone_test_only: { en: "Phone sign-in is not available yet. Use another sign-in method", ar: "تسجيل الدخول بالهاتف غير متاح بعد. استخدم طريقة أخرى لتسجيل الدخول" },
  phone_sms_paused: { en: "Phone sign-in is paused for now. Use another sign-in method", ar: "تسجيل الدخول بالهاتف متوقف حاليًا. استخدم طريقة أخرى لتسجيل الدخول" },
  sms_daily_limit_reached: { en: "Phone sign-in is unavailable for the rest of today. Use another sign-in method", ar: "تسجيل الدخول بالهاتف غير متاح لبقية اليوم. استخدم طريقة أخرى لتسجيل الدخول" },
  sms_monthly_limit_reached: { en: "Phone sign-in is unavailable for now. Use another sign-in method", ar: "تسجيل الدخول بالهاتف غير متاح حاليًا. استخدم طريقة أخرى لتسجيل الدخول" },
  resend_cooldown: { en: "Wait a moment before asking for another code", ar: "انتظر قليلًا قبل طلب رمز جديد" },
  phone_rate_limited: { en: "Too many codes for this number. Try again later", ar: "طلبات رموز كثيرة لهذا الرقم. حاول لاحقًا" },
  ip_rate_limited: { en: "Too many codes requested from this network. Try again later", ar: "طلبات رموز كثيرة من هذه الشبكة. حاول لاحقًا" },
  provider_rate_limited: { en: "Too many codes. Try again later", ar: "طلبات رموز كثيرة. حاول لاحقًا" },
  captcha_failed: { en: "We could not confirm you are not a robot. Try again", ar: "تعذّر التأكد من أنك لست روبوتًا. حاول مرة أخرى" },
  app_check_required: { en: "This app could not be verified. Update the app or reload the page", ar: "تعذّر التحقق من التطبيق. حدّث التطبيق أو أعد تحميل الصفحة" },
  app_check_invalid: { en: "This app could not be verified. Update the app or reload the page", ar: "تعذّر التحقق من التطبيق. حدّث التطبيق أو أعد تحميل الصفحة" },
  invalid_code: { en: "That code is not right", ar: "الرمز غير صحيح" },
  invalid_code_format: { en: "Enter the 6-digit code", ar: "أدخل الرمز المكوّن من 6 أرقام" },
  code_expired: { en: "The code expired. Ask for a new one", ar: "انتهت صلاحية الرمز. اطلب رمزًا جديدًا" },
  too_many_attempts: { en: "Too many attempts. Ask for a new code later", ar: "محاولات كثيرة. اطلب رمزًا جديدًا لاحقًا" },
  phone_in_use: { en: "This number is already used by another Sedra account", ar: "هذا الرقم مستخدم في حساب سيدرا آخر" },
  phone_reassignment_check: { en: "This number has not been used for a while. Start a new account, or recover your account through Sedra support", ar: "لم يُستخدم هذا الرقم منذ مدة. أنشئ حسابًا جديدًا، أو استعد حسابك عبر دعم سيدرا" },
  phone_step_up_required: { en: "Sign in with your other method, then verify this number again from your account. Or start a new account", ar: "سجّل الدخول بطريقتك الأخرى، ثم تحقق من هذا الرقم مرة أخرى من حسابك، أو أنشئ حسابًا جديدًا" },
  recent_auth_required: { en: "Please sign in again, then try again", ar: "يرجى تسجيل الدخول مرة أخرى، ثم المحاولة مجددًا" },
  phone_flow_required: { en: "Update the app to sign in with your phone", ar: "حدّث التطبيق لتسجيل الدخول برقم هاتفك" },
  step_up_required: { en: "Confirm it is you with your email, Google or Apple first", ar: "أكّد هويتك أولًا عبر بريدك الإلكتروني أو Google أو Apple" },
  // Subscription lifecycle (commercial engine slice B, docs/contracts/subscriptions.md).
  subscription_charging_not_enabled: { en: "Sedra does not charge for subscriptions yet. You can still choose a package and start a trial", ar: "لا تحصّل سيدرا رسوم الاشتراكات بعد. يمكنك اختيار باقة وبدء فترة تجريبية" },
  contact_sales_required: { en: "This package is arranged with Sedra. Contact us to get it", ar: "هذه الباقة يتم الاتفاق عليها مع سيدرا. تواصل معنا للحصول عليها" },
  plan_not_available: { en: "This package is not available", ar: "هذه الباقة غير متاحة" },
  nothing_to_cancel: { en: "There is no paid subscription or trial to cancel", ar: "لا يوجد اشتراك مدفوع أو فترة تجريبية لإلغائها" },
  email_in_use: { en: "This email already belongs to another Sedra account", ar: "هذا البريد الإلكتروني مرتبط بحساب سيدرا آخر" },
  // Customer relationship controls (docs/contracts/customer-relationship-controls.md).
  consent_customer_only: { en: "Marketing consent can only be given by the customer. You can record a withdrawal", ar: "موافقة التسويق يمنحها العميل فقط. يمكنك تسجيل سحبها" },
  reason_required: { en: "Choose a reason to block a customer or withdraw consent", ar: "اختر سببًا لحظر العميل أو سحب الموافقة" },
  customer_blocked: { en: "This business cannot accept new orders or bookings from you right now. Please contact the business.", ar: "لا يمكن لهذا النشاط التجاري قبول طلبات أو حجوزات جديدة منك حاليًا. يرجى التواصل مع النشاط التجاري." },
  channel_customer_only: { en: "Only the customer can turn a channel on. You can turn a channel off", ar: "العميل وحده يمكنه تفعيل القناة. يمكنك إيقافها" },
  customer_erased: { en: "This customer asked for their data to be erased, so the record cannot be changed", ar: "طلب هذا العميل حذف بياناته، لذلك لا يمكن تعديل السجل" },
  // Approvals: request changes (docs/contracts/approvals-request-changes.md).
  changes_required: { en: "Say what should change", ar: "اذكر ما الذي يجب تغييره" },
  changes_not_applicable: { en: "Only a proposal from an AI assistant can be sent back for changes", ar: "يمكن إعادة الاقتراح للتعديل فقط إذا كان من مساعد ذكاء اصطناعي" },
  changes_not_requested: { en: "No changes were requested on this proposal", ar: "لم يُطلب أي تعديل على هذا الاقتراح" },
  already_revised: { en: "This proposal was already revised", ar: "تم تعديل هذا الاقتراح مسبقًا" },
  revision_window_closed: { en: "The time to revise this proposal has passed. Propose it again", ar: "انتهى وقت تعديل هذا الاقتراح. اقترحه من جديد" },
  revision_limit_reached: { en: "This proposal was revised too many times. Ask for a new request", ar: "تم تعديل هذا الاقتراح مرات كثيرة. اطلب طلبًا جديدًا" },
}

/** Predictable, machine-readable error used across REST, MCP and devices. */
export class FouladError extends Error {
  code: FouladErrorCode
  status: number
  details?: unknown
  /** A specific en/ar user message for this error; defaults to the per-code title. */
  userMessage?: { en: string; ar: string }
  constructor(code: FouladErrorCode, message: string, details?: unknown, userMessage?: { en: string; ar: string }) {
    super(message)
    this.code = code
    this.status = STATUS[code]
    this.details = details
    this.userMessage = userMessage
  }
  toJSON() {
    // An error's own en/ar message first, then the per-reason one, then the per-code title.
    const reason = (this.details as { reason?: unknown } | undefined)?.reason
    const specific = typeof reason === "string" && Object.prototype.hasOwnProperty.call(REASON_USER_MESSAGE, reason) ? REASON_USER_MESSAGE[reason] : undefined
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}), user_message: this.userMessage ?? specific ?? USER_MESSAGE[this.code] }
  }
}
