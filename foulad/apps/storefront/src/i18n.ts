import { AsyncLocalStorage } from "node:async_hooks"
import { currencyDecimals } from "./currency-precision"

export type Locale = "en" | "ar"

const en = {
  shop: "Shop", search: "Search products", search_btn: "Search", all: "All", cart: "Cart", account: "Account",
  sign_in: "Sign in", sign_out: "Sign out", register: "Create account", create_account: "Create an account", verify_contact: "Verify your email or phone", email: "Email", password: "Password",
  first_name: "First name", last_name: "Last name", phone: "Phone", address: "Address", city: "City",
  add_to_cart: "Add to cart", added_to_cart: "Added to your cart", view_cart: "View cart", out_of_stock: "Sold out", in_stock: "In stock", only_left: "Only {n} left",
  quantity: "Quantity", subtotal: "Subtotal", shipping: "Shipping", tax: "VAT", discount: "Discount", total: "Total",
  checkout: "Checkout", continue_shopping: "Continue shopping", empty_cart: "Your cart is empty.",
  promo: "Promo code", apply: "Apply", remove: "Remove", update: "Update",
  delivery_details: "Delivery details", save_continue: "Save and continue", delivery_method: "Delivery method",
  payment: "Payment", place_order: "Place order", sandbox_note: "Sandbox payment: no real money is charged.",
  scenario_success: "Approve (sandbox)", scenario_decline: "Decline (sandbox)",
  order_placed: "Thank you! Your order is confirmed.", order: "Order", orders: "Your orders", no_orders: "No orders yet.",
  status: "Status", featured: "Featured", categories: "Categories", sort: "Sort", newest: "Newest",
  price_low: "Price: low to high", price_high: "Price: high to low", results: "{n} products",
  error_generic: "Something went wrong. Please try again.", error_login: "Email or password is incorrect.",
  error_payment: "The payment was declined. Please try another method.", language: "العربية",
  powered: "Powered by Sedra", demo: "Demonstration store with sample data.", back: "Back",
  checkout_closed: "Online checkout opens soon. Contact us to order in the meantime.",
  test_checkout: "Controlled test checkout: sandbox payment, recorded as a test order and excluded from sales reports.",
  offline_delivery_only: "with delivery", offline_pickup_only: "with pickup", error_offline_mismatch: "This payment method does not fit the delivery option you chose. Please choose another.",
  pay_on_receipt: "You pay when you receive your order. Nothing is charged now.", payment_instructions: "How to pay", bank_name: "Bank", account_name: "Account name", iban: "IBAN", swift: "SWIFT",
  awaiting_payment: "Your order is placed and waiting for payment.",
  search_placeholder: "Search...", recent_searches: "Recent searches", browse_categories: "Browse categories",
  photos: "Photos", save_wishlist: "Save to wishlist", choose_option: "Choose an option", buy_now: "Buy now",
  delivery_pickup: "Delivery and pickup", free: "Free", edit: "Edit", customer_delivery: "Customer and delivery",
  store_pickup: "Store pickup", delivery: "Delivery", or_guest: "or continue as a guest.", full_name: "Full name",
  mobile: "Mobile number", continue: "Continue", pickup_point: "Pickup point", delivery_address: "Delivery address",
  new_address: "New address", block_area: "Block / area", road: "Road", building_flat: "Building / flat",
  instructions: "Delivery instructions", save_address: "Save this address to my account", delivery_option: "Delivery option",
  choose_method: "Choose an available method.", instructions_after: "Instructions after the order", pay_when_received: "Pay when you receive it",
  test: "test", review_order: "Review order", not_paid_until: "Your order is not marked paid until the store receives the payment.",
  summary: "Summary", enter_address: "Enter the address", order_received: "Order received", payment_pending: "Payment pending",
  follow_instructions: "Follow the payment instructions below. Your order is not marked paid until the store receives it.",
  view_order: "View order", not_found: "We could not find this page.", skip: "Skip to content", announcement: "Announcement",
  preview: "Preview: these changes are not published yet.", main_nav: "Main", tab_nav: "Navigation", home: "Home", browse: "Browse",
  switch_lang: "التبديل إلى العربية", footer_shop: "Shop", footer_help: "Help", footer_policies: "Policies", footer_business: "Business details", all_products: "All products", all_in: "All {n}", nav_more: "More", footer_nav: "Footer", social: "Social", faq: "Frequently asked questions", contact_us: "Contact us",
  err_404: "Page not found", err_500: "Something went wrong", err_503: "We will be right back", error_unavailable: "The store is busy for a moment. Please try again.", error_pending: "Your order may already be placed. Check your email or your account before you try again.",
  error_promo: "This code cannot be used on your cart. Check the code and its conditions.", error_stock: "There is not enough stock for that quantity.", error_total_changed: "Your total was updated. Check it, then place your order again. You have not been charged.",
  error_details: "Enter your name and a valid email address.", error_register: "We could not create the account. If you already have one, sign in instead.",
  products: "Products", qty_less: "Decrease quantity of {n}", qty_more: "Increase quantity of {n}", qty_of: "Quantity of {n}", verified: "Sedra Verified Business", services: "Services", minutes: "{n} min", book_whatsapp: "Book on WhatsApp", book_call: "Call to book", whatsapp_book: "Hello, I would like to book: {n}",
  photo_n: "Photo {n}", list_sep: ", ", st_received: "Received", st_preparing: "Being prepared", st_on_the_way: "On the way", st_ready: "Ready for pickup", st_delivered: "Delivered", st_collected: "Collected",
  next_steps: "Order progress", pay_paid: "Paid", pay_authorized: "Payment approved", pay_not_yet: "Not paid yet", pay_test: "test payment, no real money",
  pickup_details: "Pickup", next_delivery: "The store prepares your order and delivers it to this address.", next_pickup: "The store prepares your order. Collect it from this point.",
  questions: "Questions about your order?", keep_number: "Keep your order number for any question to the store.",
  print_hint: "Print or save this page as your receipt.", cr_short: "CR", save_order: "Save this order to your account", save_order_btn: "Save to my account",
  save_order_text: "Sign in with this email to keep this order and its payment details in your account.", save_order_signin: "Sign in to save",
  option_sold_out: "This option is sold out. Choose another option above.", sold_out: "Sold out", sold_out_text: "This product is sold out at the moment.", ask_whatsapp: "Ask about it on WhatsApp", see_available: "See products in stock",
  whatsapp_ask: "Hello, is this available again soon: {n}",
  coming_soon: "Coming soon", coming_soon_text: "Our online store is opening soon.", coming_soon_contact: "Contact us in the meantime:",
  store_closed: "Temporarily closed", store_closed_text: "Our online store is closed for now and is not taking orders. Please check back soon.", store_closed_contact: "To reach us in the meantime:", store_closed_orders: "Your orders",
  no_results: "No products match your search.", see_all: "See all products",
  ordering_soon: "Ordering opens soon", ordering_soon_contact: "This store is not taking online orders yet. Contact the store to order or ask a question.",
  ordering_soon_later: "This store is not taking online orders yet. Please check back soon.", message_whatsapp: "Message on WhatsApp", call: "Call", email_us: "Email",
  hours: "Opening hours", whatsapp_order: "Hello, I would like to order: {n}",
  delivery_tax_at_checkout: "Delivery and tax are calculated at checkout.", lang_short: "ع", whatsapp: "WhatsApp", building: "Building", block: "Block", flat: "Flat", area: "Area",
  // D16 named states and phone menu.
  shipping_next: "Calculated next", related_title: "You may also like", related_store: "More from this store",
  in_stock_only: "In stock only", pages: "Pages", prev_page: "Previous", next_page: "Next", page_of: "Page {n} of {t}",
  seo_fallback: "{t} at {s}: order online for delivery or pickup.", crumb_home: "Home", crumb_label: "Breadcrumb",
  results_truncated: "Showing the first {n} results. Search for something more specific to narrow them.",
  menu: "Menu", empty_cart_title: "Your cart is empty", empty_cart_text: "Add something you like and it will wait for you here.",
  no_results_title: "No products found", no_results_text: "Check the spelling, try fewer words, or browse a category.", browse_categories_hint: "Browse a category", search_again: "Search again",
  empty_category_title: "Nothing in this category yet", empty_category_text: "Products added to this category will appear here.",
  line_over_stock: "Only {n} available. Your cart has more than we can supply.", line_unavailable: "This item is sold out and cannot be ordered.", line_set_max: "Change to {n}",
  line_over_stock_title: "Some items need your attention",
}
const ar: typeof en = {
  shop: "المتجر", search: "ابحث عن المنتجات", search_btn: "بحث", all: "الكل", cart: "السلة", account: "حسابي",
  sign_in: "تسجيل الدخول", sign_out: "تسجيل الخروج", register: "إنشاء حساب", create_account: "إنشاء حساب", verify_contact: "تأكيد البريد أو الهاتف", email: "البريد الإلكتروني", password: "كلمة المرور",
  first_name: "الاسم الأول", last_name: "اسم العائلة", phone: "الهاتف", address: "العنوان", city: "المدينة",
  add_to_cart: "أضف إلى السلة", added_to_cart: "أُضيف إلى سلتك", view_cart: "عرض السلة", out_of_stock: "نفدت الكمية", in_stock: "متوفر", only_left: "تبقّى {n} فقط",
  quantity: "الكمية", subtotal: "المجموع الفرعي", shipping: "التوصيل", tax: "ضريبة القيمة المضافة", discount: "الخصم", total: "الإجمالي",
  checkout: "إتمام الشراء", continue_shopping: "متابعة التسوق", empty_cart: "سلتك فارغة.",
  promo: "رمز الخصم", apply: "تطبيق", remove: "إزالة", update: "تحديث",
  delivery_details: "بيانات التوصيل", save_continue: "حفظ ومتابعة", delivery_method: "طريقة التوصيل",
  payment: "الدفع", place_order: "تأكيد الطلب", sandbox_note: "دفع تجريبي: لن يتم خصم أي مبلغ حقيقي.",
  scenario_success: "موافقة (تجريبي)", scenario_decline: "رفض (تجريبي)",
  order_placed: "شكرًا لك! تم تأكيد طلبك.", order: "الطلب", orders: "طلباتك", no_orders: "لا توجد طلبات بعد.",
  status: "الحالة", featured: "مختارات", categories: "الأقسام", sort: "الترتيب", newest: "الأحدث",
  price_low: "السعر: من الأقل", price_high: "السعر: من الأعلى", results: "{n} منتج",
  error_generic: "حدث خطأ. يرجى المحاولة مرة أخرى.", error_login: "البريد الإلكتروني أو كلمة المرور غير صحيحة.",
  error_payment: "تم رفض الدفع. يرجى تجربة طريقة أخرى.", language: "English",
  powered: "مدعوم بواسطة سيدرا", demo: "متجر تجريبي ببيانات نموذجية.", back: "رجوع",
  checkout_closed: "الدفع عبر الإنترنت سيتوفر قريبًا. تواصل معنا للطلب في الأثناء.",
  test_checkout: "دفع تجريبي مراقَب: دفع تجريبي يُسجَّل كطلب تجريبي ولا يُحتسب في تقارير المبيعات.",
  offline_delivery_only: "مع التوصيل", offline_pickup_only: "مع الاستلام", error_offline_mismatch: "طريقة الدفع هذه لا تناسب خيار التوصيل الذي اخترته. يرجى اختيار طريقة أخرى.",
  pay_on_receipt: "تدفع عند استلام طلبك. لن يتم خصم أي مبلغ الآن.", payment_instructions: "طريقة الدفع", bank_name: "البنك", account_name: "اسم الحساب", iban: "رقم الآيبان", swift: "سويفت",
  awaiting_payment: "تم تسجيل طلبك وهو بانتظار الدفع.",
  search_placeholder: "ابحث...", recent_searches: "عمليات البحث الأخيرة", browse_categories: "تصفح الفئات",
  photos: "الصور", save_wishlist: "أضف إلى المفضلة", choose_option: "اختر خيارًا", buy_now: "اشترِ الآن",
  delivery_pickup: "التوصيل والاستلام", free: "مجاني", edit: "تعديل", customer_delivery: "العميل والتوصيل",
  store_pickup: "استلام من المتجر", delivery: "توصيل", or_guest: "أو تابع كضيف.", full_name: "الاسم الكامل",
  mobile: "رقم الجوال", continue: "متابعة", pickup_point: "نقطة الاستلام", delivery_address: "عنوان التوصيل",
  new_address: "عنوان جديد", block_area: "المجمع / المنطقة", road: "الطريق", building_flat: "المبنى / الشقة",
  instructions: "تعليمات التوصيل", save_address: "احفظ هذا العنوان في حسابي", delivery_option: "خيار التوصيل",
  choose_method: "اختر طريقة متاحة.", instructions_after: "تظهر التعليمات بعد الطلب", pay_when_received: "ادفع عند الاستلام",
  test: "تجريبي", review_order: "مراجعة الطلب", not_paid_until: "لن يُسجَّل الطلب كمدفوع حتى يستلم المتجر المبلغ.",
  summary: "الملخص", enter_address: "أدخل العنوان", order_received: "تم استلام طلبك", payment_pending: "الدفع معلّق",
  follow_instructions: "اتبع تعليمات الدفع أدناه. لن يُسجَّل الطلب كمدفوع حتى يستلم المتجر المبلغ.",
  view_order: "عرض الطلب", not_found: "لم نعثر على هذه الصفحة.", skip: "انتقل إلى المحتوى", announcement: "إعلان",
  preview: "معاينة: هذه التغييرات لم تُنشر بعد.", main_nav: "القائمة الرئيسية", tab_nav: "التنقل", home: "الرئيسية", browse: "تصفح",
  switch_lang: "Switch to English", footer_shop: "تسوق", footer_help: "المساعدة", footer_policies: "السياسات", footer_business: "بيانات النشاط التجاري", all_products: "كل المنتجات", all_in: "كل {n}", nav_more: "المزيد", footer_nav: "تذييل الصفحة", social: "التواصل الاجتماعي", faq: "الأسئلة الشائعة", contact_us: "تواصل معنا",
  err_404: "الصفحة غير موجودة", err_500: "حدث خطأ", err_503: "سنعود خلال لحظات", error_unavailable: "المتجر مشغول للحظات. يرجى المحاولة مرة أخرى.", error_pending: "ربما تم تسجيل طلبك بالفعل. تحقق من بريدك الإلكتروني أو حسابك قبل المحاولة مرة أخرى.",
  error_promo: "لا يمكن استخدام هذا الرمز في سلتك. تحقق من الرمز وشروطه.", error_stock: "الكمية المتوفرة لا تكفي لهذا الطلب.", error_total_changed: "تم تحديث الإجمالي. راجعه ثم أكّد طلبك مرة أخرى. لم يتم خصم أي مبلغ منك.",
  error_details: "أدخل اسمك وبريدًا إلكترونيًا صحيحًا.", error_register: "تعذّر إنشاء الحساب. إن كان لديك حساب فسجّل الدخول.",
  products: "المنتجات", qty_less: "إنقاص كمية {n}", qty_more: "زيادة كمية {n}", qty_of: "كمية {n}", verified: "نشاط تجاري موثق من سيدرا", services: "الخدمات", minutes: "{n} دقيقة", book_whatsapp: "احجز عبر واتساب", book_call: "اتصل للحجز", whatsapp_book: "مرحبًا، أود حجز: {n}",
  photo_n: "الصورة {n}", list_sep: "، ", st_received: "تم الاستلام", st_preparing: "قيد التجهيز", st_on_the_way: "في الطريق", st_ready: "جاهز للاستلام", st_delivered: "تم التسليم", st_collected: "تم الاستلام من المتجر",
  next_steps: "مراحل الطلب", pay_paid: "مدفوع", pay_authorized: "تمت الموافقة على الدفع", pay_not_yet: "لم يُدفع بعد", pay_test: "دفع تجريبي دون مبلغ حقيقي",
  pickup_details: "الاستلام", next_delivery: "يجهّز المتجر طلبك ويوصله إلى هذا العنوان.", next_pickup: "يجهّز المتجر طلبك. استلمه من هذه النقطة.",
  questions: "لديك سؤال عن طلبك؟", keep_number: "احتفظ برقم طلبك لأي استفسار لدى المتجر.",
  print_hint: "اطبع هذه الصفحة أو احفظها كإيصال.", cr_short: "س.ت", save_order: "احفظ هذا الطلب في حسابك", save_order_btn: "احفظ في حسابي",
  save_order_text: "سجّل الدخول بهذا البريد الإلكتروني لتحتفظ بالطلب وتفاصيل الدفع في حسابك.", save_order_signin: "سجّل الدخول للحفظ",
  option_sold_out: "نفدت كمية هذا الخيار. اختر خيارًا آخر أعلاه.", sold_out: "نفدت الكمية", sold_out_text: "هذا المنتج غير متوفر حاليًا.", ask_whatsapp: "استفسر عنه على واتساب", see_available: "عرض المنتجات المتوفرة",
  whatsapp_ask: "مرحبًا، هل سيتوفر هذا المنتج قريبًا: {n}",
  coming_soon: "قريبًا", coming_soon_text: "متجرنا الإلكتروني سيفتح قريبًا.", coming_soon_contact: "تواصل معنا في الأثناء:",
  store_closed: "مغلق مؤقتًا", store_closed_text: "متجرنا الإلكتروني مغلق حاليًا ولا يستقبل الطلبات. يرجى العودة قريبًا.", store_closed_contact: "للتواصل معنا في الأثناء:", store_closed_orders: "طلباتك",
  no_results: "لا توجد منتجات مطابقة لبحثك.", see_all: "عرض كل المنتجات",
  ordering_soon: "الطلب عبر الموقع يبدأ قريبًا", ordering_soon_contact: "لا يستقبل هذا المتجر الطلبات عبر الإنترنت بعد. تواصل مع المتجر للطلب أو للاستفسار.",
  ordering_soon_later: "لا يستقبل هذا المتجر الطلبات عبر الإنترنت بعد. يرجى العودة قريبًا.", message_whatsapp: "راسلنا على واتساب", call: "اتصل", email_us: "البريد الإلكتروني",
  hours: "ساعات العمل", whatsapp_order: "مرحبًا، أود طلب: {n}",
  delivery_tax_at_checkout: "تُحسب رسوم التوصيل والضريبة عند إتمام الطلب.", lang_short: "EN", whatsapp: "واتساب", building: "مبنى", block: "مجمع", flat: "شقة", area: "منطقة",
  // D16 named states and phone menu.
  shipping_next: "يُحسب في الخطوة التالية", related_title: "قد يعجبك أيضًا", related_store: "المزيد من هذا المتجر",
  in_stock_only: "المتوفر فقط", pages: "الصفحات", prev_page: "السابق", next_page: "التالي", page_of: "صفحة {n} من {t}",
  seo_fallback: "{t} لدى {s}: اطلب عبر الإنترنت للتوصيل أو الاستلام.", crumb_home: "الرئيسية", crumb_label: "مسار التنقل",
  results_truncated: "تُعرض أول {n} نتيجة. ابحث بعبارة أدق لتضييق النتائج.",
  menu: "القائمة", empty_cart_title: "سلتك فارغة", empty_cart_text: "أضف ما يعجبك وسيبقى هنا بانتظارك.",
  no_results_title: "لم نجد منتجات", no_results_text: "تحقق من الإملاء، أو جرّب كلمات أقل، أو تصفّح إحدى الفئات.", browse_categories_hint: "تصفّح فئة", search_again: "ابحث مرة أخرى",
  empty_category_title: "لا شيء في هذه الفئة بعد", empty_category_text: "ستظهر هنا المنتجات التي تُضاف إلى هذه الفئة.",
  line_over_stock: "المتوفر {n} فقط. سلتك تحتوي كمية أكبر من المتوفر.", line_unavailable: "نفدت كمية هذا المنتج ولا يمكن طلبه.", line_set_max: "غيّر إلى {n}",
  line_over_stock_title: "بعض المنتجات تحتاج إلى انتباهك",
}
export const dict = { en, ar }
export type Dict = typeof en
export const t = (l: Locale) => dict[l]
/**
 * Numbers in Arabic pages: Arabic-Indic digits with an ASCII "." decimal and "," group separator.
 * Intl "ar-BH" emits U+066B (Arabic decimal separator) and U+066C (Arabic thousands separator). Tajawal, and several
 * other webfonts a merchant can pick, have no glyph for either, so a price like 1.800 renders as "١٨٠٠" (a 1000x
 * misreading). "." and "," exist in every font and are neutral to the Arabic-Indic digit run in bidi, so the digits
 * keep their order. Every number shown to a person (prices, counts, stock, quantities) goes through `num` or `money`.
 */
