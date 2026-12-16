/**
 * Catalog of payment gateways a business can connect for its OWN commerce payments. The app renders the
 * connection form from `fields` (metadata-driven); secret fields are write-only.
 *
 * integration: "available"  – verified with the provider and usable
 *              "planned"    – not yet verified with the provider: no real (live) payments
 * implementation: "implemented_pending_verification" – Sedra's integration is built from the provider's
 *                 documentation; it can be tested with sandbox credentials, and stays pending until the provider
 *                 confirms it (requirements lists what is outstanding).
 * No gateway is assumed to support split payments; marketplace payouts are reported, not split.
 */
import { benefitCheckoutBlocked } from "./gateways/benefit"

export type ProviderField = {
  key: string
  label: { en: string; ar: string }
  secret: boolean
  required: boolean
  pattern?: string
  sandbox_pattern?: string
  help?: { en: string; ar: string }
}
export type ProviderDef = {
  id: string
  name: string
  country: string[]
  currencies: string[]
  methods: string[]
  integration: "available" | "planned"
  modes: Array<"sandbox" | "live">
  needs_account: boolean
  medusa_provider_id: string | null
  /** Medusa provider ids per mode for gateway integrations. */
  medusa_provider_ids?: { sandbox: string; live: string }
  implementation?: "available" | "implemented_pending_verification"
  /** Additive: set while checkout must not offer this provider in ANY mode (credentials can still be saved and verified). */
  checkout_blocked?: string
  /** Additive: per-mode checkout gate (reason code) for providers open in one mode only. */
  checkout_blocked_modes?: Partial<Record<"sandbox" | "live", string>>
  /** Additive: configuration state shown with sandbox accounts (e.g. what the provider still has to confirm). */
  sandbox_state?: { code: string; message: { en: string; ar: string } }
  requirements?: { en: string; ar: string }[]
  supports: { refunds: boolean; partial_refunds: boolean; webhooks: boolean; saved_cards: boolean; split_payments: false }
  fields: ProviderField[]
  note?: string
}

const f = (key: string, en: string, ar: string, secret: boolean, required = true, extra: Partial<ProviderField> = {}): ProviderField => ({ key, label: { en, ar }, secret, required, ...extra })

