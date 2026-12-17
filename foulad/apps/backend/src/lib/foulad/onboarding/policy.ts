import { z } from "zod"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { FouladError } from "../errors"
import { phoneProviderStatus } from "./phone"
import { isTestEmail } from "../test-accounts"

/**
 * Platform onboarding policy: everything Platform Admin controls about merchant registration and business
 * verification. Stored as configuration (foulad_onboarding_setting) with full revision history; code holds only
 * safe defaults. Commercial terms (plans, prices, allowances) stay in the subscription catalog, never here.
 */
type C = any

const DocReq = z.object({
  key: z.string().regex(/^[a-z0-9_]{2,40}$/),
  name: z.object({ en: z.string().max(120), ar: z.string().max(120) }),
  description: z.string().max(400).optional(),
  formats: z.array(z.enum(["application/pdf", "image/jpeg", "image/png"])).default(["application/pdf", "image/jpeg", "image/png"]),
  retention_days: z.number().int().min(30).max(3650).default(2555),
})
const LicenceType = z.object({
  key: z.string().regex(/^[a-z0-9_]{2,40}$/),
  name: z.object({ en: z.string().max(120), ar: z.string().max(120) }),
  registry: z.string().max(40).nullable().default(null),
  number_pattern: z.string().max(200).default("^[0-9]{1,8}$"),
  branch: z.boolean().default(false),
  documents: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
})
const Activity = z.object({
  key: z.string().regex(/^[a-z0-9_]{2,40}$/),
  name: z.object({ en: z.string().max(120), ar: z.string().max(120) }),
  modules: z.array(z.string().max(40)).default([]),
  documents: z.array(z.string()).default([]),
  /** Licensed-activity keywords (registry activity names/ISIC descriptions) that satisfy this activity. */
  registry_keywords: z.array(z.string().max(80)).default([]),
  enabled: z.boolean().default(true),
})
export const CountryConfig = z.object({
  code: z.string().regex(/^[a-z]{2}$/),
  name: z.object({ en: z.string().max(80), ar: z.string().max(80) }),
  registration_enabled: z.boolean().default(false),
  currency_code: z.string().regex(/^[a-z]{3}$/),
  timezone: z.string().max(60),
  default_locale: z.enum(["en", "ar"]).default("ar"),
  phone_country: z.string().regex(/^[A-Z]{2}$/),
  licence_types: z.array(LicenceType).min(1),
  activities: z.array(Activity).min(1),
  documents: z.array(DocReq),
  /** Documents always needed to prove authority to represent the business (by declared role). */
  authority_documents: z.record(z.string(), z.array(z.string())).default({}),
  /** Licence expiry grace period in days. Only set a non-zero value where the law permits trading after expiry. */
  expiry_grace_days: z.number().int().min(0).max(365).default(0),
  expiry_notice_days: z.array(z.number().int().min(1).max(180)).default([30, 14, 7, 1]),
  registry_public_url: z.string().max(300).nullable().default(null),
})
export type CountryConfigT = z.infer<typeof CountryConfig>

