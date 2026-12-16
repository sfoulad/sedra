import { ContainerRegistrationKeys, MathBN, Modules, generateEntityId } from "@medusajs/framework/utils"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { decimalsOf, storeAttachment } from "./offline-payments"
import { hasAtMostDecimals } from "./money-precision"
import { normalizeVatNumber, vatStatusOn } from "./vat"
import { parseMoney } from "./finance/money"
import { bucketOf, type Interval } from "./reporting"
import { isTestBusiness } from "./test-business"
import { hasRole, vendorScopeIn, type Actor } from "./authz"
import { attachErpSync, erpCorrections, afterExpenseCreated, afterExpenseDeleted, afterExpenseUpdated, beforeExpenseDeleted, beforeExpenseUpdated } from "./erp/expense-emit"

/**
 * Merchant expenses: what a business spends (inventory purchases, rent, salaries, utilities, ...), so finance reports
 * can show profit before tax next to sales. Merchant money, never Sedra revenue.
 *
 * - Always in the business currency (tenant.default_currency_code), with that currency's decimals (BHD 3).
 * - `date` is a calendar date (YYYY-MM-DD) in the business timezone. An expense counts in a report period when the
 *   start of its date (business timezone) falls in the period (from inclusive, to exclusive).
 * - Edits bump `revision` (optional `if_revision` check) and every change is written to the expense history with
 *   field-by-field from/to values; deletion is soft and keeps the history.
 * - A marketplace vendor seat sees and records only its own expenses (vendor_id from the seat); the business's own
 *   expenses have no vendor_id. Reports for the business use only the business's own expenses.
 * - Amounts are summed exactly (numeric in SQL, MathBN in code) and never across currencies.
 */
type C = any
const svc = (c: C) => c.resolve(MERCHANT_PAYMENTS_MODULE)
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const EXPENSE_CATEGORIES = {
  inventory_purchase: { en: "Inventory purchases", ar: "مشتريات المخزون" },
  rent: { en: "Rent", ar: "الإيجار" },
  salaries: { en: "Salaries", ar: "الرواتب" },
  utilities: { en: "Utilities", ar: "الخدمات (كهرباء وماء واتصالات)" },
  marketing: { en: "Marketing", ar: "التسويق" },
  delivery: { en: "Delivery", ar: "التوصيل" },
  fees: { en: "Fees", ar: "الرسوم" },
  equipment: { en: "Equipment", ar: "المعدات" },
  other: { en: "Other", ar: "أخرى" },
} as const
export type ExpenseCategory = keyof typeof EXPENSE_CATEGORIES
export const EXPENSE_CATEGORY_IDS = Object.keys(EXPENSE_CATEGORIES) as ExpenseCategory[]

export const EXPENSE_PAYMENT_METHODS = {
  cash: { en: "Cash", ar: "نقداً" },
  bank_transfer: { en: "Bank transfer", ar: "تحويل بنكي" },
  card: { en: "Card", ar: "بطاقة" },
  other: { en: "Other", ar: "أخرى" },
} as const
export type ExpensePaymentMethod = keyof typeof EXPENSE_PAYMENT_METHODS
export const EXPENSE_PAYMENT_METHOD_IDS = Object.keys(EXPENSE_PAYMENT_METHODS) as ExpensePaymentMethod[]

/** Fields an edit may change (and that the history records). */
const EDITABLE = ["date", "amount", "category", "description", "supplier", "payment_method", "vat_amount", "supplier_vat_number", "document_number"] as const