export const PROVIDERS: ProviderDef[] = [
  {
    id: "sedra_sandbox", name: "Sedra sandbox", country: ["*"], currencies: ["*"], methods: ["test"], integration: "available",
    modes: ["sandbox"], needs_account: false, medusa_provider_id: "pp_sedra_sandbox",
    supports: { refunds: true, partial_refunds: true, webhooks: true, saved_cards: false, split_payments: false },
    fields: [], note: "Platform test provider for development and automated tests. No account or credentials needed; never moves money.",
  },
  {
    id: "tap", name: "Tap Payments", country: ["BH", "SA", "AE", "KW", "QA", "OM"], currencies: ["BHD", "SAR", "AED", "KWD", "QAR", "OMR", "USD"],
    methods: ["card", "benefit", "apple_pay"], integration: "planned", modes: ["sandbox", "live"], needs_account: true, medusa_provider_id: null,
    medusa_provider_ids: { sandbox: "pp_tap-sandbox_sedra", live: "pp_tap_sedra" }, implementation: "implemented_pending_verification",
    requirements: [{ en: "Tap test keys (sk_test_, pk_test_) to verify the integration", ar: "مفاتيح الاختبار من Tap للتحقق من التكامل" }, { en: "Tap merchant account approval for live payments", ar: "موافقة Tap على حساب التاجر للدفع الفعلي" }],
    supports: { refunds: true, partial_refunds: true, webhooks: true, saved_cards: true, split_payments: false },
    fields: [
      f("secret_key", "Secret key", "المفتاح السري", true, true, { pattern: "^sk_(test|live)_[A-Za-z0-9]{8,}$", sandbox_pattern: "^sk_test_" }),
      f("publishable_key", "Publishable key", "المفتاح العام", false, true, { pattern: "^pk_(test|live)_[A-Za-z0-9]{8,}$", sandbox_pattern: "^pk_test_" }),
      f("merchant_id", "Merchant ID", "رقم التاجر", false, false, { pattern: "^[0-9]{3,20}$" }),
      f("payment_source", "Payment page", "صفحة الدفع", false, false, { pattern: "^(src_all|src_card|src_bh\\.benefit)$", help: { en: "src_all (default: every method enabled on your Tap account, including BENEFIT and Apple Pay), src_card (cards only) or src_bh.benefit (BENEFIT page, BHD only)", ar: "src_all (الافتراضي: كل طرق الدفع المفعلة في حساب Tap ومنها BENEFIT وApple Pay)، أو src_card (البطاقات فقط)، أو src_bh.benefit (صفحة BENEFIT، بالدينار البحريني فقط)" } }),
    ],
    note: "Hosted payment page (POST /v2/charges). sk_test_ keys for sandbox accounts, sk_live_ keys for live accounts. Apple Pay and BENEFIT appear on Tap's page when Tap enables them on the merchant account.",
  },
  {
    id: "benefit", name: "BENEFIT Payment Gateway", country: ["BH"], currencies: ["BHD"], methods: ["debit_card"], integration: "planned",
    modes: ["sandbox", "live"], needs_account: true, medusa_provider_id: null,
    medusa_provider_ids: { sandbox: "pp_benefit-sandbox_sedra", live: "pp_benefit_sedra" }, implementation: "implemented_pending_verification",
    // Per-mode gates from the adapter (BENEFIT_CHECKOUT): sandbox open for authorized testing, live closed.
    checkout_blocked_modes: Object.fromEntries((["sandbox", "live"] as const).map((m) => [m, benefitCheckoutBlocked(m)]).filter(([, r]) => r)),
    sandbox_state: {
      code: "awaiting_benefit_test_terminal_confirmation",
      message: {
        en: "Sandbox checkout is enabled for testing. Payments are confirmed only by Sedra's server-side inquiry to BENEFIT, whose format still awaits confirmation on BENEFIT's test terminal.",
        ar: "الدفع التجريبي مفعّل للاختبار. لا يُؤكَّد الدفع إلا باستعلام خادم Sedra لدى BENEFIT، وما زالت صيغة الاستعلام بانتظار التأكيد على محطة الاختبار لدى BENEFIT.",
      },
    },
    requirements: [{ en: "Confirmation of the payment inquiry (action 8) on BENEFIT's test terminal", ar: "تأكيد استعلام الدفع (الإجراء 8) على محطة الاختبار لدى BENEFIT" }, { en: "Owner approval and BENEFIT approval for live payments", ar: "موافقة المالك وموافقة BENEFIT على الدفع الفعلي" }],
    // Refunds go through BENEFIT's merchant portal for now (API refunds are a separate BENEFIT certification).
    supports: { refunds: false, partial_refunds: false, webhooks: false, saved_cards: false, split_payments: false },
    fields: [
      f("tranportal_id", "Tranportal ID", "معرف ترانسبورتال", false, true, { pattern: "^[A-Za-z0-9]{3,40}$" }),
      f("tranportal_password", "Tranportal password", "كلمة مرور ترانسبورتال", true),
      f("resource_key", "Terminal resource key", "مفتاح المورد", true, true, { pattern: "^[A-Za-z0-9]{32}$" }),
      f("protocol", "Message format", "صيغة الرسائل", false, false, { pattern: "^(payment_init|hosted_json)$", help: { en: "payment_init (default, classic tranportal) or hosted_json", ar: "payment_init (الافتراضي) أو hosted_json" } }),
    ],
    note: "Classic tranportal flow (PaymentHTTP.htm?param=paymentInit) by default, as in BENEFIT's merchant kit; the hosted JSON API is optional. Test host www.test.benefit-gateway.bh.",
  },
  {
    id: "credimax", name: "CrediMax", country: ["BH"], currencies: ["BHD", "USD"], methods: ["card"], integration: "planned",
    modes: ["sandbox", "live"], needs_account: true, medusa_provider_id: null,
    medusa_provider_ids: { sandbox: "pp_credimax-sandbox_sedra", live: "pp_credimax_sedra" }, implementation: "implemented_pending_verification",
    requirements: [{ en: "CrediMax test merchant profile (TEST merchant id and API password) to verify the integration", ar: "ملف تاجر تجريبي من CrediMax للتحقق من التكامل" }, { en: "CrediMax approval for live payments", ar: "موافقة CrediMax على الدفع الفعلي" }],
    supports: { refunds: true, partial_refunds: true, webhooks: true, saved_cards: false, split_payments: false },
    fields: [
      f("merchant_id", "Merchant ID", "رقم التاجر", false, true, { pattern: "^[A-Za-z0-9]{3,40}$", sandbox_pattern: "^[Tt][Ee][Ss][Tt]" }),
      f("api_password", "API password", "كلمة مرور الواجهة", true),
      f("gateway_host", "Gateway host", "عنوان البوابة", false, false, { pattern: "^[a-z0-9-]+\\.gateway\\.mastercard\\.com$", help: { en: "Default credimax.gateway.mastercard.com", ar: "الافتراضي credimax.gateway.mastercard.com" } }),
      f("webhook_secret", "Webhook notification secret", "سر إشعارات الويب", true, false, { pattern: "^[A-Za-z0-9]{16,64}$", help: { en: "Merchant Administration > Admin > Webhook Notifications", ar: "إدارة التاجر > الإدارة > إشعارات الويب" } }),
    ],
    note: "Mastercard Gateway Hosted Checkout, API version 100 (INITIATE_CHECKOUT, PURCHASE). Sandbox accounts use a TEST merchant id on the same host. Webhooks need Webhook Notifications enabled in Merchant Administration.",
  },
]

export const providerOf = (id: string) => PROVIDERS.find((p) => p.id === id)

/** Why checkout may not offer this provider in this mode, or null when it may. */
export const checkoutBlockedFor = (def: ProviderDef | undefined, mode: string): string | null =>
  def?.checkout_blocked ?? def?.checkout_blocked_modes?.[mode as "sandbox" | "live"] ?? null

/** Public form metadata (no internal fields). */
export const catalog = () =>
  PROVIDERS.map(({ medusa_provider_id: _m, medusa_provider_ids: _ids, ...p }) => ({
    ...p,
    fields: p.fields.map(({ sandbox_pattern: _s, ...x }) => x),
  }))