const BAHRAIN: CountryConfigT = CountryConfig.parse({
  code: "bh", name: { en: "Bahrain", ar: "البحرين" }, registration_enabled: true, currency_code: "bhd", timezone: "Asia/Bahrain", default_locale: "ar", phone_country: "BH",
  licence_types: [
    { key: "cr", name: { en: "Commercial Registration (CR)", ar: "السجل التجاري" }, registry: "bh_sijilat", number_pattern: "^[0-9]{1,7}$", branch: true, documents: ["cr_certificate"] },
    { key: "sijili", name: { en: "Sijili virtual commercial registration", ar: "سجلي (السجل الافتراضي)" }, registry: "bh_sijilat", number_pattern: "^[0-9]{1,7}$", branch: true, documents: ["cr_certificate"] },
    { key: "other_licence", name: { en: "Other legally permitted licence", ar: "ترخيص آخر مسموح به قانونًا" }, registry: null, number_pattern: "^[A-Za-z0-9/-]{2,30}$", branch: false, documents: ["licence_certificate"] },
  ],
  activities: [
    { key: "retail_goods", name: { en: "Selling products", ar: "بيع المنتجات" }, modules: ["commerce.physical"], registry_keywords: ["retail", "trading", "sale", "بيع", "تجارة"] },
    { key: "services_bookings", name: { en: "Services and appointments", ar: "الخدمات والمواعيد" }, modules: ["reservations"], registry_keywords: ["service", "salon", "خدمات"] },
    { key: "food_beverage", name: { en: "Food and beverages", ar: "الأطعمة والمشروبات" }, modules: ["commerce.physical"], documents: ["food_licence"], registry_keywords: ["food", "restaurant", "cafe", "أغذية", "مطعم"] },
  ],
  documents: [
    { key: "cr_certificate", name: { en: "Commercial registration certificate (Sijilat extract)", ar: "شهادة السجل التجاري (مستخرج سجلات)" }, description: "Current CR certificate or extract showing the registration number, status, expiry date and activities." },
    { key: "licence_certificate", name: { en: "Business licence", ar: "الترخيص التجاري" } },
    { key: "owner_identity", name: { en: "Identity card of the owner or partner (CPR)", ar: "البطاقة الشخصية للمالك أو الشريك" }, retention_days: 1095 },
    { key: "authorization_letter", name: { en: "Authorization to represent the business", ar: "تفويض بتمثيل النشاط التجاري" }, description: "Signed authorization or power of attorney naming the applicant.", retention_days: 1095 },
    { key: "signatory_identity", name: { en: "Identity card of the authorized signatory", ar: "البطاقة الشخصية للمفوض بالتوقيع" }, retention_days: 1095 },
    { key: "food_licence", name: { en: "Food safety licence", ar: "ترخيص سلامة الأغذية" } },
  ],
  authority_documents: { owner_or_partner: ["owner_identity"], authorized_signatory: ["signatory_identity", "authorization_letter"], authorized_representative: ["owner_identity", "authorization_letter"] },
  expiry_grace_days: 0,
  registry_public_url: "https://www.sijilat.bh/",
})

export const POLICY_DEFAULTS = {
  /** Platform pause of NEW accounting ledger starts for real merchants (HQ control; ledgers already running are never touched). */
  accounting_provisioning_paused: false as boolean,
  /**
   * "public" lets any eligible verified account register (owner decision 2026-12-05: public self-service registration);
   * "invitation_only" needs a registration invitation.
   */
  registration_mode: "public" as "public" | "invitation_only",
  /** Maximum free businesses one verified account may own. */
  free_business_limit: 1,
  /** Subscription plan for new self-service businesses: the free Start package (owner decision 2026-12-05). It must be an active commercial plan without a price. */
  free_plan_code: "start" as string | null,
  /**
   * Staff phone requirement: off, onboarding_only (needed to create a business), enforced (all merchant staff). It
   * applies only while real phone numbers can be verified (phoneVerificationAvailable); until then a proven email from
   * an Apple, Google or email sign-in is required instead (phoneRequiredToCreate).
   */
  phone_requirement: "onboarding_only" as "off" | "onboarding_only" | "enforced",
  /** Commercial lock for unverified businesses: off, new_businesses (self-service registrations), all. */
  verification_enforcement: "new_businesses" as "off" | "new_businesses" | "all",
  /** Platform Admin confirms that real (production) phone verification works; public registration needs it. */
  phone_production_ready: false,
  /** Transition deadline for existing businesses when enforcement becomes "all" (ISO date) or null. */
  legacy_verification_deadline: null as string | null,
  countries: [BAHRAIN] as CountryConfigT[],
  /**
   * Registry provider order and spending limits per registry. Default: manual only in practice (no budget). A paid
   * provider is used only when it is enabled (keys + owner approval), within daily_limit live calls and
   * monthly_unit_budget provider units (Edge: 10 credits per lookup). Nothing buys credits automatically.
   */
  registry_providers: { bh_sijilat: { providers: ["sijilat_direct", "edge_bh", "manual"], daily_limit: 0, monthly_unit_budget: 0 } } as Record<string, { providers: string[]; daily_limit: number; monthly_unit_budget: number }>,
  /**
   * Structured delivery addresses (countries whose schema requires them, e.g. Bahrain building/road/block + a
   * confirmed map point): off, warn (accept and flag the order), enforce (refuse checkout). Starts at warn until
   * the storefront and Sedra Apple send structured addresses.
   */
  delivery_address_enforcement: "warn" as "off" | "warn" | "enforce",
  /**
   * Production QA only. Businesses created by reserved test identities use this INTERNAL-TEST plan (never the
   * commercial Free plan) and their own business limit, so QA never needs or touches commercial configuration.
   */
  qa_plan_code: null as string | null,
  qa_business_limit: 3,
  /** Reserved test identities allowed to make verification decisions and run expiry ON TEST BUSINESSES ONLY. */
  qa_reviewers: [] as string[],
  /**
   * Who may trigger LIVE calls to a paid registry provider (credits): reviewers_only (Platform Admin / QA reviewer
   * decisions and the scheduled expiry recheck) or everyone (merchants during onboarding). Cached results and manual
   * review are always available. Default reviewers_only preserves provider credits.
   */
  registry_live_lookups: "reviewers_only" as "reviewers_only" | "everyone",
}
export type Policy = typeof POLICY_DEFAULTS