/* ---------------------------------------------------------------- dates and money */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** Calendar date (YYYY-MM-DD) of an instant in a timezone. */
export function localDate(d: Date, tz: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
}
export function addDays(date: string, n: number) {
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}
export function isValidDate(s: string) {
  if (!DATE_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !isNaN(+d) && d.toISOString().slice(0, 10) === s
}
/**
 * The expense dates whose start (in `tz`) falls in [from, to): first and last date, both inclusive. Matches the
 * reports' "from inclusive, to exclusive" instants.
 */
export function datesInPeriod(from: Date, to: Date, tz: string) {
  return { first: addDays(localDate(new Date(+from - 1), tz), 1), last: localDate(new Date(+to - 1), tz) }
}
/** Report bucket of an expense date (same labels as the sales series: day, Monday weeks, month, quarter, year). */
export const bucketOfDate = (date: string, interval: Interval) => bucketOf(new Date(`${date}T12:00:00Z`), interval, "UTC")

/** Largest amount accepted in one expense (same ceiling as the capability schema). */
const MAX_AMOUNT = "100000000"

/**
 * Throws unless the amount is positive and has at most the currency's decimals (BHD 3, USD 2). Accepts a JSON number
 * (unchanged behaviour) or a decimal string ("12.345", parsed exactly by finance/money.ts); never rounds either.
 */
export function assertExpenseAmount(amount: number | string, cur: string) {
  const d = decimalsOf(cur)
  if (typeof amount === "string") return parseMoney(amount, { decimals: d, max: MAX_AMOUNT })
  if (!(amount > 0) || !Number.isFinite(amount)) throw new FouladError("invalid_input", "The amount must be more than zero", { reason: "invalid_amount" })
  if (!hasAtMostDecimals(amount, d)) {
    throw new FouladError("invalid_input", `At most ${d} decimals for ${cur.toUpperCase()}`, { reason: "too_many_decimals", decimals: d },
      { en: `Use at most ${d} decimals for ${cur.toUpperCase()}`, ar: `استخدم ${d} منازل عشرية كحد أقصى لعملة ${cur.toUpperCase()}` })
  }
  return amount.toFixed(d)
}
/**
 * Input VAT of an expense (finance S0). `vat_amount` is the part of `amount` (the gross paid) that is VAT: more than zero,
 * LESS than `amount`, at most the currency's decimals, and only for a VAT-registered business. Returns the fixed string.
 */
export function assertVatAmount(vat: number | string, gross: string, cur: string, registered: boolean) {
  if (!registered) {
    throw new FouladError("invalid_input", "VAT can be recorded only for a VAT-registered business", { reason: "vat_not_registered" },
      { en: "VAT can be recorded only after the business records its VAT registration", ar: "لا يمكن تسجيل ضريبة القيمة المضافة إلا بعد تسجيل النشاط في الضريبة" })
  }
  const d = decimalsOf(cur)
  if (typeof vat === "string") vat = parseMoney(vat, { decimals: d, max: MAX_AMOUNT }) // decimal string: exact, never rounded
  else if (!(vat > 0) || !Number.isFinite(vat) || !hasAtMostDecimals(vat, d)) {
    throw new FouladError("invalid_input", `The VAT amount must be more than zero with at most ${d} decimals`, { reason: !hasAtMostDecimals(vat, d) ? "too_many_decimals" : "invalid_vat_amount", decimals: d },
      { en: `The VAT amount must be more than zero with at most ${d} decimals`, ar: `يجب أن تكون الضريبة أكبر من صفر وبحد أقصى ${d} منازل عشرية` })
  }
  const fixed = typeof vat === "string" ? vat : vat.toFixed(d)
  if (!MathBN.lt(fixed, gross)) {
    throw new FouladError("invalid_input", "The VAT amount must be less than the expense amount", { reason: "invalid_vat_amount" },
      { en: "The VAT amount must be less than the expense amount (the amount includes VAT)", ar: "يجب أن تكون الضريبة أقل من مبلغ المصروف (المبلغ شامل الضريبة)" })
  }
  return fixed
}
/**
 * Input VAT is judged by the business's VAT registration ON the expense date, not by today's state: an expense dated
 * before the registration took effect (or after it ended) cannot carry VAT. `vat_not_registered` when the business
 * never recorded a registration; `vat_not_registered_on_date` (with the date and the registration's effective dates)
 * when it did, but not for this date.
 */
export function assertVatEligibleOn(t: any, date: string) {
  const st = vatStatusOn(t, date)
  if (st.registered) return
  if (st.reason === "never_registered") {
    throw new FouladError("invalid_input", "VAT can be recorded only for a VAT-registered business", { reason: "vat_not_registered" },
      { en: "VAT can be recorded only after the business records its VAT registration", ar: "لا يمكن تسجيل ضريبة القيمة المضافة إلا بعد تسجيل النشاط في الضريبة" })
  }
  if (st.reason === "effective_from_unknown") {
    throw new FouladError("invalid_input", "Record the date the VAT registration took effect before recording VAT on expenses",
      { reason: "vat_effective_from_required", expense_date: date, effective_from: null, effective_to: st.effective_to, registration_state: st.reason },
      { en: "Add the date your VAT registration took effect (in VAT settings) before recording VAT on an expense. Sedra does not assume a date.",
        ar: "أضف تاريخ سريان تسجيلك في ضريبة القيمة المضافة (في إعدادات الضريبة) قبل تسجيل الضريبة على مصروف. لا تفترض سيدرا أي تاريخ." })
  }
  const msg = st.reason === "before_effective_from"
    ? `The business was not VAT registered on ${date} (registration effective from ${st.effective_from})`
    : `The business was no longer VAT registered on ${date} (registration ended ${st.effective_to})`
  throw new FouladError("invalid_input", msg,
    { reason: "vat_not_registered_on_date", expense_date: date, effective_from: st.effective_from, effective_to: st.effective_to, registration_state: st.reason },
    { en: `VAT cannot be recorded on an expense dated ${date}: the business was not VAT registered on that date. Remove the VAT or correct the date.`,
      ar: `لا يمكن تسجيل الضريبة على مصروف بتاريخ ${date}: لم يكن النشاط مسجلاً في ضريبة القيمة المضافة في ذلك التاريخ. احذف الضريبة أو صحّح التاريخ.` })
}

export type VatTreatment = "none" | "recoverable_input_vat" | "non_recoverable_vat"
const assertRecoverableHasVat = (flag: unknown, vat: unknown) => {
  if (flag !== undefined && flag !== null && vat == null) {
    throw new FouladError("invalid_input", "vat_recoverable needs a vat_amount", { reason: "vat_recoverable_without_vat" },
      { en: "Say whether VAT is recoverable only when the expense has a VAT amount", ar: "حدّد قابلية استرداد الضريبة فقط عند وجود مبلغ ضريبة" })
  }
}
/**
 * The VAT facts of an expense, from decimal strings: `net_amount` = amount - VAT (the amount without VAT);
 * `cost_amount` = what counts as an expense in profit: amount minus RECOVERABLE VAT (recoverable input VAT is
 * reclaimed from the tax authority, so it is not a cost; non-recoverable VAT is part of the cost).
 */
export function vatFacts(amount: string, vat: string | null, recoverable: boolean | null | undefined, cur: string) {
  const rec = vat == null ? null : recoverable !== false
  return {
    vat_amount: vat, vat_recoverable: rec,
    vat_treatment: (vat == null ? "none" : rec ? "recoverable_input_vat" : "non_recoverable_vat") as VatTreatment,
    net_amount: money(MathBN.sub(amount, vat ?? 0), cur),
    cost_amount: money(MathBN.sub(amount, rec ? vat! : 0), cur),
  }
}
const textOrNull = (v: string | null | undefined, max: number) => {
  const t = v?.trim()
  if (!t) return null
  if (t.length > max) throw new FouladError("invalid_input", `At most ${max} characters`, { reason: "too_long" })
  return t
}

/** Decimal string with the currency's decimals: the same table (decimalsOf) validates input and formats output. */
export const money = (v: any, cur: string) => MathBN.convert(v ?? 0).toFixed(decimalsOf(cur))

/* ---------------------------------------------------------------- business context */

const settingsOf = (t: any) => (typeof t?.settings === "string" ? JSON.parse(t.settings) : t?.settings) ?? {}
async function tenantOf(c: C, tenantId: string) {
  return c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
}
export const businessCurrency = (t: any) => String(t.default_currency_code ?? "bhd").toLowerCase()
export const businessTimezone = (t: any) => String(t.timezone ?? "Asia/Bahrain")

function assertDate(date: string, tz: string) {
  if (!isValidDate(date)) throw new FouladError("invalid_input", "date must be a calendar date (YYYY-MM-DD)", { reason: "invalid_date" })
  if (date < "2000-01-01") throw new FouladError("invalid_input", "date is too far in the past", { reason: "invalid_date" })
  if (date > localDate(new Date(), tz)) {
    throw new FouladError("invalid_input", "An expense cannot be dated in the future", { reason: "expense_date_in_future" },
      { en: "An expense cannot be dated in the future", ar: "لا يمكن تسجيل مصروف بتاريخ مستقبلي" })
  }
}
function assertCurrency(given: string | undefined | null, cur: string) {
  if (given && given.toLowerCase() !== cur) {
    throw new FouladError("invalid_input", `Expenses are recorded in the business currency (${cur.toUpperCase()})`, { reason: "currency_mismatch", currency_code: cur },
      { en: `Expenses are recorded in the business currency (${cur.toUpperCase()})`, ar: `تُسجَّل المصروفات بعملة النشاط (${cur.toUpperCase()})` })
  }
}

/** Expenses owned by another record (for example a supplier bill) change only through it. */
function assertManual(r: any) {
  if (r.source && r.source !== "manual") {
    throw new FouladError("conflict", "This expense is managed by its source record and cannot be changed here", { reason: "managed_by_source", source: r.source, source_id: r.source_id ?? null },
      { en: "This expense was created from another record (for example a supplier bill). Change it there", ar: "أُنشئ هذا المصروف من سجل آخر (مثل فاتورة مورد). عدّله من هناك" })
  }
}

async function actorName(c: C, actor: any) {
  if (actor.type !== "user") return actor.name ?? null
  const [u] = await c.resolve(Modules.USER).listUsers({ id: actor.id }, { take: 1 }).catch(() => [])
  return [u?.first_name, u?.last_name].filter(Boolean).join(" ") || u?.email || null
}

/* ---------------------------------------------------------------- views */

export function expenseView(r: any) {
  const cur = r.currency_code
  return {
    id: r.id, date: r.expense_date, amount: money(r.raw_amount?.value ?? r.amount, cur), currency_code: cur,
    category: r.category, category_label: (EXPENSE_CATEGORIES as any)[r.category] ?? null,
    // Additive (finance S0): input VAT. `amount` stays the gross paid; net_amount = amount - vat_amount (= amount without VAT).
    ...(() => {
      const gross = money(r.raw_amount?.value ?? r.amount, cur)
      const vat = r.vat_amount == null && r.raw_vat_amount == null ? null : money(r.raw_vat_amount?.value ?? r.vat_amount, cur)
      // Additive: vat_recoverable (null without VAT), vat_treatment and cost_amount (amount minus recoverable VAT: what profit counts).
      return vatFacts(gross, vat, r.vat_recoverable, cur)
    })(),
    supplier_vat_number: r.supplier_vat_number ?? null, document_number: r.document_number ?? null, source: r.source ?? "manual",
    description: r.description ?? null, supplier: r.supplier ?? null,
    payment_method: r.payment_method, payment_method_label: (EXPENSE_PAYMENT_METHODS as any)[r.payment_method] ?? null,
    has_attachment: !!r.attachment_id, revision: r.revision, vendor_id: r.vendor_id ?? null,
    created_by: { id: r.created_by, name: r.created_by_name ?? null }, created_at: r.created_at,
    updated_by: r.updated_by ?? null, updated_at: r.updated_at,
    deleted: r.deleted_at ? { at: r.deleted_at, by: r.deleted_by ?? null, reason: r.delete_reason ?? null } : null,
    is_sedra_revenue: false,
  }
}
const eventView = (e: any) => ({ id: e.id, kind: e.kind, revision: e.revision, actor: e.actor, actor_name: e.actor_name ?? null, channel: e.channel ?? null, approval_id: e.approval_id ?? null, changes: e.changes ?? null, reason: e.reason ?? null, at: e.created_at })

/** The expense, scoped to the business and the caller's vendor seat; same not_found for other tenants and seats. */
async function scoped(ctx: any, id: string, opts: { withDeleted?: boolean } = {}) {
  const [r] = await svc(ctx.container).listExpenses({ id, tenant_id: ctx.tenantId, vendor_id: ctx.vendorId ?? null }, { take: 1, ...(opts.withDeleted ? { withDeleted: true } : {}) })
  if (!r) throw new FouladError("not_found", "Expense not found in this business")
  return r
}

/** History row written inside the caller's transaction (same columns as the ExpenseEvent model). */
async function eventSql(trx: any, ctx: any, expenseId: string, kind: string, extra: { changes?: any; reason?: string | null; revision: number; name?: string | null }) {
  await trx.raw(
    `insert into foulad_expense_event (id, tenant_id, expense_id, kind, actor, actor_name, channel, approval_id, revision, changes, reason) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?)`,
    [generateEntityId(undefined, "expev"), ctx.tenantId, expenseId, kind, `${ctx.actor.type}:${ctx.actor.id}`, extra.name ?? null, ctx.channel ?? null,
      ctx.approvedExecution?.approvalId ?? null, extra.revision, extra.changes ? JSON.stringify(extra.changes) : null, extra.reason ?? null])
}

/**
 * Write responses: people who may read expenses (manager and above) get the full expense; a person who holds only the
 * expenses.record permission (for example an operator it was granted to) gets { id, revision } and the flags, so
 * recording does not become a way to read expense data.
 */
export function writeResult(ctx: any, out: { expense: any } & Record<string, any>) {
  if (hasRole(ctx.actor, ctx.tenantId, "manager")) return out
  return { ...out, expense: { id: out.expense.id, revision: out.expense.revision } }
}

async function event(ctx: any, r: any, kind: string, extra: { changes?: any; reason?: string | null; revision: number; name?: string | null }) {
  await svc(ctx.container).createExpenseEvents({
    tenant_id: ctx.tenantId, expense_id: r.id, kind, actor: `${ctx.actor.type}:${ctx.actor.id}`, actor_name: extra.name ?? null,
    channel: ctx.channel ?? null, approval_id: ctx.approvedExecution?.approvalId ?? null, revision: extra.revision, changes: extra.changes ?? null, reason: extra.reason ?? null,
  })
}

/* ---------------------------------------------------------------- writes */

/** Who and which business an ERP expense event is for (erp/expense-emit.ts; the emitter is off by default). */
const erpCtx = (ctx: any) => ({ tenantId: ctx.tenantId, actor: ctx.actor, correlationId: ctx.requestId ?? null })

export type ExpenseInput = {
  /** A JSON number or a decimal string ("12.345"); either way at most the currency's decimals. */
  date: string; amount: number | string; currency_code?: string; category: ExpenseCategory; description?: string | null; supplier?: string | null
  payment_method: ExpensePaymentMethod; attachment?: { data_base64: string; filename?: string } | null
  /** VAT included in `amount` (registered businesses only; null clears it on update). */
  vat_amount?: number | string | null; supplier_vat_number?: string | null; document_number?: string | null
  /** Whether the VAT is recoverable input VAT (default true); only with vat_amount. */
  vat_recoverable?: boolean
}

/** Preview for dry runs and approval requests (nothing is written). */
export async function previewExpense(ctx: any, i: Partial<ExpenseInput>) {
  const t = await tenantOf(ctx.container, ctx.tenantId)
  const cur = businessCurrency(t)
  assertCurrency(i.currency_code, cur)
  if (i.date !== undefined) assertDate(i.date, businessTimezone(t))
  const amount = i.amount !== undefined ? assertExpenseAmount(i.amount, cur) : undefined
  assertRecoverableHasVat(i.vat_recoverable, i.vat_amount)
  if (i.vat_amount != null && i.date !== undefined) assertVatEligibleOn(t, i.date)
  const vat = i.vat_amount != null && amount !== undefined ? assertVatAmount(i.vat_amount, amount, cur, true) : undefined
  const facts = vat !== undefined && amount !== undefined ? (({ net_amount, cost_amount, vat_recoverable, vat_treatment }) => ({ net_amount, cost_amount, vat_recoverable, vat_treatment }))(vatFacts(amount, vat, i.vat_recoverable, cur)) : {}
  const supplierVat = normalizeVatNumber(i.supplier_vat_number)
  return { will_record: { date: i.date, amount, vat_amount: vat, ...facts, supplier_vat_number: supplierVat ?? undefined, document_number: i.document_number?.trim() || undefined, currency_code: cur, category: i.category, payment_method: i.payment_method, supplier: i.supplier ?? undefined, description: i.description ?? undefined, attachment: i.attachment ? true : undefined } }
}

export async function createExpense(ctx: any, i: ExpenseInput) {
  const c = ctx.container
  const key = ctx.idempotencyKey ?? null
  if (key) {
    const [prev] = await svc(c).listExpenses({ tenant_id: ctx.tenantId, created_by: ctx.actor.id, idempotency_key: key }, { take: 1, withDeleted: true })
    if (prev) {
      await afterExpenseCreated(c, erpCtx(ctx), prev) // heals an enqueue that failed after the first commit; the event id is deterministic. A no-op while the emitter is off.
      return { expense: expenseView(prev), replayed: true }
    }
  }
  const t = await tenantOf(c, ctx.tenantId)
  const cur = businessCurrency(t)
  assertCurrency(i.currency_code, cur)
  assertDate(i.date, businessTimezone(t))
  const amount = assertExpenseAmount(i.amount, cur)
  assertRecoverableHasVat(i.vat_recoverable, i.vat_amount)
  if (i.vat_amount != null) assertVatEligibleOn(t, i.date)
  const vat = i.vat_amount != null ? assertVatAmount(i.vat_amount, amount, cur, true) : null
  const supplierVat = normalizeVatNumber(i.supplier_vat_number)
  const docNo = textOrNull(i.document_number, 60)
  const att = i.attachment ? await storeAttachment(c, ctx.tenantId, i.attachment, ctx.actor.id) : null
  const name = await actorName(c, ctx.actor)
  const row = await svc(c).createExpenses({
    tenant_id: ctx.tenantId, vendor_id: ctx.vendorId ?? null, expense_date: i.date, amount, currency_code: cur, category: i.category,
    description: i.description?.trim() || null, supplier: i.supplier?.trim() || null, payment_method: i.payment_method,
    attachment_id: att?.id ?? null, revision: 1, created_by: ctx.actor.id, created_by_name: name, idempotency_key: key,
    vat_amount: vat, vat_recoverable: vat === null ? true : i.vat_recoverable !== false, supplier_vat_number: supplierVat, document_number: docNo, source: "manual", source_id: null,
  })
  await event(ctx, row, "created", { revision: 1, name, changes: { date: row.expense_date, amount, category: row.category, payment_method: row.payment_method, supplier: row.supplier, description: row.description, attachment: !!att, ...(vat ? { vat_amount: vat, vat_recoverable: i.vat_recoverable !== false } : {}), ...(supplierVat ? { supplier_vat_number: supplierVat } : {}), ...(docNo ? { document_number: docNo } : {}) } })
  await afterExpenseCreated(c, erpCtx(ctx), row)
  return { expense: expenseView(row) }
}

type UpdatePatch = Partial<ExpenseInput> & { if_revision?: number; reason?: string | null }

/** Validates an edit and works out what it would change (nothing is written, no receipt is stored). */
async function planExpenseUpdate(ctx: any, id: string, patch: UpdatePatch) {
  const c = ctx.container
  const cur0 = await scoped(ctx, id)
  assertManual(cur0)
  const t = await tenantOf(c, ctx.tenantId)
  const cur = cur0.currency_code
  assertCurrency(patch.currency_code, cur)
  const data: any = {}
  const changes: Record<string, { from: any; to: any }> = {}
  const set = (field: string, column: string, from: any, to: any) => {
    if (to === undefined || to === from) return
    data[column] = to
    changes[field] = { from, to }
  }
  if (patch.date !== undefined) { assertDate(patch.date, businessTimezone(t)); set("date", "expense_date", cur0.expense_date, patch.date) }
  const currentAmount = money(cur0.raw_amount?.value ?? cur0.amount, cur)
  if (patch.amount !== undefined) set("amount", "amount", currentAmount, assertExpenseAmount(patch.amount, cur))
  // VAT: validated against the amount the expense will have after this edit (so a smaller amount cannot leave VAT >= amount).
  const currentVat = cur0.vat_amount == null && cur0.raw_vat_amount == null ? null : money(cur0.raw_vat_amount?.value ?? cur0.vat_amount, cur)
  const currentRecoverable = cur0.vat_recoverable !== false
  const nextAmount = "amount" in data ? data.amount : currentAmount
  const nextDate = "expense_date" in data ? data.expense_date : cur0.expense_date
  let nextVat = currentVat
  if (patch.vat_amount !== undefined) {
    if (patch.vat_amount !== null) assertVatEligibleOn(t, nextDate)
    nextVat = patch.vat_amount === null ? null : assertVatAmount(patch.vat_amount, nextAmount, cur, true)
    set("vat_amount", "vat_amount", currentVat, nextVat)
  } else if (currentVat !== null && "amount" in data) {
    assertVatAmount(currentVat, nextAmount, cur, true) // keeps VAT < amount
  }
  // The expense keeps its VAT only if the business was registered on the (possibly new) date; a registration that ended
  // or started later does not block fixing the amount of an expense whose date and VAT did not change.
  if (nextVat !== null && "expense_date" in data) assertVatEligibleOn(t, nextDate)
  assertRecoverableHasVat(patch.vat_recoverable, nextVat)
  if (patch.vat_recoverable !== undefined) set("vat_recoverable", "vat_recoverable", currentRecoverable, patch.vat_recoverable)
  else if (nextVat === null && currentVat !== null && !currentRecoverable) set("vat_recoverable", "vat_recoverable", false, true) // VAT cleared: back to the default
  if (patch.supplier_vat_number !== undefined) set("supplier_vat_number", "supplier_vat_number", cur0.supplier_vat_number ?? null, normalizeVatNumber(patch.supplier_vat_number))
  if (patch.document_number !== undefined) set("document_number", "document_number", cur0.document_number ?? null, textOrNull(patch.document_number, 60))
  set("category", "category", cur0.category, patch.category)
  set("payment_method", "payment_method", cur0.payment_method, patch.payment_method)
  if (patch.description !== undefined) set("description", "description", cur0.description ?? null, patch.description?.trim() || null)
  if (patch.supplier !== undefined) set("supplier", "supplier", cur0.supplier ?? null, patch.supplier?.trim() || null)
  const nextRecoverable = "vat_recoverable" in data ? data.vat_recoverable : currentRecoverable
  return {
    cur0, cur, data, changes,
    before: { date: cur0.expense_date, amount: currentAmount, ...vatFacts(currentAmount, currentVat, currentRecoverable, cur) },
    after: { date: nextDate, amount: nextAmount, ...vatFacts(nextAmount, nextVat, nextRecoverable, cur) },
  }
}

/**
 * Preview of a correction for dry runs and approval requests: the same validation as the edit, with the expense
 * before and after (amount, VAT amount, recoverable flag and treatment, net and cost) and each changed field, so a
 * VAT-only change is as visible as a change of the gross amount.
 */
export async function previewExpenseUpdate(ctx: any, id: string, patch: UpdatePatch) {
  const { changes, before, after } = await planExpenseUpdate(ctx, id, patch)
  const out: Record<string, any> = { ...changes }
  if (patch.attachment) out.attachment = { from: false, to: true }
  return {
    expense_id: id, before, after, changes: out,
    will_record: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, (v as any).to])),
  }
}

