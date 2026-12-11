import { TENANT_MODULE } from "../../modules/tenant"
import { accountingSetupWritesEnabled, booksStartDateOf, financialYearOn, openingAsOfFor, setupLockOf, setupSettingsOf, validFiscalYearStart, type SetupLock } from "./accounting-setup"
import { listOpeningPage, openingLockOf, summariseOpening, syncOpeningFromOutbox, type OpeningLock, type OpeningSummary } from "./accounting-setup-opening"
import { erpBusinessOf } from "./erp/business"
import { localDate } from "./erp/events"
import { vatRegistrationOf, vatWindowOf, VAT_NUMBER_RE } from "./vat"
import type { SetupStatus } from "./erp/setup"

/**
 * Accounting readiness of a business (additive `readiness` key of accounting.setup_status; contract
 * docs/contracts/accounting-setup-readiness.md). Merchant-level facts only: dates, booleans, counts and a closed list of blocking
 * reasons Apple can render. No ERP identifier, step name, host or VAT number is returned (the number is a boolean `captured`).
 * Read-only; it changes no activation gate and sends nothing.
 */
type Localized = { en: string; ar: string }

/** The closed list of blocking reasons. Adding one is an additive contract change (the contract doc lists them; a spec pins both). */
export const READINESS_BLOCKERS = {
  ledger_not_eligible: { en: "Accounting is not available for this business", ar: "المحاسبة غير متاحة لهذه المنشأة" },
  profile_incomplete: { en: "Business details for the books are incomplete", ar: "بيانات المنشأة اللازمة للدفاتر غير مكتملة" },
  vat_number_missing: { en: "VAT registration is on but the VAT account number is missing or invalid", ar: "التسجيل في ضريبة القيمة المضافة مفعّل لكن رقم الحساب الضريبي غير موجود أو غير صالح" },
  base_currency_unsupported: { en: "Accounting supports Bahraini dinars only", ar: "المحاسبة تدعم الدينار البحريني فقط" },
  timezone_missing: { en: "The business time zone is not set", ar: "المنطقة الزمنية للمنشأة غير محددة" },
  books_start_not_set: { en: "The date the books start is not set", ar: "تاريخ بدء الدفاتر غير محدد" },
  financial_year_not_set: { en: "The financial year start is not set", ar: "بداية السنة المالية غير محددة" },
  ledger_failed: { en: "Setting up the ledger did not finish", ar: "لم يكتمل إعداد دفتر الأستاذ" },
  ledger_suspended: { en: "The ledger is paused", ar: "دفتر الأستاذ متوقف مؤقتًا" },
  vat_effective_from_missing: { en: "The VAT registration start date is missing", ar: "تاريخ بدء التسجيل في ضريبة القيمة المضافة غير موجود" },
  opening_balances_not_in_ledger: { en: "Some opening balances are recorded in Sedra but not yet in the ledger", ar: "بعض الأرصدة الافتتاحية مسجلة في سيدرا لكنها ليست في دفتر الأستاذ بعد" },
  erp_migration_not_ready: { en: "The accounting system has not confirmed it is ready for setup", ar: "لم يؤكد نظام المحاسبة جاهزيته للإعداد" },
  opening_balances_unbalanced: { en: "The captured opening balances do not balance", ar: "الأرصدة الافتتاحية المسجلة غير متوازنة" },
} as const satisfies Record<string, Localized>
export type ReadinessBlocker = keyof typeof READINESS_BLOCKERS
export const READINESS_BLOCKER_CODES = Object.keys(READINESS_BLOCKERS) as ReadinessBlocker[]

/**
 * Whether the ERP deployment has confirmed its migration (schema and unique indexes) for setup. Rule: absent or anything but an
 * explicit confirmation reads NOT ready; `failed` is reported as such. The confirmation is an operator attestation
 * (SEDRA_ERP_MIGRATION_CONFIRMED=1 once ERP's production migration is verified); Core has no ERP call that proves it.
 */
export type ErpMigrationState = "ready" | "not_ready" | "failed"
export const erpMigrationStateOf = (env: NodeJS.ProcessEnv = process.env): ErpMigrationState => {
  const v = String(env.SEDRA_ERP_MIGRATION_CONFIRMED ?? "").trim().toLowerCase()
  return /^(1|true|on|yes)$/.test(v) ? "ready" : v === "failed" ? "failed" : "not_ready"
}

export type ReadinessFacts = {
  tenant: { timezone?: string | null; default_currency_code?: string | null; settings?: any }
  setup: Pick<SetupStatus, "state" | "missing">
  ledger: { state: string | null; books_start_at: string | Date | null }
  lock: SetupLock
  opening: OpeningSummary
  openingLock?: OpeningLock
  erpMigration?: ErpMigrationState
  writesEnabled: boolean
  today?: string
}

export type Readiness = ReturnType<typeof buildReadiness>