const SEP: Record<string, string> = { decimal: ".", group: "," }

/**
 * One digit system per merchant (D16 criterion 7): Western ("latin", 0-9) or Arabic-Indic ("arab") digits on Arabic
 * pages, for every number and date a shopper reads. Owner decision 2026-12-02: the default is Western in English AND
 * Arabic; Arabic-Indic is an optional per-business preference. The merchant's choice (`tenant.numerals`, sent by Core
 * from the tenant settings) is held per request in AsyncLocalStorage, set by context(); outside a request, and for a
 * store that has not chosen, the default applies. English pages always use Western digits. The decimal point stays ASCII
 * "." and BHD keeps three decimals in both modes.
 */
export type Numerals = "arab" | "latin"
export const DEFAULT_NUMERALS: Numerals = "latin"
export const numeralsOf = (tenant: { numerals?: unknown } | null | undefined): Numerals => (tenant?.numerals === "latin" ? "latin" : tenant?.numerals === "arab" ? "arab" : DEFAULT_NUMERALS)
export const numeralsStore = new AsyncLocalStorage<{ mode: Numerals }>()
const numeralsNow = (): Numerals => numeralsStore.getStore()?.mode ?? DEFAULT_NUMERALS

const cache = new Map<string, Intl.NumberFormat>()
function formatter(locale: Locale, opts: Intl.NumberFormatOptions) {
  const nu = numeralsNow() === "latin" ? "latn" : "arab"
  const key = locale + nu + JSON.stringify(opts)
  let f = cache.get(key)
  if (!f) cache.set(key, (f = new Intl.NumberFormat(locale === "ar" ? `ar-BH-u-nu-${nu}` : "en-BH", opts)))
  return f
}