const Schemas: Record<keyof Policy, z.ZodTypeAny> = {
  accounting_provisioning_paused: z.boolean(),
  registration_mode: z.enum(["public", "invitation_only"]),
  free_business_limit: z.number().int().min(0).max(100),
  free_plan_code: z.string().max(60).nullable(),
  phone_requirement: z.enum(["off", "onboarding_only", "enforced"]),
  verification_enforcement: z.enum(["off", "new_businesses", "all"]),
  phone_production_ready: z.boolean(),
  legacy_verification_deadline: z.iso.datetime({ offset: true }).nullable(),
  countries: z.array(CountryConfig).min(1),
  registry_providers: z.record(z.string().regex(/^[a-z0-9_]{2,40}$/), z.object({ providers: z.array(z.enum(["sijilat_direct", "edge_bh", "sijilat_io", "manual"])).min(1).max(5), daily_limit: z.number().int().min(0).max(10000), monthly_unit_budget: z.number().int().min(0).max(10000000) }).strict()),
  delivery_address_enforcement: z.enum(["off", "warn", "enforce"]),
  qa_plan_code: z.string().max(60).nullable(),
  qa_business_limit: z.number().int().min(0).max(20),
  qa_reviewers: z.array(z.string().email().max(254)).max(20),
  registry_live_lookups: z.enum(["reviewers_only", "everyone"]),
}
export const POLICY_KEYS = Object.keys(Schemas) as (keyof Policy)[]

const svc = (c: C) => c.resolve(ONBOARDING_MODULE)
/**
 * The policy is read from the database on every call (owner decision 2026-12-16: no process memo). A policy change is
 * therefore seen by the very next checkout, payment, booking or storefront-state read on every process, not only the
 * one that saved it. `invalidatePolicy` is kept as a no-op for existing callers.
 */
export const invalidatePolicy = () => {}

export async function getPolicy(c: C): Promise<Policy> {
  const rows = await svc(c).listOnboardingSettings({}, { take: 100 })
  const v: any = { ...POLICY_DEFAULTS }
  for (const r of rows) {
    if (!(r.key in Schemas)) continue
    const p = Schemas[r.key as keyof Policy].safeParse(r.value?.value)
    if (p.success) v[r.key] = p.data
  }
  return v
}

/**
 * Real phone numbers can be verified now: Core-sent SMS is configured, activated by the owner and within its limits
 * (onboarding/phone.ts phoneProviderStatus), and Platform Admin confirmed it (phone_production_ready).
 */