/** Pure: the readiness from the facts. */
export function buildReadiness(f: ReadinessFacts) {
  const tz = f.tenant.timezone || null
  const today = f.today ?? localDate(new Date(), tz || undefined)
  const s = setupSettingsOf(f.tenant)
  const ledgerStart = f.ledger.books_start_at ? localDate(f.ledger.books_start_at, tz || undefined) : null
  const effectiveStart = ledgerStart ?? null
  // The ERP profile builder prefers the test-business override settings.erp_profile.fiscal_year_start, so readiness reports the same value.
  const override = f.tenant.settings && typeof f.tenant.settings === "object" ? f.tenant.settings.erp_profile?.fiscal_year_start : undefined
  const fyStart = validFiscalYearStart(override) ? override : s.fiscal_year_start
  const fy = financialYearOn(today, fyStart ?? "01-01")
  const vat = vatRegistrationOf(f.tenant)
  const vatNumber = String(vat.number ?? "").replace(/[\s-]/g, "")
  const currency = f.tenant.default_currency_code ? String(f.tenant.default_currency_code).toUpperCase() : null
  const blocking: ReadinessBlocker[] = []
  if (f.setup.state === "not_eligible") blocking.push("ledger_not_eligible")
  if (f.setup.state === "failed") blocking.push("ledger_failed")
  if (f.setup.state === "suspended") blocking.push("ledger_suspended")
  if (f.setup.missing.some((m) => m.field !== "vat_number")) blocking.push("profile_incomplete")
  if (vat.registered && !VAT_NUMBER_RE.test(vatNumber)) blocking.push("vat_number_missing")
  if (currency !== "BHD") blocking.push("base_currency_unsupported")
  if (!tz) blocking.push("timezone_missing")
  // The two date blockers are listed only while the merchant can still clear them: setup writes on and the values not locked.
  const settable = f.writesEnabled && !f.lock.locked
  if (settable && !s.books_start_date && !ledgerStart) blocking.push("books_start_not_set")
  if (settable && !fyStart) blocking.push("financial_year_not_set")
  if (vat.registered && !vatWindowOf(f.tenant).effective_from) blocking.push("vat_effective_from_missing")
  if (f.opening.total > 0 && !f.opening.balanced) blocking.push("opening_balances_unbalanced")
  // Balanced in Core is a property of the Core record only: a line that is not `sent` is not in the ledger.
  if (f.opening.total > 0 && f.opening.sent < f.opening.total) blocking.push("opening_balances_not_in_ledger")
  const migration = f.erpMigration ?? "not_ready"
  if (migration !== "ready") blocking.push("erp_migration_not_ready")
  return {
    books_start: {
      requested: s.books_start_date,
      effective: effectiveStart,
      source: ledgerStart ? ("ledger" as const) : s.books_start_date ? ("requested" as const) : ("not_set" as const),
      applied_to_ledger: !!ledgerStart && !!s.books_start_date && ledgerStart === s.books_start_date,
    },
    financial_year: { start: fyStart, effective_start: fyStart ?? "01-01", source: fyStart ? ("business" as const) : ("default" as const), current_start: fy.start, current_end: fy.end },
    base_currency: currency,
    timezone: tz,
    vat: { registered: vat.registered, number_captured: !!VAT_NUMBER_RE.test(vatNumber) },
    opening_balances: { state: f.opening.state, total: f.opening.total, captured: f.opening.captured, held: f.opening.held, sent: f.opening.sent, balanced: f.opening.total === 0 ? null : f.opening.balanced, by_kind: f.opening.by_kind, held_reasons: f.opening.held_reasons, truncated: f.opening.truncated, expected_as_of: openingAsOfFor(booksStartDateOf(f.tenant, f.ledger.books_start_at ? { books_start_at: f.ledger.books_start_at } : null)), lock: f.openingLock ?? { locked: false, reason: null } },
    erp_migration: { state: migration },
    erp_provisioning: { state: f.ledger.state ?? "none" },
    settings_lock: { locked: f.lock.locked, reason: f.lock.reason },
    writes_enabled: f.writesEnabled,
    blocking_reasons: blocking.map((code) => ({ code, label: READINESS_BLOCKERS[code] })),
    complete: blocking.length === 0,
    beta: true as const,
  }
}

/** Loads the facts (tenant-scoped queries) and builds the readiness. `status` is the already computed setup status. */
export async function accountingReadiness(c: any, tenantId: string, status: Pick<SetupStatus, "state" | "missing">, env: NodeJS.ProcessEnv = process.env): Promise<Readiness> {
  const [tenant] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 })
  const row = await erpBusinessOf(c, tenantId)
  const [lock, page, openingLock] = await Promise.all([setupLockOf(c, tenantId, row), listOpeningPage(c, tenantId), openingLockOf(c, tenantId, row)])
  const lines = await syncOpeningFromOutbox(c, tenantId, page.rows)
  return buildReadiness({ tenant: tenant ?? {}, setup: status, ledger: { state: row?.state ?? null, books_start_at: row?.books_start_at ?? null }, lock, opening: summariseOpening(lines, page.truncated), openingLock, erpMigration: erpMigrationStateOf(env), writesEnabled: accountingSetupWritesEnabled(env) })
}