/** A calendar date in the page language and the merchant's digit system, Bahrain time. */
export function dateText(d: string | number | Date, locale: Locale) {
  const nu = numeralsNow() === "latin" ? "latn" : "arab"
  return new Date(d).toLocaleDateString(locale === "ar" ? `ar-BH-u-nu-${nu}` : "en-BH", { timeZone: "Asia/Bahrain", year: "numeric", month: "short", day: "numeric" })
}

/** Arabic-Indic and Persian digits typed by a shopper to ASCII, so "٣" in a quantity field reads as 3. */
export const asciiDigits = (s: string) => s.replace(/[٠-٩۰-۹]/g, (d) => String((d.charCodeAt(0) - (d.charCodeAt(0) >= 0x6f0 ? 0x6f0 : 0x660))))

/** A year (no grouping separator) in the page language and digit system. */
export function yearText(year: number, locale: Locale) {
  return render(formatter(locale, { useGrouping: false, maximumFractionDigits: 0 }), year, locale)
}
function render(f: Intl.NumberFormat, amount: number, locale: Locale) {
  if (locale !== "ar") return f.format(amount)
  return f.formatToParts(amount).map((p) => (SEP[p.type] ?? p.value)).join("")
}

/** A plain number (count, quantity, stock) in the page language. */
export function num(n: number | null | undefined, locale: Locale, maxFractionDigits = 3) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return ""
  return render(formatter(locale, { maximumFractionDigits: maxFractionDigits }), Number(n), locale)
}

/** Replaces {n}. Numbers are localized (pass the locale); strings, such as product names, are inserted unchanged. */
export const fmt = (s: string, n: number | string, locale: Locale = "en") => s.replace("{n}", () => (typeof n === "number" ? num(n, locale) : n))

/** A price with the currency's ISO 4217 minor units (BHD 3, SAR 2, JPY 0; see currency-precision.ts), localized digits, and a separator every font renders. */
export function money(amount: number | null | undefined, currency: string, locale: Locale) {
  if (amount === null || amount === undefined) return ""
  const code = currency.toUpperCase()
  const digits = currencyDecimals(code)
  return render(formatter(locale, { style: "currency", currency: code, minimumFractionDigits: digits, maximumFractionDigits: digits }), amount, locale)
}

/** Localized product fields stored by Sedra in Medusa metadata. */
export const loc = (l: Locale, en?: string | null, arVal?: string | null) => (l === "ar" && arVal ? arVal : en ?? "")
