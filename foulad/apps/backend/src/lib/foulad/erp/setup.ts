import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { erpBusinessOf } from "./business"
import { buildProfile } from "./events"
import { profileInputOf } from "./master"
import { getPolicy } from "../onboarding/policy"
import { erpAutoProvisionEnabled, erpEligible, erpSyncEnabled, isErpTestBusiness, type ErpIneligibleReason } from "./outbox"

/**
 * Accounting setup status for the merchant (capability accounting.setup_status, GET accounting/setup). Accounting is set up
 * automatically in the background; this is what the Sedra app shows so the merchant is never left guessing:
 *
 *   not_eligible         - this business cannot have a ledger (reason: not_in_plan | not_bahrain | paused | not_available)
 *   waiting_for_details  - eligible, but a detail the ledger needs is missing: `missing` names each one in the merchant's
 *                          words with where to fix it. The next check (every 15 minutes, at once after the merchant saves a
 *                          missing detail) picks it up; nothing else is needed.
 *   setting_up           - being created in the background; nothing is needed from the merchant
 *   ready                - books are running; `books_start_at` is the date the books begin (earlier sales are not imported)
 *   failed               - setting up did not finish; retryable with accounting.retry_failed (a manager's approval)
 *   suspended            - paused by the platform
 *
 * No ERP identifier, host, step name, document name or secret is ever returned: the merchant sees states, dates, counts and
 * their own missing details. Read-only; tenant-scoped by the id in every query.
 */
export type SetupState = "not_eligible" | "waiting_for_details" | "setting_up" | "ready" | "failed" | "suspended"
export type SetupReason = "not_in_plan" | "not_bahrain" | "paused" | "not_available"
export type Localized = { en: string; ar: string }

export type MissingDetail = {
  /** Stable merchant-side key (not an internal field code). */
  field: "legal_name" | "cr_number" | "business_address" | "branch_location" | "vat_number"
  label: Localized
  hint: Localized
  fix: { capability: string | null; app_route: string | null; input?: Record<string, string>; people_only?: boolean }
}

/** The ERP profile field codes (events.ts buildProfile `missing`) in the merchant's words, with where to fix each. */
const GUIDE: Record<string, MissingDetail> = {
  "names.legal_en": {
    field: "legal_name",
    label: { en: "Legal business name", ar: "الاسم القانوني للمنشأة" },
    hint: { en: "Enter your business name as it appears on your commercial registration.", ar: "أدخل اسم المنشأة كما يظهر في سجلك التجاري." },
    fix: { capability: "business.profile.update", app_route: "profile", input: { legal_name: "{ en, ar }" } },
  },
  cr_number: {
    field: "cr_number",
    label: { en: "Commercial registration (CR) number", ar: "رقم السجل التجاري" },
    hint: { en: "Enter your CR number in your business profile, or complete business verification: a verified registration is used automatically.", ar: "أدخل رقم السجل التجاري في ملف منشأتك، أو أكمل التحقق من المنشأة: يُستخدم السجل الموثّق تلقائيًا." },
    fix: { capability: "business.profile.update", app_route: "profile", input: { cr_number: "text" } },
  },
  "address.line1": {
    field: "business_address",
    label: { en: "Business address", ar: "عنوان المنشأة" },
    hint: { en: "Enter your registered address in your business profile, or set the full address of a branch (building, road and block).", ar: "أدخل عنوانك المسجّل في ملف منشأتك، أو حدّد العنوان الكامل لأحد الفروع (المبنى والطريق والمجمّع)." },
    fix: { capability: "business.profile.update", app_route: "profile", input: { registered_address: "{ en, ar }" } },
  },
  "address.city": {
    field: "branch_location",
    label: { en: "Branch address with block, road and building", ar: "عنوان الفرع (المجمّع والطريق والمبنى)" },
    hint: { en: "Set the address of one branch with its block, road and building. Sedra works out the area and city from the block for you.", ar: "حدّد عنوان أحد الفروع مع المجمّع والطريق والمبنى. تستخرج سيدرا المنطقة والمدينة من رقم المجمّع تلقائيًا." },
    fix: { capability: "locations.address.set", app_route: null, input: { location_id: "branch id", address: "block, road, building" } },
  },
  "vat.number": {
    field: "vat_number",
    label: { en: "VAT account number", ar: "رقم حساب ضريبة القيمة المضافة" },
    hint: { en: "Enter the 15-digit VAT account number from your NBR registration in your VAT settings.", ar: "أدخل رقم حساب ضريبة القيمة المضافة المكوّن من 15 رقمًا من تسجيلك لدى الجهاز الوطني للإيرادات في إعدادات الضريبة." },
    fix: { capability: null, app_route: "vat", people_only: true },
  },
}

