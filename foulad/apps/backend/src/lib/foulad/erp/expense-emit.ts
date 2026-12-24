import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { expenseHoldCodes } from "./client"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { booksStartFor, ensureErpBusiness, erpBusinessOf } from "./business"
import {
  ERP_LEDGER_CURRENCY, erpContractViolation, expenseDeletedEventId, expenseRecordedEventId, expenseReRecordedEventId, expenseReversedEventId, localDate,
} from "./events"
import { actorFrom, enqueueErpEvent, erpEligible, erpSyncEnabled, filedPeriodOf, type ErpActor } from "./outbox"
import { settleDeterministic, type EnqueueSettled as EnqueueResult } from "./enqueue-settle"

/**
 * Core to ERP emitter for merchant expenses (finance.expenses.*): `expense.recorded` for a create, and for an edit or a delete
 * `expense.reversed` followed (edit only) by a new `expense.recorded`. ERP never edits in place: a correction is
 * reverse-and-re-record (sedra-erp docs/core-contracts/erp-expenses.md). Everything goes through the existing outbox
 * (ADR 0021), so ordering, retries, the dead letter and the audit trail are the ones of every other ERP event.
 *
 * OFF BY DEFAULT. The emitter runs only when SEDRA_ERP_EXPENSE_EMITTER is on AND the existing ERP gates pass (erp_sync on, and
 * erpEligible: a ledger exists, or the business may have one under the real-merchant activation gate). With the flag off
 * every function here returns before it resolves anything from the container, so the expense capabilities behave exactly as
 * before. This flag is not a commercial gate and does not touch SEDRA_ERP_REAL_MERCHANT_ACTIVATION. It must not be enabled
 * until ERP's expense_integrity migration, unique indexes, backfill and a concurrency run are posted as deployed evidence
 * (docs/contracts/merchant-expenses.md).
 *
 * Event ids (deterministic, so a replay returns the existing outbox row):
 *   create                       exp_<expenseId>:recorded
 *   edit to revision n           exp_<expenseId>:rev<n>  (reverses the live record), then exp_<expenseId>:rec<n> (depends on the reversal)
 *   delete                       exp_<expenseId>:deleted (a delete does not bump the revision, so it cannot reuse rev<n>)
 *
 * Payload: the legacy-compatible fields only (date, category, description, amount, vat_amount, paid_from). Core holds a free-text
 * supplier (no supplier id), no expense account, no tax treatment and no supplier invoice reference tied to a supplier, so none
 * of ERP's extended fields is sent, and a tax rate never is: ERP derives tax. Attachments are not sent in this phase.
 *
 * Not covered (no backfill): an expense that has no `expense.recorded` outbox row (created while the emitter was off, or while the
 * business was not eligible) is never sent by an edit or a delete. A failed enqueue after the commit is logged and is not
 * recovered by the catch-up sweep. Both are open items before the flag is enabled (docs/contracts/merchant-expenses.md).
 */
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const log = (c: any) => c.resolve("logger")
const truthy = (v: unknown) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim())

export const EXPENSE_EMITTER_ENV = "SEDRA_ERP_EXPENSE_EMITTER"
export const expenseEmitterEnabled = (env: NodeJS.ProcessEnv = process.env) => truthy(env[EXPENSE_EMITTER_ENV])

/**
 * Core expense category to ERP's closed set (rent, utilities, salaries, marketing, supplies, bank_fees, other). `null` means no
 * ERP category: the fact is kept as a dead letter (`unmapped_category`) for a person, never posted under a guessed account.
 * `delivery` and `fees` go to `other` (the amount is right; the account is the generic one and `expense_account` can refine it
 * later). `equipment` is a fixed asset (asset.acquired) and `inventory_purchase` is a supplier bill (purchase.invoiced): sending
 * them as expenses would book them twice or against the wrong account.
 */
export const EXPENSE_CATEGORY_MAP: Readonly<Record<string, string | null>> = {
  rent: "rent", utilities: "utilities", salaries: "salaries", marketing: "marketing", other: "other",
  delivery: "other", fees: "other", equipment: null, inventory_purchase: null,
}

/** cash is cash; a transfer or a card is the bank; `other` says nothing (ERP's default, the bank, applies). */
export const paidFromOf = (method: unknown): "bank" | "cash" | undefined => (method === "cash" ? "cash" : method === "bank_transfer" || method === "card" ? "bank" : undefined)

/** Only the business's own manual expenses reach its books: a vendor seat's expenses and expenses owned by another record (a supplier bill) do not. */
export const isCompanyExpense = (row: any) => !!row && !row.vendor_id && (!row.source || row.source === "manual")

const amountOf = (row: any) => Number(String(row.raw_amount?.value ?? row.amount))
const vatOf = (row: any) => (row.vat_amount == null && row.raw_vat_amount == null ? null : Number(String(row.raw_vat_amount?.value ?? row.vat_amount)))
const textOf = (v: unknown) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140)