export async function updateExpense(ctx: any, id: string, patch: UpdatePatch) {
  const c = ctx.container
  const { cur0, data, changes } = await planExpenseUpdate(ctx, id, patch)
  if (patch.attachment) {
    const att = await storeAttachment(c, ctx.tenantId, patch.attachment, ctx.actor.id)
    data.attachment_id = att.id
    changes.attachment = { from: !!cur0.attachment_id, to: true }
  }
  if (!Object.keys(data).length) return { expense: expenseView(cur0), unchanged: true }
  // An already-synced expense dated in a filed period is refused (409 period_closed) before anything is written. A no-op while the emitter is off.
  await beforeExpenseUpdated(c, ctx.tenantId, cur0, { ...cur0, ...data, ...("amount" in data ? { raw_amount: null } : {}), ...("vat_amount" in data ? { raw_vat_amount: null } : {}) })
  const name = await actorName(c, ctx.actor)
  // One transaction: revision check and bump, field update and history row. A concurrent or stale edit is refused
  // (revision_conflict) instead of silently overwriting, and no edit exists without its history row.
  const expected = patch.if_revision ?? cur0.revision
  const cols: string[] = [], args: any[] = []
  for (const [k, v] of Object.entries(data)) {
    if (k === "amount") { cols.push(`amount = ?::numeric`, `raw_amount = ?::jsonb`); args.push(v, JSON.stringify({ value: v, precision: 20 })) }
    else if (k === "vat_amount") { cols.push(`vat_amount = ?::numeric`, `raw_vat_amount = ?::jsonb`); args.push(v, v === null ? null : JSON.stringify({ value: v, precision: 20 })) }
    else { cols.push(`${k} = ?`); args.push(v) }
  }
  const revision = await pg(c).transaction(async (trx: any) => {
    const { rows } = await trx.raw(
      `update foulad_expense set ${cols.join(", ")}, revision = revision + 1, updated_by = ?, updated_at = now() where id = ? and tenant_id = ? and revision = ? and deleted_at is null returning revision`,
      [...args, ctx.actor.id, cur0.id, ctx.tenantId, expected])
    if (!rows.length) {
      throw new FouladError("conflict", "The expense was changed by someone else. Reload it and try again", { reason: "revision_conflict", current_revision: cur0.revision },
        { en: "This expense was changed by someone else. Reload it and try again", ar: "عدّل شخص آخر هذا المصروف. أعد تحميله وحاول مرة أخرى" })
    }
    const rev = Number(rows[0].revision)
    await eventSql(trx, ctx, cur0.id, "updated", { revision: rev, changes, reason: patch.reason?.trim() || null, name })
    return rev
  })
  const [row] = await svc(c).listExpenses({ id: cur0.id }, { take: 1 })
  await afterExpenseUpdated(c, erpCtx(ctx), cur0, { ...row, revision })
  return { expense: expenseView({ ...row, revision }) }
}

