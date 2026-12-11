import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "../errors"
import { booksStartFor, ensureErpBusiness } from "./business"
import {
  ERP_LEDGER_CURRENCY, erpContractViolation, expenseDeletedEventId, expenseRecordedEventId, expenseReRecordedEventId, expenseReversedEventId, localDate,
} from "./events"
import { actorFrom, enqueueErpEvent, erpEligible, erpSyncEnabled, filedPeriodOf, type EnqueueResult, type ErpActor } from "./outbox"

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

/** Expenses dated before the calendar day the books started are history: skipped `pre_ledger`, like the facts of an order placed before. */
const beforeBooks = (biz: any, date: string, tz: string) => !!biz?.books_start_at && date < localDate(new Date(biz.books_start_at), tz)

export type ExpenseActorCtx = { tenantId: string; actor: { type: string; id: string }; correlationId?: string | null }
const actorOf = (x: ExpenseActorCtx): ErpActor => actorFrom(`${x.actor.type === "api_client" ? "api_client" : x.actor.type}:${x.actor.id}`, x.correlationId ?? null)

/** The latest `expense.recorded` row of an expense, whether ERP has it (pending, sent or applied) and whether it was already reversed. */
async function liveRecord(c: any, tenantId: string, expenseId: string): Promise<{ event_id: string; status: string; date: string; reversed: boolean; in_ledger: boolean } | null> {
  const { rows } = await pg(c).raw(
    `select event_id, status, payload->>'date' as date from foulad_erp_outbox where tenant_id = ? and type = 'expense.recorded' and source_id = ? and deleted_at is null order by created_at desc, id desc limit 1`,
    [tenantId, expenseId])
  const r = rows[0]
  if (!r) return null
  const { rows: rev } = await pg(c).raw(
    `select 1 from foulad_erp_outbox where tenant_id = ? and type = 'expense.reversed' and source_id = ? and deleted_at is null and status <> 'failed_permanent' and payload->>'original_event_id' = ? limit 1`,
    [tenantId, expenseId, r.event_id])
  const reversed = rev.length > 0
  return { event_id: r.event_id, status: r.status, date: String(r.date ?? ""), reversed, in_ledger: ["pending", "sent", "applied"].includes(r.status) && !reversed }
}

async function enqueue(c: any, tenantId: string, built: Built, type: "expense.recorded" | "expense.reversed", eventId: string, expenseId: string, actor: ErpActor, env: NodeJS.ProcessEnv, extra: { dependsOn?: string[]; preLedger?: boolean } = {}): Promise<EnqueueResult> {
  const r = await enqueueErpEvent(c, {
    tenantId, type, eventId, sourceId: expenseId, event: built.ok ? built.event : null, failure: built.ok ? undefined : built.reason, actor,
    dependsOn: extra.dependsOn, preLedger: extra.preLedger,
  }, env)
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
  const pre = built.ok && beforeBooks(biz, String(row.expense_date).slice(0, 10), g.tenant.timezone ?? "Asia/Bahrain")
  return enqueue(c, x.tenantId, built, "expense.recorded", eventId, row.id, actorOf(x), env, { dependsOn, preLedger: pre })
}

/** After a create (and after a replay of it): `expense.recorded`. Best effort: a failure is logged and never fails the merchant's action. */
export async function afterExpenseCreated(c: any, x: ExpenseActorCtx, row: any, env: NodeJS.ProcessEnv = process.env): Promise<EnqueueResult | Skipped> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  try {
    if (!isCompanyExpense(row)) return { status: "skipped", reason: "not_company_expense" }
    const g = await gate(c, x.tenantId, env)
    if (!isGate(g)) return g
    return await record(c, g, x, row, expenseRecordedEventId(row.id), env)
  } catch (e) {
    log(c).warn?.(`[erp] expense.recorded not enqueued for ${row?.id}: ${(e as Error)?.message?.slice(0, 80)}`)
    return { status: "skipped", reason: "emit_failed" }
  }
}

/** 409 period_closed when an already-synced expense would be reversed or re-recorded on a date inside a filed VAT period. Nothing is changed. */
async function assertOpenPeriods(c: any, tenantId: string, expenseId: string, dates: Array<string | null>) {
  const live = await liveRecord(c, tenantId, expenseId)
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

/** Before an edit is written: refuses (409) a posting-relevant change of an already-synced expense when a date involved is in a closed period. */
export async function beforeExpenseUpdated(c: any, tenantId: string, before: any, after: any, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!expenseEmitterEnabled(env) || !erpSyncEnabled(env)) return
  if (!isCompanyExpense(before) || !expensePostingChanged(before, after)) return
  await assertOpenPeriods(c, tenantId, before.id, [String(after.expense_date).slice(0, 10)])
}

