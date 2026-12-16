import { z } from "zod"
import { FouladError } from "./errors"

/**
 * Tax jurisdiction catalog (roadmap-tax.md TXR-10): country tax configuration as data, not logic. Each entry names the
 * country, currency, tax system and authority, the registration-number rule, and the rates with effective dates.
 * Rates are decimal strings (percent) so no float reaches a document.
 *
 * Bahrain is the only entry (owner: Bahrain first; a new country is added only after the owner approves it and the
 * authority's rules are sourced). Every authority fact here is UNVERIFIED configuration for the owner or an
 * accountant to confirm; nothing here is tax advice. The catalog describes; it changes no posting, checkout or ERP
 * input: the Bahrain region's 10% and the ERP profile's rate stay where they are (provision.ts, erp/events.ts) and a
 * test pins that they equal this data.
 *
 * RULE: pooled posting must never read this catalog. The rate is also a constant in provision.ts (BAHRAIN_VAT_RATE) and
 * erp/events.ts (`rate: 10`); this file describes and answers reads only.
 */
const Text = z.object({ en: z.string().max(120), ar: z.string().max(120) })
const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const TaxRate = z.object({
  /** Stable key, e.g. "standard". Treatments other than standard are added when a jurisdiction's rules are sourced. */
  treatment: z.string().regex(/^[a-z_]{2,30}$/),
  name: Text,
  /** Percent as an exact decimal string, e.g. "10". */
  rate: z.string().regex(/^\d{1,3}(\.\d{1,4})?$/),
  effective_from: DateOnly,
  /** Last day the rate applies; null = open ended. */
  effective_to: DateOnly.nullable(),
})
export type TaxRateT = z.infer<typeof TaxRate>

export const TaxJurisdiction = z.object({
  code: z.string().regex(/^[a-z]{2}$/),
  name: Text,
  currency_code: z.string().regex(/^[a-z]{3}$/),
  authority: Text,
  tax_system: Text,
  /** Only an enabled and validated jurisdiction accepts registrations. */
  enabled: z.boolean(),
  validated: z.boolean(),
  number_rule: z.object({ pattern: z.string().max(200), example: z.string().max(40), help: z.object({ en: z.string().max(300), ar: z.string().max(300) }) }),
  rates: z.array(TaxRate),
})
export type TaxJurisdictionT = z.infer<typeof TaxJurisdiction>

const BAHRAIN = TaxJurisdiction.parse({
  code: "bh",
  name: { en: "Bahrain", ar: "البحرين" },
  currency_code: "bhd",
  authority: { en: "National Bureau for Revenue (NBR)", ar: "الجهاز الوطني للإيرادات" },
  tax_system: { en: "Value added tax (VAT)", ar: "ضريبة القيمة المضافة" },
  enabled: true,
  validated: true,
  number_rule: {
    pattern: "^\\d{15}$",
    example: "200000000000003",
    help: {
      en: "Enter the 15-digit VAT account number from your NBR registration. This is a format check; it is not verified by the authority.",
      ar: "أدخل رقم حساب ضريبة القيمة المضافة المكوّن من 15 رقمًا من تسجيلك لدى الجهاز الوطني للإيرادات. هذا فحص للصيغة فقط ولم تتحقق منه الجهة.",
    },
  },
  // 10% standard rate since 2022-01-01 (UNVERIFIED configuration). No earlier row is invented: a date before the
  // first row has no rate in this catalog.
  rates: [{ treatment: "standard", name: { en: "Bahrain VAT", ar: "ضريبة القيمة المضافة في البحرين" }, rate: "10", effective_from: "2022-01-01", effective_to: null }],
})

export const TAX_JURISDICTIONS: readonly TaxJurisdictionT[] = [BAHRAIN]
/** The jurisdiction of every registration recorded before jurisdictions existed. */
export const DEFAULT_JURISDICTION = "bh"

const find = (code: string, catalog: readonly TaxJurisdictionT[]) => catalog.find((j) => j.code === String(code ?? "").toLowerCase()) ?? null

export type JurisdictionInfo = {
  code: string
  name: { en: string; ar: string }
  currency_code: string
  authority: { en: string; ar: string }
  tax_system: { en: string; ar: string }
  validated: boolean
  number_rule: { pattern: string; example: string; help: { en: string; ar: string }; kind: "format_check" }
}

/** The public description of a jurisdiction (no secrets): what clients show; Core enforces. */
export function jurisdictionInfo(code: string, catalog: readonly TaxJurisdictionT[] = TAX_JURISDICTIONS): JurisdictionInfo | null {
  const j = find(code, catalog)
  if (!j) return null
  return { code: j.code, name: j.name, currency_code: j.currency_code, authority: j.authority, tax_system: j.tax_system, validated: j.validated, number_rule: { ...j.number_rule, kind: "format_check" } }
}

/** The enabled jurisdictions (the picker list). */
export function listJurisdictions(catalog: readonly TaxJurisdictionT[] = TAX_JURISDICTIONS): JurisdictionInfo[] {
  return catalog.filter((j) => j.enabled).map((j) => jurisdictionInfo(j.code, catalog)!)
}

/** Refuses a jurisdiction that is unknown, not enabled or not validated (reason tax_jurisdiction_not_validated). */
export function assertRegistrableJurisdiction(code: string, catalog: readonly TaxJurisdictionT[] = TAX_JURISDICTIONS): TaxJurisdictionT {
  const j = find(code, catalog)
  if (!j || !j.enabled || !j.validated) {
    throw new FouladError("invalid_input", "This tax jurisdiction is not available", { field: "jurisdiction", reason: "tax_jurisdiction_not_validated" }, {
      en: "This country is not available for tax registration yet.",
      ar: "هذه الدولة غير متاحة للتسجيل الضريبي بعد.",
    })
  }
  return j
}

/** Whether a number (spaces and hyphens ignored) fits the jurisdiction's rule. A format check only. */
export function numberFitsRule(code: string, raw: string, catalog: readonly TaxJurisdictionT[] = TAX_JURISDICTIONS): boolean {
  const j = find(code, catalog)
  if (!j) return false
  return new RegExp(j.number_rule.pattern).test(raw.replace(/[\s-]/g, ""))
}

export type RateOn = { jurisdiction: string; treatment: string; name: { en: string; ar: string }; rate: string; effective_from: string; effective_to: string | null }

/** The rate in force on a calendar date (YYYY-MM-DD), or null when the catalog has none for that date. */
export function rateOn(code: string, date: string, treatment = "standard", catalog: readonly TaxJurisdictionT[] = TAX_JURISDICTIONS): RateOn | null {
  const j = find(code, catalog)
  if (!j) return null
  const r = j.rates.filter((x) => x.treatment === treatment && x.effective_from <= date && (!x.effective_to || date <= x.effective_to)).sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1))[0]
  return r ? { jurisdiction: j.code, treatment: r.treatment, name: r.name, rate: r.rate, effective_from: r.effective_from, effective_to: r.effective_to } : null
}