export type Built = { ok: true; event: Record<string, unknown> } | { ok: false; reason: string }

/** The `expense.recorded` event for an expense row. Never carries a rate, a tax object or any extended field. */
export function buildExpenseRecordedEvent(row: any, eventId: string): Built {
  if (String(row.currency_code ?? ERP_LEDGER_CURRENCY).toLowerCase() !== ERP_LEDGER_CURRENCY) return { ok: false, reason: "unsupported_currency" }
  const category = EXPENSE_CATEGORY_MAP[String(row.category)]
  if (!category) return { ok: false, reason: "unmapped_category" }
  const amount = amountOf(row)
  const vat = vatOf(row)
  const description = textOf(row.description)
  const paidFrom = paidFromOf(row.payment_method)
  // A non-recoverable VAT is part of the cost: the whole gross is the expense, so no vat_amount is sent (ERP posts input VAT only for the recoverable part).
  const sendVat = vat !== null && vat > 0 && row.vat_recoverable !== false
  const event: Record<string, unknown> = {
    type: "expense.recorded", event_id: eventId, date: String(row.expense_date).slice(0, 10), category,
    ...(description ? { description } : {}), amount, ...(sendVat ? { vat_amount: vat } : {}), ...(paidFrom ? { paid_from: paidFrom } : {}),
  }
  return { ok: true, event }
}

export const buildExpenseReversedEvent = (eventId: string, date: string, originalEventId: string): Record<string, unknown> =>
  ({ type: "expense.reversed", event_id: eventId, date, original_event_id: originalEventId })

/** Whether an edit changes anything ERP would post (a supplier or document number edit does not). */
export function expensePostingChanged(before: any, after: any): boolean {
  const a = buildExpenseRecordedEvent(before, "x"), b = buildExpenseRecordedEvent(after, "x")
  return JSON.stringify(a) !== JSON.stringify(b)
}

type Gate = { tenant: any }
type Skipped = { status: "skipped"; reason: string }

/** The flag first, before anything is resolved from the container; then erp_sync and the unchanged ERP eligibility gate. */
async function gate(c: any, tenantId: string, env: NodeJS.ProcessEnv): Promise<Gate | Skipped> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const g = await erpEligible(c, tenantId, env)
  return g.ok ? { tenant: g.tenant } : { status: "skipped", reason: g.reason }
}
const isGate = (g: Gate | Skipped): g is Gate => !("status" in g)

/** The accounting timezone of a business: its configured timezone when it is a valid IANA name, else Bahrain (the one supported market today). */
export const DEFAULT_ACCOUNTING_TIMEZONE = "Asia/Bahrain"
export function accountingTimezone(tenant: any): string {
  const tz = typeof tenant?.timezone === "string" ? tenant.timezone.trim() : ""
  if (!tz) return DEFAULT_ACCOUNTING_TIMEZONE
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz } catch { return DEFAULT_ACCOUNTING_TIMEZONE }
}
async function tenantTimezone(c: any, tenantId: string): Promise<string> {
  const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 }).catch(() => [])
  return accountingTimezone(t)
}

/** Expenses dated before the calendar day the books started are history: skipped `pre_ledger`, like the facts of an order placed before. */
const beforeBooks = (biz: any, date: string, tz: string) => !!biz?.books_start_at && date < localDate(new Date(biz.books_start_at), tz)

export type ExpenseActorCtx = { tenantId: string; actor: { type: string; id: string }; correlationId?: string | null }
const actorOf = (x: ExpenseActorCtx): ErpActor => actorFrom(`${x.actor.type === "api_client" ? "api_client" : x.actor.type}:${x.actor.id}`, x.correlationId ?? null)

type Live = { event_id: string; status: string; date: string; payload: any; reversed: boolean; in_ledger: boolean }

/** Every expense.* outbox row of the given expenses of one business, oldest first, grouped by expense id. */
async function outboxRowsOf(c: any, tenantId: string, expenseIds: string[]): Promise<Map<string, any[]>> {
  const out = new Map<string, any[]>()
  if (!expenseIds.length) return out
  const { rows } = await pg(c).raw(
    `select event_id, type, status, source_id, payload, depends_on, last_error_reason from foulad_erp_outbox
      where tenant_id = ? and source_id = any(?) and type in ('expense.recorded', 'expense.reversed') and deleted_at is null order by created_at asc, id asc`, [tenantId, expenseIds])
  for (const r of rows) out.set(r.source_id, [...(out.get(r.source_id) ?? []), r])
  return out
}