/** Before a delete is written: refuses (409) when the synced expense's date is in a closed period. */
export async function beforeExpenseDeleted(c: any, tenantId: string, row: any, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!expenseEmitterEnabled(env) || !erpSyncEnabled(env)) return
  if (!isCompanyExpense(row)) return
  await assertOpenPeriods(c, tenantId, row.id, [])
}

/**
 * After an edit: reverse the live record (dated like the record), then record the new state. The reversal waits for the record
 * it reverses and the new record waits for the reversal, so ERP applies them in that order. A record ERP does not hold (held,
 * dead-lettered, pre-ledger) has nothing to reverse: the new state is recorded under its own id. No row at all: nothing is sent.
 */
export async function afterExpenseUpdated(c: any, x: ExpenseActorCtx, before: any, after: any, env: NodeJS.ProcessEnv = process.env): Promise<{ status: string; reason?: string; events?: string[] }> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  try {
    if (!isCompanyExpense(before)) return { status: "skipped", reason: "not_company_expense" }
    if (!expensePostingChanged(before, after)) return { status: "skipped", reason: "unchanged" }
    const g = await gate(c, x.tenantId, env)
    if (!isGate(g)) return g
    const n = Number(after.revision)
    return await underLock(c, x.tenantId, before.id, async () => {
      const live = await liveRecord(c, x.tenantId, before.id)
      if (!live) return { status: "skipped", reason: "not_synced" }
      const events: string[] = []
      let dependsOn: string[] = []
      if (live.in_ledger) {
        const revId = expenseReversedEventId(before.id, n)
        const rev = await enqueue(c, x.tenantId, { ok: true, event: buildExpenseReversedEvent(revId, live.date, live.event_id) }, "expense.reversed", revId, before.id, actorOf(x), env, { dependsOn: [live.event_id] })
        if (rev.status === "skipped" || rev.row.status === "failed_permanent") return { status: "held", reason: rev.status === "skipped" ? rev.reason : String(rev.row.last_error_reason ?? "reversal_failed") }
        events.push(revId)
        dependsOn = [revId]
      }
      const recId = expenseReRecordedEventId(before.id, n)
      const rec = await record(c, g, x, after, recId, env, dependsOn)
      if (rec.status !== "skipped") events.push(recId)
      return { status: "enqueued", events }
    })
  } catch (e) {
    log(c).warn?.(`[erp] expense edit not enqueued for ${before?.id}: ${(e as Error)?.message?.slice(0, 80)}`)
    return { status: "skipped", reason: "emit_failed" }
  }
}

/** After a delete: reverse the live record under `exp_<id>:deleted`. Nothing to reverse (no row, not in the ledger) sends nothing. */
export async function afterExpenseDeleted(c: any, x: ExpenseActorCtx, row: any, env: NodeJS.ProcessEnv = process.env): Promise<{ status: string; reason?: string; events?: string[] }> {
  if (!expenseEmitterEnabled(env)) return { status: "skipped", reason: "expense_emitter_off" }
  try {
    if (!isCompanyExpense(row)) return { status: "skipped", reason: "not_company_expense" }
    const g = await gate(c, x.tenantId, env)
    if (!isGate(g)) return g
    return await underLock(c, x.tenantId, row.id, async () => {
      const live = await liveRecord(c, x.tenantId, row.id)
      if (!live) return { status: "skipped", reason: "not_synced" }
      if (!live.in_ledger) return { status: "skipped", reason: "not_in_ledger" }
      const id = expenseDeletedEventId(row.id)
      const r = await enqueue(c, x.tenantId, { ok: true, event: buildExpenseReversedEvent(id, live.date, live.event_id) }, "expense.reversed", id, row.id, actorOf(x), env, { dependsOn: [live.event_id] })
      return r.status === "skipped" ? { status: "skipped", reason: r.reason } : { status: "enqueued", events: [id] }
    })
  } catch (e) {
    log(c).warn?.(`[erp] expense delete not enqueued for ${row?.id}: ${(e as Error)?.message?.slice(0, 80)}`)
    return { status: "skipped", reason: "emit_failed" }
  }
}

export { erpContractViolation }