export function phoneVerificationAvailable(p: Policy) {
  const { phoneProviderStatus } = require("./phone")
  return p.phone_production_ready === true && phoneProviderStatus().production === true
}

/**
 * Whether creating a business needs a verified phone. Owner decision 2026-12-05: registration supports the configured
 * Apple, Google, email and phone sign-in methods, so the phone is required only where phone verification works; otherwise
 * a proven email is required (eligibility: email_verification_required). Never both missing.
 */
export function phoneRequiredToCreate(p: Policy) {
  return p.phone_requirement !== "off" && phoneVerificationAvailable(p)
}

/** Whether merchant access needs a verified phone (phone_requirement enforced), on the same condition. */
export function phoneRequiredForMerchantAccess(p: Policy) {
  return p.phone_requirement === "enforced" && phoneVerificationAvailable(p)
}

export function countryOf(p: Policy, code: string | null | undefined) {
  return p.countries.find((x) => x.code === String(code ?? "").toLowerCase()) ?? null
}

/** Platform Admin policy change: validated, recorded with history. Guardrails protect against unsafe switches. */
export async function setPolicy(c: C, actorId: string, key: string, value: unknown, reason?: string | null) {
  if (!(key in Schemas)) throw new FouladError("invalid_input", `Unknown policy setting "${key}"`, { reason: "unknown_setting", allowed: POLICY_KEYS })
  const parsed = Schemas[key as keyof Policy].safeParse(value)
  if (!parsed.success) throw new FouladError("invalid_input", "Invalid policy value", z.treeifyError(parsed.error))
  const current = await getPolicy(c)
  if (key === "phone_production_ready" && parsed.data === true) {
    if (!phoneProviderStatus().production) throw new FouladError("conflict", "No production phone verification provider is configured", { reason: "phone_provider_not_configured" })
  }
  if (key === "qa_reviewers" && (parsed.data as string[]).some((e) => !isTestEmail(e))) {
    throw new FouladError("invalid_input", "QA reviewers must be reserved test identities", { reason: "qa_reviewer_not_test_identity" })
  }
  if (key === "countries") {
    const codes = (parsed.data as CountryConfigT[]).map((x) => x.code)
    if (new Set(codes).size !== codes.length) throw new FouladError("invalid_input", "Country codes must be unique", { reason: "duplicate_country" })
  }
  const s = svc(c)
  const [row] = await s.listOnboardingSettings({ key }, { take: 1 })
  const previous = row ? row.value?.value ?? null : (current as any)[key]
  if (row) await s.updateOnboardingSettings({ id: row.id, value: { value: parsed.data }, updated_by: actorId })
  else await s.createOnboardingSettings({ key, value: { value: parsed.data }, updated_by: actorId })
  await s.createOnboardingSettingRevisions({ key, value: { value: parsed.data }, previous: { value: previous }, changed_by: actorId, reason: reason ?? null })
  invalidatePolicy()
  return { key, value: parsed.data, previous }
}

export async function policyHistory(c: C, key?: string, limit = 50) {
  const rows = await svc(c).listOnboardingSettingRevisions(key ? { key } : {}, { take: Math.min(limit, 200), order: { created_at: "DESC" } })
  return rows.map((r: any) => ({ id: r.id, key: r.key, value: r.value?.value, previous: r.previous?.value, changed_by: r.changed_by, reason: r.reason, changed_at: r.created_at }))
}

/** Public, non-sensitive view of supported registration countries (for onboarding screens). */
export function publicCountries(p: Policy) {
  return p.countries.filter((x) => x.registration_enabled).map((x) => ({
    code: x.code, name: x.name, currency_code: x.currency_code, timezone: x.timezone, default_locale: x.default_locale, phone_country: x.phone_country,
    licence_types: x.licence_types.filter((l) => l.enabled).map((l) => ({ key: l.key, name: l.name, branch: l.branch, number_pattern: l.number_pattern, registry_lookup: !!l.registry })),
    activities: x.activities.filter((a) => a.enabled).map((a) => ({ key: a.key, name: a.name })),
  }))
}