/** The latest `expense.recorded` row of an expense, whether ERP has it (pending, sent or applied) and whether it was already reversed. */
function liveOf(rows: any[] = []): Live | null {
  const recs = rows.filter((r) => r.type === "expense.recorded")
  const r = recs[recs.length - 1]
  if (!r) return null
  const reversed = rows.some((o) => o.type === "expense.reversed" && o.status !== "failed_permanent" && o.payload?.original_event_id === r.event_id)
  return { event_id: r.event_id, status: r.status, date: String(r.payload?.date ?? ""), payload: r.payload ?? {}, reversed, in_ledger: ["pending", "sent", "applied"].includes(r.status) && !reversed }
}
const liveRecord = async (c: any, tenantId: string, expenseId: string) => liveOf((await outboxRowsOf(c, tenantId, [expenseId])).get(expenseId))

/** The posted fields of an event, without its id: two events with the same fingerprint post the same thing. */
const fingerprint = (e: any) => JSON.stringify(Object.keys(e ?? {}).filter((k) => k !== "event_id").sort().map((k) => [k, e[k]]))
const sameAsLedger = (row: any, live: Live) => { const b = buildExpenseRecordedEvent(row, "x"); return b.ok && fingerprint(b.event) === fingerprint(live.payload) }

async function enqueue(c: any, tenantId: string, built: Built, type: "expense.recorded" | "expense.reversed", eventId: string, expenseId: string, actor: ErpActor, env: NodeJS.ProcessEnv, extra: { dependsOn?: string[]; preLedger?: boolean } = {}): Promise<EnqueueResult> {
  const r = settleDeterministic(c, await enqueueErpEvent(c, {
    tenantId, type, eventId, sourceId: expenseId, event: built.ok ? built.event : null, failure: built.ok ? undefined : built.reason, actor,
    dependsOn: extra.dependsOn, preLedger: extra.preLedger,
  }, env), `expense ${type}`)
  if (r.status === "created") log(c).info(`[erp] outbox ${r.row.event_id} ${r.row.status}`)
  return r
}