/** Maps the profile codes of buildProfile to merchant details, once each, in a stable order. Unknown codes are dropped (never leaked). */
export function missingDetails(codes: string[]): MissingDetail[] {
  const out: MissingDetail[] = []
  for (const code of codes) {
    const g = GUIDE[code]
    if (g && !out.some((x) => x.field === g.field)) out.push(g)
  }
  return out
}

const TEXT: Record<string, { title: Localized; message: Localized }> = {
  not_in_plan: { title: { en: "Accounting is not in your plan", ar: "المحاسبة غير مشمولة في باقتك" }, message: { en: "Accounting is not part of your current plan. Upgrade your plan and Sedra sets it up automatically.", ar: "المحاسبة غير مشمولة في باقتك الحالية. قم بترقية باقتك وستُعدّها سيدرا تلقائيًا." } },
  not_bahrain: { title: { en: "Accounting is not available for this business", ar: "المحاسبة غير متاحة لهذه المنشأة" }, message: { en: "Accounting is available for businesses registered in Bahrain that trade in Bahraini dinars.", ar: "المحاسبة متاحة للمنشآت المسجّلة في البحرين التي تتعامل بالدينار البحريني." } },
  paused: { title: { en: "Accounting setup is paused", ar: "إعداد المحاسبة متوقف مؤقتًا" }, message: { en: "Setting up new accounting is paused for now. Nothing is needed from you; it starts automatically when it resumes.", ar: "إعداد المحاسبة الجديدة متوقف مؤقتًا. لا يلزمك أي إجراء، وسيبدأ تلقائيًا عند الاستئناف." } },
  not_available: { title: { en: "Accounting is not available for this business", ar: "المحاسبة غير متاحة لهذه المنشأة" }, message: { en: "Accounting is not available for this business.", ar: "المحاسبة غير متاحة لهذه المنشأة." } },
  waiting_for_details: { title: { en: "We need a few details", ar: "نحتاج إلى بعض البيانات" }, message: { en: "Add the details below and your accounting is set up automatically within minutes. You do not need to do anything else.", ar: "أضف البيانات أدناه وسيتم إعداد محاسبتك تلقائيًا خلال دقائق. لا يلزمك أي إجراء آخر." } },
  setting_up: { title: { en: "Setting up your accounting", ar: "جارٍ إعداد محاسبتك" }, message: { en: "Your accounting is being set up in the background. Nothing is needed from you.", ar: "يجري إعداد محاسبتك في الخلفية. لا يلزمك أي إجراء." } },
  // No ledger exists yet (lazy provisioning): nothing is running, so the text must not say it is (accounting.sync_status reads "none").
  awaiting_first_sale: { title: { en: "Accounting starts with your first sale", ar: "تبدأ المحاسبة مع أول عملية بيع" }, message: { en: "Your accounting is set up automatically with your first sale or payment. Nothing is needed from you.", ar: "تُعدّ محاسبتك تلقائيًا مع أول عملية بيع أو دفعة. لا يلزمك أي إجراء." } },
  waiting_for_details_no_ledger: { title: { en: "We need a few details", ar: "نحتاج إلى بعض البيانات" }, message: { en: "Add the details below. Your accounting is then set up automatically with your first sale or payment.", ar: "أضف البيانات أدناه. ستُعدّ محاسبتك بعدها تلقائيًا مع أول عملية بيع أو دفعة." } },
  ready: { title: { en: "Your accounting is ready", ar: "محاسبتك جاهزة" }, message: { en: "Your sales, payments and refunds are recorded in your books automatically.", ar: "تُسجَّل مبيعاتك ومدفوعاتك ومبالغك المستردة في دفاترك تلقائيًا." } },
  failed: { title: { en: "Setting up accounting did not finish", ar: "لم يكتمل إعداد المحاسبة" }, message: { en: "Setting up your accounting did not finish. Ask Sedra to try again; a manager approves the retry.", ar: "لم يكتمل إعداد محاسبتك. اطلب من سيدرا المحاولة مجددًا؛ يوافق المدير على إعادة المحاولة." } },
  suspended: { title: { en: "Your accounting is paused", ar: "محاسبتك متوقفة مؤقتًا" }, message: { en: "Your accounting is paused. Contact Sedra support.", ar: "محاسبتك متوقفة مؤقتًا. تواصل مع دعم سيدرا." } },
}