export async function deleteExpense(ctx: any, id: string, reason?: string | null) {
  const c = ctx.container
  const r = await scoped(ctx, id, { withDeleted: true })
  if (r.deleted_at) return { expense: expenseView(r), already_deleted: true }
  assertManual(r)
  await beforeExpenseDeleted(c, ctx.tenantId, r) // 409 period_closed for an already-synced expense in a filed period. A no-op while the emitter is off.
  const name = await actorName(c, ctx.actor)
  // One transaction: soft delete and its history row.
  const done = await pg(c).transaction(async (trx: any) => {
    const { rows } = await trx.raw(
      `update foulad_expense set deleted_at = now(), updated_at = now(), deleted_by = ?, delete_reason = ? where id = ? and tenant_id = ? and deleted_at is null returning id`,
      [ctx.actor.id, reason?.trim() || null, r.id, ctx.tenantId])
    if (!rows.length) return false
    await eventSql(trx, ctx, r.id, "deleted", { revision: r.revision, reason: reason?.trim() || null, name })
    return true
  })
  const [after] = await svc(c).listExpenses({ id: r.id }, { take: 1, withDeleted: true })
  if (done) await afterExpenseDeleted(c, erpCtx(ctx), r)
  return done ? { expense: expenseView(after ?? r), deleted: true } : { expense: expenseView(after ?? r), already_deleted: true }
}