/** Serialises the emits of one expense (two quick edits cannot both reverse the same record). */
async function underLock<T>(c: any, tenantId: string, expenseId: string, fn: () => Promise<T>): Promise<T> {
  return pg(c).transaction(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:expense-emit:${tenantId}:${expenseId}`])
    return fn()
  })
}

async function record(c: any, g: Gate, x: ExpenseActorCtx, row: any, eventId: string, env: NodeJS.ProcessEnv, dependsOn: string[] = []): Promise<EnqueueResult> {
  const biz = await ensureErpBusiness(c, x.tenantId, { booksStartAt: booksStartFor(row.created_at ?? new Date()) })
  const built = buildExpenseRecordedEvent(row, eventId)
  const pre = built.ok && beforeBooks(biz, String(row.expense_date).slice(0, 10), accountingTimezone(g.tenant))
  return enqueue(c, x.tenantId, built, "expense.recorded", eventId, row.id, actorOf(x), env, { dependsOn, preLedger: pre })
}

const gapLog = (c: any, what: string, id: unknown, e: unknown) => { const l = log(c); (l.error ?? l.warn)?.call(l, `[erp] expense gap: ${what} for ${id}: ${(e as Error)?.message?.slice(0, 80)}`) }

/** After a create (and after a replay of it): `expense.recorded`. Best effort: a failure is logged and never fails the merchant's action. */
export async function afterExpenseCreated(c: any, x: ExpenseActorCtx, row: any, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult | Skipped> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  try {
    if (!isCompanyExpense(row)) return { status: "skipped", reason: "not_company_expense" }
    if (row.deleted_at) return { status: "skipped", reason: "deleted" } // a replay of a create whose expense was deleted since must not record a phantom
    const g = await gate(c, x.tenantId, env)
    if (!isGate(g)) return g
    return await record(c, g, x, row, expenseRecordedEventId(row.id), env)
  } catch (e) {
    // The gap is visible (erp_sync.status not_synced on the expense) and repaired by reconcileExpenses; the merchant's action still succeeds.
    gapLog(c, "expense.recorded not enqueued", row?.id, e)
    return { status: "skipped", reason: "emit_failed" }
  }
}

const notPostable = (cause: string) => new FouladError("conflict", "This change would remove the expense from the accounting ledger, so it was not applied", { reason: "expense_not_postable", cause },
  { en: "This change cannot be posted to the accounting ledger (for example an unsupported category or currency), so it was not applied", ar: "لا يمكن ترحيل هذا التعديل إلى دفتر الحسابات (مثل فئة أو عملة غير مدعومة)، لذلك لم يُطبَّق" })

/** Why the new state of an expense cannot be posted, or null when it can. Checked before anything is reversed. */
async function unpostableReason(c: any, tenantId: string, after: any, tz: string): Promise<string | null> {
  const built = buildExpenseRecordedEvent(after, `exp_${after.id}:rec0`)
  if (!built.ok) return built.reason
  const violation = erpContractViolation(built.event)
  if (violation) return `contract:${violation.split(":")[0].replace(/[^A-Za-z0-9_.]/g, "_")}`
  const biz = await erpBusinessOf(c, tenantId)
  if (biz && beforeBooks(biz, String(after.expense_date).slice(0, 10), tz)) return "before_books_start"
  return null
}

/** 409 period_closed when an already-synced expense would be reversed or re-recorded on a date inside a filed VAT period. Nothing is changed. */
async function assertOpenPeriods(c: any, tenantId: string, live: Live | null, dates: Array<string | null>) {
  if (!live?.in_ledger) return
  for (const d of [live.date, ...dates]) {
    if (!d) continue
    const late = await filedPeriodOf(c, tenantId, "expense.reversed", { date: d })
    if (late) {
      throw new FouladError("conflict", "This expense falls in a period already filed with the tax authority and cannot be changed or deleted", { reason: "period_closed", period_start: late.period_start, period_end: late.period_end, date: late.date },
        { en: "This expense falls in a period already filed with the tax authority, so it cannot be changed or deleted", ar: "يقع هذا المصروف ضمن فترة ضريبية مقدَّمة بالفعل، لذا لا يمكن تعديله أو حذفه" })
    }
  }
}

/**
 * Before an edit is written, for an expense ERP holds: refuses (409 period_closed) when a date involved is in a filed period, and
 * (409 expense_not_postable) when the new state could not be posted (unmapped category, other currency, VAT not below the amount,
 * a date before the books) so the reversal would remove the expense from the ledger. Nothing is changed on a refusal.
 */
export async function beforeExpenseUpdated(c: any, tenantId: string, before: any, after: any, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!expenseEmitterEnabled(env) || !erpSyncEnabled(env)) return
  if (!isCompanyExpense(before) || !expensePostingChanged(before, after)) return
  const live = await liveRecord(c, tenantId, before.id)
  if (!live?.in_ledger) return
  const bad = await unpostableReason(c, tenantId, { ...after, id: before.id }, await tenantTimezone(c, tenantId))
  if (bad) throw notPostable(bad)
  await assertOpenPeriods(c, tenantId, live, [String(after.expense_date).slice(0, 10)])
}

/** Before a delete is written: refuses (409) when the synced expense's date is in a closed period. */
export async function beforeExpenseDeleted(c: any, tenantId: string, row: any, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!expenseEmitterEnabled(env) || !erpSyncEnabled(env)) return
  if (!isCompanyExpense(row)) return
  await assertOpenPeriods(c, tenantId, await liveRecord(c, tenantId, row.id), [])
}

type Outcome = { status: string; reason?: string; events?: string[] }

/** Reverse the live record (when ERP holds it) then record the new state. The new state is validated first, so a reversal never removes the expense. */
async function applyEdit(c: any, g: Gate, x: ExpenseActorCtx, live: Live, after: any, n: number, env: NodeJS.ProcessEnv): Promise<Outcome> {
  const events: string[] = []
  let dependsOn: string[] = []
  if (live.in_ledger) {
    const bad = await unpostableReason(c, x.tenantId, after, accountingTimezone(g.tenant))
    if (bad) return { status: "held", reason: `expense_not_postable:${bad}` }
    const revId = expenseReversedEventId(after.id, n)
    const rev = await enqueue(c, x.tenantId, { ok: true, event: buildExpenseReversedEvent(revId, live.date, live.event_id) }, "expense.reversed", revId, after.id, actorOf(x), env, { dependsOn: [live.event_id] })
    if (rev.status === "skipped" || rev.row.status === "failed_permanent") return { status: "held", reason: rev.status === "skipped" ? rev.reason : String(rev.row.last_error_reason ?? "reversal_failed") }
    events.push(revId)
    dependsOn = [revId]
  }
  const recId = expenseReRecordedEventId(after.id, n)
  const rec = await record(c, g, x, after, recId, env, dependsOn)
  if (rec.status !== "skipped") events.push(recId)
  return { status: "enqueued", events }
}

/** Reverse the live record of a deleted expense under its own id. Nothing in the ledger sends nothing. */
async function applyDelete(c: any, x: ExpenseActorCtx, row: any, live: Live | null, env: NodeJS.ProcessEnv): Promise<Outcome> {
  if (!live) return { status: "skipped", reason: "not_synced" }
  if (!live.in_ledger) return { status: "skipped", reason: "not_in_ledger" }
  const id = expenseDeletedEventId(row.id)
  const r = await enqueue(c, x.tenantId, { ok: true, event: buildExpenseReversedEvent(id, live.date, live.event_id) }, "expense.reversed", id, row.id, actorOf(x), env, { dependsOn: [live.event_id] })
  return r.status === "skipped" ? { status: "skipped", reason: r.reason } : r.status === "exists" ? { status: "skipped", reason: "exists" } : { status: "enqueued", events: [id] }
}

/**
 * After an edit: reverse the live record (dated like the record), then record the new state. The reversal waits for the record
 * it reverses and the new record waits for the reversal, so ERP applies them in that order. A record ERP does not hold (held,
 * dead-lettered, pre-ledger) has nothing to reverse: the new state is recorded under its own id. An expense with no record at all is
 * `not_synced` (see erp_sync on the expense): nothing is reversed or sent until reconcileExpenses records it.
 */
export async function afterExpenseUpdated(c: any, x: ExpenseActorCtx, before: any, after: any, env: NodeJS.ProcessEnv = process.env): Promise<Outcome> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  try {
    if (!isCompanyExpense(before)) return { status: "skipped", reason: "not_company_expense" }
    if (!expensePostingChanged(before, after)) return { status: "skipped", reason: "unchanged" }
    const g = await gate(c, x.tenantId, env)
    if (!isGate(g)) return g
    return await underLock(c, x.tenantId, before.id, async () => {
      const live = await liveRecord(c, x.tenantId, before.id)
      if (!live) return { status: "skipped", reason: "not_synced" }
      return applyEdit(c, g, x, live, { ...after, id: before.id }, Number(after.revision), env)
    })
  } catch (e) {
    gapLog(c, "expense edit not enqueued", before?.id, e)
    return { status: "skipped", reason: "emit_failed" }
  }
}

/** After a delete: reverse the live record under `exp_<id>:deleted`. The expense stays in Core (soft-deleted, readable with its erp_sync status) whatever ERP answers. */
export async function afterExpenseDeleted(c: any, x: ExpenseActorCtx, row: any, env: NodeJS.ProcessEnv = process.env): Promise<Outcome> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  try {
    if (!isCompanyExpense(row)) return { status: "skipped", reason: "not_company_expense" }
    const g = await gate(c, x.tenantId, env)
    if (!isGate(g)) return g
    return await underLock(c, x.tenantId, row.id, async () => applyDelete(c, x, row, await liveRecord(c, x.tenantId, row.id), env))
  } catch (e) {
    gapLog(c, "expense delete not enqueued", row?.id, e)
    return { status: "skipped", reason: "emit_failed" }
  }
}

/* ------------------------------------------------------------------ merchant-visible sync status */

export type ExpenseSyncStatus = "synced" | "pending" | "held" | "not_synced"
/** Present only while a correction is in flight or held: the ledger still holds what Core already removed or replaced. */
export type ExpenseCorrection = "reversal_pending" | "reversal_held" | "replacement_pending" | "replacement_held"
export const ERP_SYNC_CORRECTIONS: readonly ExpenseCorrection[] = ["reversal_pending", "reversal_held", "replacement_pending", "replacement_held"]
export type ExpenseSync = { status: ExpenseSyncStatus; reason: string | null; correction?: ExpenseCorrection }

/**
 * The closed merchant vocabulary of `erp_sync.reason`. Raw outbox reasons (http statuses, Frappe exception class names, retry
 * exhaustion, contract violations) never reach the merchant: they map to one of these words, else `held`.
 */
export const ERP_SYNC_REASONS = [
  "period_closed", "duplicate_reference", "already_reversed", "not_an_expense", "supplier_missing", "supplier_duplicate", "invalid_expense_account", "invalid_funding_account",
  "tax_not_configured", "tax_registration_unknown", "unmapped_category", "pre_ledger", "never_sent", "out_of_date", "not_in_ledger",
  "erp_unavailable", "erp_not_ready", "rejected_other", "held",
] as const
const UNAVAILABLE = /^(retries_exhausted|http_(401|408|425|429|5\d\d)(:|$)|client_error$|timeout$|network$|erp_site_missing$|missing_document_name$|erp_sync_disabled$)/

export function syncReasonOf(raw: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const s = String(raw ?? "")
  if (!s) return "held"
  if (s === "closed_period") return "period_closed"
  if (s === "unmapped_category" || s === "pre_ledger") return s
  if (s === "erp_not_ready" || s.endsWith(":erp_not_ready")) return "erp_not_ready"
  if (UNAVAILABLE.test(s)) return "erp_unavailable"
  if (/^http_\d{3}:rejected:[a-z][a-z0-9_]*$/.test(s)) return expenseHoldCodes(env).has(s.split(":").pop() as string) ? (s.split(":").pop() as string) : "rejected_other"
  if (/^http_4\d\d(:|$)/.test(s)) return "rejected_other"
  return "held"
}

const ofRow = (r: any, all: any[]): ExpenseSync => {
  if (r.status === "applied") return { status: "synced", reason: null }
  if (r.status === "failed_permanent") return { status: "held", reason: syncReasonOf(r.last_error_reason) }
  if (r.status === "skipped") return r.last_error_reason === "pre_ledger" ? { status: "not_synced", reason: "pre_ledger" } : { status: "held", reason: syncReasonOf(r.last_error_reason) }
  const dead = all.find((o) => (r.depends_on ?? []).includes(o.event_id) && (o.status === "failed_permanent" || (o.status === "skipped" && o.last_error_reason !== "pre_ledger")))
  if (dead) return { status: "held", reason: syncReasonOf(dead.last_error_reason) }
  // A pending row that is being retried says why (ERP unavailable or not ready); a fresh one has no reason.
  const why = r.last_error_reason ? syncReasonOf(r.last_error_reason) : null
  return { status: "pending", reason: why === "erp_unavailable" || why === "erp_not_ready" ? why : null }
}

const withCorrection = (s: ExpenseSync, correction: ExpenseCorrection | null): ExpenseSync => (correction ? { ...s, correction } : s)
const isHeld = (r: any) => r.status === "failed_permanent" || (r.status === "skipped" && r.last_error_reason !== "pre_ledger")

/**
 * The sync state of one expense from its outbox rows (pure). `not_synced` with reason never_sent or out_of_date is a gap reconcileExpenses
 * repairs. `correction` says that a delete or an edit is not finished in the ledger: a deleted expense never reads synced until ERP
 * accepted its reversal, and an edit whose reversal succeeded but whose replacement did not reads held with `replacement_held`.
 */
export function syncStatusOf(expense: any, rows: any[] = []): ExpenseSync {
  const recs = rows.filter((r) => r.type === "expense.recorded"), revs = rows.filter((r) => r.type === "expense.reversed")
  const last = recs[recs.length - 1]
  if (expense.deleted_at) {
    if (!last) return { status: "not_synced", reason: "not_in_ledger" }
    const del = revs.filter((r) => r.payload?.original_event_id === last.event_id).pop()
    if (del) return withCorrection(ofRow(del, rows), del.status === "applied" ? null : isHeld(del) ? "reversal_held" : "reversal_pending")
    if (isHeld(last)) return ofRow(last, rows) // never reached the ledger: nothing to remove
    return { status: "not_synced", reason: "out_of_date", correction: "reversal_pending" } // in the ledger, reversal not enqueued yet
  }
  if (!last) return { status: "not_synced", reason: "never_sent" }
  const rv = revs.find((r) => (last.depends_on ?? []).includes(r.event_id)) // the reversal this record replaces
  if (isHeld(last)) return withCorrection(ofRow(last, rows), rv && rv.status !== "failed_permanent" ? "replacement_held" : null)
  const rev = revs.filter((r) => r.payload?.original_event_id === last.event_id).pop()
  if (rev) return rev.status === "failed_permanent" ? withCorrection(ofRow(rev, rows), "reversal_held") : { status: "not_synced", reason: "out_of_date" }
  if (!sameAsLedger(expense, { payload: last.payload } as any)) return { status: "not_synced", reason: "out_of_date" }
  const s = ofRow(last, rows)
  if (!rv) return s
  if (isHeld(rv)) return withCorrection(s, "reversal_held")
  if (rv.status !== "applied") return withCorrection(s, "reversal_pending")
  return withCorrection(s, last.status === "applied" ? null : "replacement_pending")
}

/**
 * Additive `erp_sync: { status, reason }` on expense views, only when the emitter is on and the business has a ledger (otherwise the
 * views are returned untouched, byte for byte). Never throws.
 */
export async function attachErpSync<T extends { id: string }>(c: any, tenantId: string, rows: any[], views: T[], env: NodeJS.ProcessEnv = process.env): Promise<T[]> {
  if (!expenseEmitterEnabled(env)) return views
  try {
    if (!(await erpBusinessOf(c, tenantId))) return views
    const byId = await outboxRowsOf(c, tenantId, rows.filter(isCompanyExpense).map((r) => r.id))
    return views.map((v, i) => (isCompanyExpense(rows[i]) ? { ...v, erp_sync: syncStatusOf(rows[i], byId.get(rows[i].id)) } : v))
  } catch {
    return views
  }
}

/* ------------------------------------------------------------------ reconcile and backfill */

/** `limit` is the page size (1 to 2000, default 500); a run follows the keyset cursor (created_at, id) until every expense is covered, or stops after `maxPages` and returns `next_cursor` to resume with `cursor`. */
export type ReconcileOptions = { tenantId: string; dryRun?: boolean; limit?: number; cursor?: string | null; maxPages?: number }
const RECON_SAMPLE = 50
const encodeCursor = (createdAt: string, id: string) => Buffer.from(JSON.stringify([createdAt, id])).toString("base64url")
/** A full Postgres timestamptz text (what the keyset issues): a real calendar date and time, optional fraction (up to 6 digits) and offset, nothing after. */
function isCursorTime(v: unknown): v is string {
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)?$/.exec(v) : null
  if (!m) return false
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number)
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && h < 24 && mi < 60 && se < 60
}

/** A cursor this module did not issue is an error, never a silent restart from the first page (that would re-scan and hide where the run stopped). */
function decodeCursor(cursor?: string | null): [string, string] | null {
  if (!cursor) return null
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString())
    if (Array.isArray(v) && v.length === 2 && isCursorTime(v[0]) && typeof v[1] === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v[1])) return [v[0], v[1]]
  } catch { /* falls through */ }
  throw new FouladError("invalid_input", "invalid cursor: resume with the next_cursor a previous run returned, or omit it to start from the first page", { reason: "invalid_cursor" })
}

/**
 * Closes the ledger gaps of one business, explicitly and idempotently; nothing calls it by itself (see scripts/reconcile-erp-expenses.ts).
 * It covers expenses made while the emitter was off (the backfill, only expenses dated on or after the books start), an enqueue that
 * failed after the commit, an edit or delete that was not sent, and a reversal whose re-record is missing. Deterministic ids make a
 * second run a no-op. A record ERP holds (dead letter, closed period) is left for a person and counted in `held`. `dryRun` (the default)
 * writes nothing. It walks every expense page by page (keyset on created_at, id), so a business of any size is covered; `gaps` is the
 * aggregate number of expenses whose ledger state differs from Core's, for alerting. A deleted expense whose reversal ERP has not
 * accepted is the documented divergence risk of the no-restore delete: it is counted in `counts.reverse_deleted`.
 */
export async function reconcileExpenses(c: any, o: ReconcileOptions, env: NodeJS.ProcessEnv = process.env) {
  const dryRun = o.dryRun !== false
  if (!expenseEmitterEnabled(env)) return { status: "skipped" as const, reason: "expense_emitter_off" }
  const g = await gate(c, o.tenantId, env)
  if (!isGate(g)) return g
  const biz = await erpBusinessOf(c, o.tenantId)
  if (!biz?.books_start_at) return { status: "skipped" as const, reason: "no_ledger" }
  const start = localDate(new Date(biz.books_start_at), accountingTimezone(g.tenant))
  const limit = Math.min(Math.max(o.limit ?? 500, 1), 2000)
  const x: ExpenseActorCtx = { tenantId: o.tenantId, actor: { type: "system", id: "expense-reconcile" } }
  const counts: Record<string, number> = {}
  const corrections: Record<string, number> = {}
  const summary = { status: "ok" as const, dry_run: dryRun, scanned: 0, pages: 0, truncated: false, gaps: 0, held: 0, counts, corrections, sample: [] as any[], enqueued: 0, failed: 0, next_cursor: null as string | null }
  let cursor = decodeCursor(o.cursor)
  for (;;) {
    const { rows: exps } = await pg(c).raw(
      `select id, tenant_id, vendor_id, source, currency_code, expense_date, amount::text as amount, category, description, payment_method, vat_amount::text as vat_amount, vat_recoverable, revision, created_at, created_at::text as created_at_key, deleted_at
         from foulad_expense where tenant_id = ? and vendor_id is null and coalesce(source, 'manual') = 'manual' and expense_date >= ?${cursor ? " and (created_at, id) > (?::timestamptz, ?)" : ""} order by created_at asc, id asc limit ?`,
      [o.tenantId, start, ...(cursor ?? []), limit + 1])
    const more = exps.length > limit
    const batch = exps.slice(0, limit)
    if (!batch.length) break
    summary.pages++; summary.scanned += batch.length
    const byId = await outboxRowsOf(c, o.tenantId, batch.map((e: any) => e.id))
    const plan: Array<{ id: string; action: "record_missing" | "re_record_stale" | "re_record_missing" | "reverse_deleted" }> = []
    for (const e of batch) {
      const rows = byId.get(e.id), live = liveOf(rows)
      const st = syncStatusOf(e, rows)
      if (st.correction) { corrections[st.correction] = (corrections[st.correction] ?? 0) + 1; if (st.status === "held") summary.held++ }
      if (e.deleted_at) {
        // A reversal ERP holds is for a person (counted in held); one never enqueued is a gap; one in flight is only listed under corrections.
        if (live?.in_ledger && !(rows ?? []).some((r) => r.type === "expense.reversed" && r.payload?.original_event_id === live.event_id)) plan.push({ id: e.id, action: "reverse_deleted" })
        continue
      }
      if (!live) plan.push({ id: e.id, action: "record_missing" })
      else if (live.in_ledger && !sameAsLedger(e, live)) plan.push({ id: e.id, action: "re_record_stale" })
      else if (live.reversed && !(rows ?? []).some((r) => r.event_id === expenseReRecordedEventId(e.id, Number(e.revision)))) plan.push({ id: e.id, action: "re_record_missing" })
      else if (live && !live.in_ledger && !live.reversed && !st.correction) summary.held++
    }
    for (const p of plan) counts[p.action] = (counts[p.action] ?? 0) + 1
    summary.gaps += plan.length
    for (const p of plan) if (summary.sample.length < RECON_SAMPLE) summary.sample.push(p)
    if (!dryRun) {
      const byExpense = new Map<string, any>(batch.map((e: any) => [e.id, e]))
      for (const p of plan) {
        const e = byExpense.get(p.id)
        try {
          const out = await underLock(c, o.tenantId, p.id, async () => {
            const live = await liveRecord(c, o.tenantId, p.id)
            if (p.action === "record_missing") return live ? { status: "skipped" } : { status: "enqueued", r: await record(c, g, x, e, expenseRecordedEventId(p.id), env) }
            if (p.action === "reverse_deleted") return applyDelete(c, x, e, live, env)
            if (p.action === "re_record_missing") return { status: "enqueued", r: await record(c, g, x, e, expenseReRecordedEventId(p.id, Number(e.revision)), env) }
            return live ? applyEdit(c, g, x, live, e, Number(e.revision), env) : { status: "skipped" }
          })
          if (out.status === "enqueued") summary.enqueued++
        } catch (err) {
          summary.failed++
          gapLog(c, `reconcile ${p.action} failed`, p.id, err)
        }
      }
    }
    const lastRow = batch[batch.length - 1]
    cursor = [String(lastRow.created_at_key ?? new Date(lastRow.created_at).toISOString()), lastRow.id]
    if (!more) break
    if (o.maxPages && summary.pages >= o.maxPages) { summary.truncated = true; summary.next_cursor = encodeCursor(cursor[0], cursor[1]); break }
  }
  return summary
}

export type ErpCorrectionsPage =
  | { status: "ok"; items: Array<{ row: any; erp_sync: ExpenseSync }>; next_cursor: string | null }
  | { status: "error"; reason: "erp_corrections_unavailable" }

/**
 * Deleted-in-Core expenses whose ledger reversal ERP has not accepted (pending, held or not yet enqueued), with their sync status, so they stay
 * discoverable: the expense list returns them additively as `erp_corrections`. Paged by keyset (deleted_at, id), newest first: `limit` is the page
 * size (1 to 200, default 200) and `next_cursor` resumes. Null with the emitter off or without a ledger (the field is then absent). A failed
 * lookup returns an explicit error state, never an empty list (an empty list would read as "nothing diverges"); a cursor not issued here raises.
 */
export async function erpCorrections(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env, o: { limit?: number; cursor?: string | null } = {}): Promise<ErpCorrectionsPage | null> {
  if (!expenseEmitterEnabled(env)) return null
  const limit = Math.min(Math.max(o.limit ?? 200, 1), 200)
  const after = decodeCursor(o.cursor)
  try {
    if (!(await erpBusinessOf(c, tenantId))) return null
    const { rows: exps } = await pg(c).raw(
      `select e.*, e.deleted_at::text as deleted_at_key from foulad_expense e where e.tenant_id = ? and e.vendor_id is null and coalesce(e.source, 'manual') = 'manual' and e.deleted_at is not null
          ${after ? "and (e.deleted_at, e.id) < (?::timestamptz, ?)" : ""}
          and exists (select 1 from foulad_erp_outbox o where o.tenant_id = e.tenant_id and o.source_id = e.id and o.type = 'expense.recorded' and o.status in ('pending', 'sent', 'applied') and o.deleted_at is null)
          and not exists (select 1 from foulad_erp_outbox r where r.tenant_id = e.tenant_id and r.source_id = e.id and r.type = 'expense.reversed' and r.status = 'applied' and r.deleted_at is null)
        order by e.deleted_at desc, e.id desc limit ?`, [tenantId, ...(after ?? []), limit + 1])
    const more = exps.length > limit
    const page = more ? exps.slice(0, limit) : exps
    const byId = await outboxRowsOf(c, tenantId, page.map((e: any) => e.id))
    const last = page[page.length - 1]
    return {
      status: "ok",
      items: page.map((row: any) => ({ row, erp_sync: syncStatusOf(row, byId.get(row.id)) })).filter((x: any) => x.erp_sync.correction),
      next_cursor: more && last ? encodeCursor(String(last.deleted_at_key), last.id) : null,
    }
  } catch (err) {
    console.error(`[erp-expense] erp_corrections lookup failed: ${(err as Error)?.message ?? err}`)
    return { status: "error", reason: "erp_corrections_unavailable" }
  }
}

export { erpContractViolation }