const BOOKS_NOTE: Localized = {
  en: "Your books start on this date. Sales made before it are not imported into the ledger; their later payments and refunds are not posted either, and are counted as skipped.",
  ar: "تبدأ دفاترك من هذا التاريخ. المبيعات التي تمت قبله لا تُستورد إلى دفتر الأستاذ، ولا تُرحَّل مدفوعاتها ومبالغها المستردة اللاحقة، وتُحتسب كمتجاوَزة.",
}

const PROGRESS: Record<string, number> = { requested: 10, db_ready: 40, registered: 60, configured: 80, active: 95 }

const REASONS: Partial<Record<ErpIneligibleReason, SetupReason>> = {
  not_in_plan: "not_in_plan", not_bahrain: "not_bahrain", disabled: "paused", auto_provision_disabled: "paused", not_live_business: "not_available", unknown_tenant: "not_available",
}

export type SetupInput = {
  enabled: boolean
  row: { state: string; erp_step?: string | null; requested_at?: any; state_changed_at?: any; books_start_at?: any } | null
  ineligible: ErpIneligibleReason | null
  /** Profile codes (buildProfile) still missing; null when not computed (ready ledger). */
  missing: string[] | null
  skippedPreLedger: number
  /** Of those, money that moved after the books started (refund or chargeback of an earlier order), not yet posted. */
  reconciliationRequired?: number
  /** A queued request (never started at ERP) while new ledger starts are paused by the platform switch. */
  startsPaused?: boolean
}

export type SetupStatus = {
  state: SetupState
  eligible: boolean
  ready: boolean
  reason: SetupReason | null
  title: Localized
  message: Localized
  /** Details the merchant must complete (only while waiting_for_details). */
  missing: MissingDetail[]
  /** 0 to 100 while setting up, else null. */
  progress: number | null
  requested_at: string | null
  ready_at: string | null
  /** The date the books begin; earlier sales are not imported. Null until a ledger is requested. */
  books_start_at: string | null
  books_note: Localized | null
  /** Money events of orders placed before the books started: skipped by design, not failures. */
  skipped_pre_ledger: number
  /** Refunds or chargebacks paid out after the books started for orders placed before them: kept, not yet in the ledger. */
  reconciliation_required: number
  retry: { capability: "accounting.retry_failed"; needs_approval: true } | null
}

const iso = (d: any) => (d ? new Date(d).toISOString() : null)