/* ---------------------------------------------------------------- reads */

export async function getExpense(ctx: any, id: string) {
  const r = await scoped(ctx, id, { withDeleted: true })
  const events = await svc(ctx.container).listExpenseEvents({ expense_id: r.id, tenant_id: ctx.tenantId }, { take: 200, order: { created_at: "ASC" } })
  const [view] = await attachErpSync(ctx.container, ctx.tenantId, [r], [expenseView(r)]) // additive erp_sync, only while the emitter is on
  return { expense: view, history: events.map(eventView) }
}

export async function expenseAttachment(ctx: { container: C; tenantId: string; vendorId?: string | null }, id: string) {
  const r = await scoped(ctx, id)
  if (!r.attachment_id) throw new FouladError("not_found", "No receipt for this expense")
  const [a] = await svc(ctx.container).listPaymentAttachments({ id: r.attachment_id, tenant_id: ctx.tenantId }, { take: 1 })
  if (!a) throw new FouladError("not_found", "No receipt for this expense")
  return { content_type: a.content_type, filename: a.filename, body: Buffer.from(a.data_base64, "base64") }
}

export type ExpenseListFilters = { from_date?: string; to_date?: string; category?: ExpenseCategory; payment_method?: ExpensePaymentMethod; limit?: number; cursor?: string; erp_corrections_cursor?: string }

function decodeCursor(cursor?: string) {
  if (!cursor) return 0
  const n = Number(Buffer.from(cursor, "base64url").toString())
  if (!Number.isInteger(n) || n < 0) throw new FouladError("invalid_input", "Invalid cursor", { reason: "invalid_cursor" })
  return n
}

export async function listExpenses(ctx: any, f: ExpenseListFilters) {
  for (const d of [f.from_date, f.to_date]) if (d !== undefined && !isValidDate(d)) throw new FouladError("invalid_input", "Dates must be YYYY-MM-DD", { reason: "invalid_date" })
  if (f.from_date && f.to_date && f.from_date > f.to_date) throw new FouladError("invalid_input", "from_date must not be after to_date", { reason: "invalid_period" })
  const filters: any = { tenant_id: ctx.tenantId, vendor_id: ctx.vendorId ?? null }
  if (f.from_date || f.to_date) filters.expense_date = { ...(f.from_date ? { $gte: f.from_date } : {}), ...(f.to_date ? { $lte: f.to_date } : {}) }
  if (f.category) filters.category = f.category
  if (f.payment_method) filters.payment_method = f.payment_method
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200)
  const offset = decodeCursor(f.cursor)
  const [rows, count] = await svc(ctx.container).listAndCountExpenses(filters, { take: limit, skip: offset, order: { expense_date: "DESC", created_at: "DESC", id: "DESC" } })
  const totals = await sqlTotals(ctx.container, ctx.tenantId, ctx.vendorId ?? null, { first: f.from_date, last: f.to_date, category: f.category, payment_method: f.payment_method })
  return {
    filters: Object.fromEntries(Object.entries({ from_date: f.from_date, to_date: f.to_date, category: f.category, payment_method: f.payment_method }).filter(([, v]) => v !== undefined)),
    count, next_cursor: offset + rows.length < count ? Buffer.from(String(offset + rows.length)).toString("base64url") : null,
    totals: { by_currency: totals.map((x) => ({ currency_code: x.currency_code, count: x.count, ...totalsWithVat(x.total, x.recoverable_vat, x.non_recoverable_vat, x.currency_code) })) },
    expenses: await attachErpSync(ctx.container, ctx.tenantId, rows, rows.map(expenseView)),
    // Additive, only while the emitter is on: deleted expenses whose ledger reversal ERP has not accepted stay discoverable here.
    ...(await withCorrections(ctx, f.erp_corrections_cursor)),
  }
}