/** Pure: the merchant-facing state from the facts. */
export function buildSetupStatus(i: SetupInput): SetupStatus {
  const row = i.row
  const books = row ? iso(row.books_start_at ?? row.requested_at) : null
  const base = { requested_at: row ? iso(row.requested_at) : null, books_start_at: books, books_note: books ? BOOKS_NOTE : null, skipped_pre_ledger: i.skippedPreLedger, reconciliation_required: i.reconciliationRequired ?? 0, missing: [] as MissingDetail[], progress: null as number | null, ready_at: null as string | null, retry: null as SetupStatus["retry"] }
  const make = (state: SetupState, key: string, extra: Partial<SetupStatus> = {}): SetupStatus => ({ state, eligible: state !== "not_eligible", ready: state === "ready", reason: null, ...TEXT[key], ...base, ...extra })
  if (row) {
    switch (row.state) {
      case "ready": return make("ready", "ready", { ready_at: iso(row.state_changed_at) })
      case "failed": return make("failed", "failed", { retry: { capability: "accounting.retry_failed", needs_approval: true } })
      case "suspended": return make("suspended", "suspended")
      default: break
    }
  } else if (i.ineligible || !i.enabled) {
    const reason = REASONS[i.ineligible ?? "disabled"] ?? "not_available"
    return make("not_eligible", reason, { reason, eligible: false })
  }
  // Queued but never started while new starts are paused: still eligible, nothing for the merchant to do.
  if (row && row.state === "requested" && i.startsPaused) return make("setting_up", "paused", { reason: "paused", progress: 5 })
  const missing = missingDetails(i.missing ?? [])
  if (missing.length && (!row || row.state === "requested")) return make("waiting_for_details", row ? "waiting_for_details" : "waiting_for_details_no_ledger", { missing })
  return make("setting_up", row ? "setting_up" : "awaiting_first_sale", { progress: row?.state === "provisioning" ? PROGRESS[String(row.erp_step ?? "requested")] ?? 10 : 5 })
}

/** accounting.setup_status for one business. */
export async function erpSetupStatus(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env): Promise<SetupStatus> {
  const enabled = erpSyncEnabled(env)
  const row = await erpBusinessOf(c, tenantId)
  let ineligible: ErpIneligibleReason | null = null
  let tenant: any = null
  if (enabled) {
    const gate = await erpEligible(c, tenantId, env)
    if (gate.ok) tenant = gate.tenant
    else if (!row) ineligible = gate.reason
  }
  let missing: string[] | null = null
  // What is missing is computed live from the same sources the provisioning uses (never stored text), so a detail the merchant
  // has just saved disappears at once. Not needed for a ledger that is ready, failed or suspended.
  if (enabled && !ineligible && (!row || row.state === "requested" || row.state === "provisioning")) {
    const built = buildProfile(await profileInputOf(c, tenantId, tenant), 1)
    missing = built.ok ? [] : built.missing
  }
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select count(*)::int as n, (count(*) filter (where last_error_reason = 'reconciliation_required'))::int as r from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status = 'skipped'`, [tenantId])
  const startsPaused = !!row && row.state === "requested" && !row.provision_started_at && (!erpAutoProvisionEnabled(env) || (await getPolicy(c)).accounting_provisioning_paused) && !!tenant && !isErpTestBusiness(tenant)
  return buildSetupStatus({ enabled, row, ineligible, missing, skippedPreLedger: rows[0]?.n ?? 0, reconciliationRequired: rows[0]?.r ?? 0, startsPaused })
}

/**
 * The merchant has just saved something the ledger's profile uses (business profile, verified identity, VAT registration, a
 * branch address) or its plan changed: the waiting ledger is checked at once instead of at the next 15 minute check. A business
 * without a ledger gets none from this (lazy provisioning). Best effort and silent: it never fails the merchant's save.
 */
export async function onMerchantDetailsChanged(c: any, tenantId: string, trigger: "profile_updated" | "plan_changed" = "profile_updated", env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    if (!erpSyncEnabled(env)) return
    // Lazy provisioning: a save or a plan change never creates a ledger; only the first financial fact does.
    const row = await erpBusinessOf(c, tenantId)
    if (!row) return
    if (row.state === "requested" && row.provision_next_at && String(row.last_error_reason ?? "").startsWith("profile_incomplete")) {
      await c.resolve(ERP_MODULE).updateErpBusinesses({ id: row.id, provision_next_at: null })
    }
    // The merchant's open "details needed" item is resolved as soon as the details are complete.
    await require("./notice").syncSetupNotice(c, tenantId, env)
  } catch {
    /* a save never fails because of accounting */
  }
}