async function withCorrections(ctx: any, cursor?: string) {
  if (ctx.vendorId) return {}
  const found = await erpCorrections(ctx.container, ctx.tenantId, process.env, { cursor })
  if (!found) return {}
  // An error is explicit: the array is omitted (a client that ignores the error key must not read an empty list as clean).
  // next_cursor pages through the rest with `erp_corrections_cursor`.
  if (found.status === "error") return { erp_corrections_error: found.reason }
  return { erp_corrections: found.items.map((x) => ({ ...expenseView(x.row), erp_sync: x.erp_sync })), erp_corrections_next_cursor: found.next_cursor }
}

type SqlWhere = { first?: string; last?: string; category?: string; payment_method?: string; currency?: string }
/** Exact totals per currency (numeric sum in Postgres) for the business's own expenses or a vendor seat's. */
async function sqlTotals(c: C, tenantId: string, vendorId: string | null, w: SqlWhere, groupBy: string[] = []) {
  const cond = ["tenant_id = ?", "vendor_id is not distinct from ?", "deleted_at is null"]
  const args: any[] = [tenantId, vendorId]
  if (w.first) { cond.push("expense_date >= ?"); args.push(w.first) }
  if (w.last) { cond.push("expense_date <= ?"); args.push(w.last) }
  if (w.category) { cond.push("category = ?"); args.push(w.category) }
  if (w.payment_method) { cond.push("payment_method = ?"); args.push(w.payment_method) }
  if (w.currency) { cond.push("currency_code = ?"); args.push(w.currency) }
  const cols = ["currency_code", ...groupBy]
  const { rows } = await pg(c).raw(
    `select ${cols.join(", ")}, sum(amount)::text as total, count(*)::int as count,
       coalesce(sum(case when vat_recoverable then coalesce(vat_amount, 0) else 0 end), 0)::text as recoverable_vat,
       coalesce(sum(case when not vat_recoverable then coalesce(vat_amount, 0) else 0 end), 0)::text as non_recoverable_vat from foulad_expense where ${cond.join(" and ")} group by ${cols.join(", ")} order by ${cols.join(", ")}`, args)
  return rows as Array<{ currency_code: string; total: string; count: number; recoverable_vat?: string; non_recoverable_vat?: string } & Record<string, any>>
}

/** Expenses per currency for a report period (business's own expenses; vendor seats get their own). */
export async function expenseTotals(c: C, tenantId: string, period: { from: Date; to: Date; timezone: string }, opts: { vendorId?: string | null; currency?: string } = {}) {
  const { first, last } = datesInPeriod(period.from, period.to, period.timezone)
  if (first > last) return []
  return sqlTotals(c, tenantId, opts.vendorId ?? null, { first, last, currency: opts.currency })
}

/** Totals of a currency's expenses with the VAT split: cost = gross - recoverable VAT (see vatFacts). */
const totalsWithVat = (total: any, recoverable: any, nonRecoverable: any, cur: string) => ({
  total: money(total, cur),
  recoverable_vat_total: money(recoverable ?? 0, cur),
  non_recoverable_vat_total: money(nonRecoverable ?? 0, cur),
  cost_total: money(MathBN.sub(total, recoverable ?? 0), cur),
})

export const EXPENSE_DEFINITIONS = {
  expenses_total: "Sum of the gross amounts paid for the business's recorded expenses dated in the period (by expense date in the business timezone), per currency, VAT included. Deleted expenses are excluded.",
  recoverable_vat_total: "The part of expenses_total that is recoverable input VAT (reclaimed from the tax authority, so not a cost).",
  non_recoverable_vat_total: "The part of expenses_total that is VAT the business cannot recover. It is part of the cost and stays in expenses_cost_total.",
  expenses_cost_total: "expenses_total - recoverable_vat_total: the expenses that count as a cost in profit. Non-recoverable VAT is included.",
  net_before_tax: "net_sales - expenses_cost_total in the same currency (profit before tax). Recoverable input VAT is not an expense and is left out; non-recoverable VAT is part of the cost. Currencies are never mixed. Not a tax figure.",
  by_category: "Expenses per category (inventory_purchase, rent, salaries, utilities, marketing, delivery, fees, equipment, other).",
}

export async function expenseSummary(ctx: any, p: { from: Date; to: Date; timezone: string; interval: Interval; category?: ExpenseCategory; label?: string }) {
  const dates = datesInPeriod(p.from, p.to, p.timezone)
  const rows = dates.first > dates.last ? [] : await sqlTotals(ctx.container, ctx.tenantId, ctx.vendorId ?? null, { first: dates.first, last: dates.last, category: p.category }, ["category", "payment_method", "expense_date"])
  const group = (key: (r: any) => string) => {
    const m = new Map<string, Map<string, { total: any; count: number; rec: any; non: any }>>()
    for (const r of rows) {
      const k = key(r)
      const byCur = m.get(k) ?? new Map()
      const a = byCur.get(r.currency_code) ?? { total: 0, count: 0, rec: 0, non: 0 }
      a.total = MathBN.add(a.total, r.total); a.count += r.count
      a.rec = MathBN.add(a.rec, r.recoverable_vat ?? 0); a.non = MathBN.add(a.non, r.non_recoverable_vat ?? 0)
      byCur.set(r.currency_code, a); m.set(k, byCur)
    }
    return [...m.entries()].map(([k, byCur]) => ({ key: k, by_currency: [...byCur.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([cur, a]) => ({ currency_code: cur, count: a.count, ...totalsWithVat(a.total, a.rec, a.non, cur) })) }))
  }
  const totals = group(() => "all")[0]?.by_currency ?? []
  return {
    domain: "merchant_expenses", is_sedra_revenue: false,
    period: { label: p.label ?? "custom", from: p.from.toISOString(), to: p.to.toISOString(), timezone: p.timezone, interval: p.interval, first_date: dates.first, last_date: dates.last, boundaries: "from inclusive, to exclusive; an expense counts when the start of its date falls in the period" },
    filters: p.category ? { category: p.category } : {},
    summary: { by_currency: totals },
    by_category: group((r) => r.category).map(({ key, by_currency }) => ({ category: key, label: (EXPENSE_CATEGORIES as any)[key], by_currency })).sort((a, b) => EXPENSE_CATEGORY_IDS.indexOf(a.category as any) - EXPENSE_CATEGORY_IDS.indexOf(b.category as any)),
    by_payment_method: group((r) => r.payment_method).map(({ key, by_currency }) => ({ payment_method: key, label: (EXPENSE_PAYMENT_METHODS as any)[key], by_currency })),
    series: group((r) => bucketOfDate(r.expense_date, p.interval)).map(({ key, by_currency }) => ({ bucket: key, by_currency })).sort((a, b) => a.bucket.localeCompare(b.bucket)),
    definitions: EXPENSE_DEFINITIONS,
  }
}

/* ---------------------------------------------------------------- sales report: profit before tax */

/** Sales filters that select part of the sales; profit before tax against all expenses would then be misleading. */
const PARTIAL_SALES_FILTERS = ["channel", "payment_provider", "payment_status", "category", "vendor", "marketplaceId"] as const

/**
 * Adds, without changing any existing field, the period's expenses to a single business's sales report:
 * `summary.by_currency[].expenses_total` and `.net_before_tax`, and an `expenses` block per currency (also for a
 * currency with expenses but no sales). Only for people who may see the business's expenses (manager and above, not
 * a marketplace vendor seat); otherwise the report is returned unchanged. Test businesses' expenses count in the sandbox environment only (like their sales).
 */
export async function withExpenses(c: C, actor: Actor, tenant: any, f: { from: Date; to: Date; timezone: string; environment: string; currency?: string } & Record<string, any>, report: any) {
  // Vendor seats never see the business's expenses (salaries included), whatever their role.
  if (!hasRole(actor, tenant.id, "manager") || vendorScopeIn(actor, tenant.id)) return report
  const env = isTestBusiness({ handle: tenant.handle, settings: settingsOf(tenant) } as any) ? "sandbox" : "production"
  const rows = env === f.environment ? await expenseTotals(c, tenant.id, f, { currency: f.currency }) : []
  const partial = PARTIAL_SALES_FILTERS.find((k) => f[k] !== undefined && f[k] !== null)
  const exp = new Map(rows.map((r) => [r.currency_code, r]))
  const sales = new Map<string, any>((report.summary?.by_currency ?? []).map((s: any) => [s.currency_code, s]))
  // Profit counts the cost: gross expenses minus recoverable input VAT (which is reclaimed, not spent).
  const cost = (cur: string) => MathBN.sub(exp.get(cur)?.total ?? 0, exp.get(cur)?.recoverable_vat ?? 0)
  const net = (cur: string) => (partial ? null : money(MathBN.sub(sales.get(cur)?.net_sales ?? 0, cost(cur)), cur))
  const split = (cur: string) => ({
    expenses_total: money(exp.get(cur)?.total ?? 0, cur),
    recoverable_vat_total: money(exp.get(cur)?.recoverable_vat ?? 0, cur),
    non_recoverable_vat_total: money(exp.get(cur)?.non_recoverable_vat ?? 0, cur),
    expenses_cost_total: money(cost(cur), cur),
  })
  for (const s of report.summary?.by_currency ?? []) {
    Object.assign(s, split(s.currency_code))
    s.net_before_tax = net(s.currency_code)
  }
  const currencies = [...new Set([...sales.keys(), ...exp.keys()])].sort()
  report.expenses = {
    by_currency: currencies.map((cur) => ({
      currency_code: cur, count: exp.get(cur)?.count ?? 0, ...split(cur),
      net_sales: money(sales.get(cur)?.net_sales ?? 0, cur), net_before_tax: net(cur),
    })),
    net_before_tax_available: !partial,
    ...(partial ? { note: `net_before_tax is not computed while the sales are filtered (${partial}); expenses cover the whole business.` } : {}),
    is_tax_figure: false,
  }
  report.definitions = { ...(report.definitions ?? {}), expenses_total: EXPENSE_DEFINITIONS.expenses_total, recoverable_vat_total: EXPENSE_DEFINITIONS.recoverable_vat_total, non_recoverable_vat_total: EXPENSE_DEFINITIONS.non_recoverable_vat_total, expenses_cost_total: EXPENSE_DEFINITIONS.expenses_cost_total, net_before_tax: EXPENSE_DEFINITIONS.net_before_tax }
  return report
}
