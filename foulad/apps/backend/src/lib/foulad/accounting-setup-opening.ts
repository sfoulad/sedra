import crypto from "node:crypto"
import { z } from "zod"
import { ERP_MODULE } from "../../modules/erp"
import { FouladError } from "./errors"
import { accountingSetupWritesEnabled, booksStartDateOf, openingAsOfFor, validDate } from "./accounting-setup"
import { erpBusinessOf } from "./erp/business"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { erpContractViolation, localDate } from "./erp/events"
import { importOpeningReceivables, openingEventId } from "./erp/opening"
import { enqueueErpEvent, erpEligible, findByEventId, type ErpActor } from "./erp/outbox"
import { settleDeterministic } from "./erp/enqueue-settle"
import { latestSupplierEvent } from "./erp/purchasing"

/**
 * Opening balances beyond receivables (docs/contracts/accounting-setup-readiness.md). Core captures what the merchant states the
 * books start with, validates it and keeps it as a record (model foulad_erp_opening_balance). It sends to ERP ONLY what the
 * deployed contract has an event for: `opening.receivable` (per order, needs an order_id), `opening.payable` (per supplier bill, needs
 * a supplier_id and the bill number as the reference) and `opening.balance` (ONE event for all bank and cash lines, balanced by Opening
 * Balance Equity). Every other kind, and a receivable without an order or a payable without a supplier, is `held` with a reason
 * code: no ERP event is invented, nothing is sent for them.
 *
 * Money is an exact string with 3 decimals (BHD), parsed to integer fils (BigInt): no floating point anywhere in the checks. A
 * set must balance: debits equal credits (assets and supplier advances are debits; payables and customer advances are credits;
 * `opening_equity` states its own side). Line ids come from the natural key (tenant, kind, reference, as_of), never the amount, so a
 * repeat is a no-op and the same key with a different amount is a 409.
 */
export const OPENING_KINDS = ["receivable", "payable", "bank", "cash", "inventory", "fixed_asset", "customer_advance", "supplier_advance", "opening_equity"] as const
export type OpeningKind = (typeof OPENING_KINDS)[number]
export type Side = "debit" | "credit"
const KIND_SIDE: Record<Exclude<OpeningKind, "opening_equity">, Side> = { receivable: "debit", bank: "debit", cash: "debit", inventory: "debit", fixed_asset: "debit", supplier_advance: "debit", payable: "credit", customer_advance: "credit" }

/** Closed list of refusal and hold reasons (details.reason / held_reason). */
export const OPENING_REASONS = ["opening_balances_unbalanced", "opening_balance_conflict", "duplicate_line", "invalid_amount", "invalid_as_of", "equity_side_required", "side_not_allowed", "order_id_only_for_receivable", "accounting_setup_writes_disabled", "erp_event_not_available", "erp_requires_order_reference", "order_not_pre_ledger", "amount_differs_from_order", "erp_not_active", "books_not_started", "opening_set_already_captured", "opening_balances_locked", "books_start_required", "as_of_not_books_start", "tax_registration_unknown", "tax_registration_required", "period_closed", "erp_rejected", "duplicate_receivable", "opening_line_immutable", "erp_requires_supplier_reference", "supplier_fields_only_for_payable", "invalid_bill_reference", "invalid_due_date", "too_many_bank_accounts"] as const
export type OpeningReason = (typeof OPENING_REASONS)[number]
const refuse = (code: "conflict" | "invalid_input" | "unprocessable", message: string, reason: OpeningReason, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })

const SUPPLIER_ID_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const AMOUNT_RE = /^\d{1,12}\.\d{3}$/
export function toFils(amount: unknown): bigint | null {
  if (typeof amount !== "string" || !AMOUNT_RE.test(amount)) return null
  const v = BigInt(amount.replace(".", ""))
  return v > 0n ? v : null
}
export const fromFils = (f: bigint): string => {
  const neg = f < 0n
  const a = (neg ? -f : f).toString().padStart(4, "0")
  return `${neg ? "-" : ""}${a.slice(0, -3)}.${a.slice(-3)}`
}

export const OpeningLineInput = z.object({
  kind: z.enum(OPENING_KINDS),
  reference: z.string().trim().min(1).max(64),
  amount: z.string().max(20),
  side: z.enum(["debit", "credit"]).optional(),
  order_id: z.string().trim().min(8).max(96).optional(),
  /** Payables only: the supplier of the bill (the reference is its bill number), its name and the due date. */
  supplier_id: z.string().trim().regex(SUPPLIER_ID_RE).optional(),
  supplier_name: z.string().trim().min(1).max(140).regex(/^[^\u0000-\u001f]+$/).optional(),
  due_date: z.string().max(10).optional(),
}).strict()
export const OpeningSetInput = z.object({ as_of: z.string().max(10), lines: z.array(OpeningLineInput).min(1).max(200), send_receivables: z.boolean().optional(), send_ledger_balances: z.boolean().optional() }).strict()
export type OpeningSet = z.infer<typeof OpeningSetInput>

/** `qualifier` (a payable's supplier id) is part of the key only when given, so every earlier line id is unchanged. */
export const openingLineId = (tenantId: string, kind: string, reference: string, asOf: string, qualifier?: string | null) =>
  "ob_" + crypto.createHash("sha256").update([tenantId, kind, reference.trim().toLowerCase(), asOf, ...(qualifier ? [qualifier.trim().toLowerCase()] : [])].join("\u0000"), "utf8").digest("hex").slice(0, 32)

/** ERP event ids: one opening.payable per line, one opening.balance per business and date (a repeat is a no-op at the outbox and at ERP). */
export const openingPayableEventId = (lineId: string) => `${lineId}:payable`
export const openingBalanceEventId = (tenantId: string, asOf: string) => "ob_" + crypto.createHash("sha256").update([tenantId, asOf, "balance"].join("\u0000"), "utf8").digest("hex").slice(0, 32) + ":balance"

/** ERP takes 2 to 50 lines in one opening.balance. With the equity line and one cash total, at most 48 distinct bank references can ever fit, whichever are registered accounts. */
export const OPENING_MAX_BANK_REFERENCES = 48

export type PreparedLine = { line_id: string; kind: OpeningKind; side: Side; reference: string; as_of: string; amount: string; fils: bigint; order_id: string | null; supplier_id: string | null; supplier_name: string | null; due_date: string | null; status: "captured" | "held"; held_reason: OpeningReason | null }
export type Balance = { debits: string; credits: string; difference: string; balanced: boolean; suggested_equity: { side: Side; amount: string } | null }

/** Pure: validates a set and returns its lines with their ERP state, or throws a refusal. No I/O. */
export function prepareOpeningSet(tenantId: string, set: OpeningSet, today: string): { lines: PreparedLine[]; balance: Balance } {
  if (!validDate(set.as_of) || set.as_of > today) throw refuse("invalid_input", "as_of must be a real date, not in the future", "invalid_as_of")
  const seen = new Set<string>()
  const orders = new Set<string>()
  const lines: PreparedLine[] = []
  let d = 0n
  let c = 0n
  for (const [i, l] of set.lines.entries()) {
    const fils = toFils(l.amount)
    if (fils === null) throw refuse("invalid_input", `lines[${i}].amount must be a positive decimal string with exactly 3 decimals, such as 125.500`, "invalid_amount", { index: i })
    let side: Side
    if (l.kind === "opening_equity") {
      if (!l.side) throw refuse("invalid_input", `lines[${i}].side is required for opening_equity`, "equity_side_required", { index: i })
      side = l.side
    } else {
      if (l.side && l.side !== KIND_SIDE[l.kind]) throw refuse("invalid_input", `lines[${i}].side is fixed for ${l.kind}`, "side_not_allowed", { index: i })
      side = KIND_SIDE[l.kind]
    }
    if (l.order_id && l.kind !== "receivable") throw refuse("invalid_input", `lines[${i}].order_id applies to receivables only`, "order_id_only_for_receivable", { index: i })
    if (l.order_id) {
      if (orders.has(l.order_id)) throw refuse("unprocessable", `lines[${i}] repeats the order of an earlier line: one opening receivable per order`, "duplicate_receivable", { index: i, order_id: l.order_id })
      orders.add(l.order_id)
    }
    if ((l.supplier_id || l.supplier_name || l.due_date) && l.kind !== "payable") throw refuse("invalid_input", `lines[${i}].supplier_id, supplier_name and due_date apply to payables only`, "supplier_fields_only_for_payable", { index: i })
    if (l.due_date !== undefined && (!validDate(l.due_date) || l.due_date < set.as_of)) throw refuse("invalid_input", `lines[${i}].due_date must be a real date, not before as_of`, "invalid_due_date", { index: i })
    if (l.supplier_id && !SUPPLIER_ID_RE.test(l.reference)) throw refuse("invalid_input", `lines[${i}].reference is the bill number sent to accounting: 1 to 64 letters, digits and . _ : @ -`, "invalid_bill_reference", { index: i })
    const line_id = openingLineId(tenantId, l.kind, l.reference, set.as_of, l.kind === "payable" ? l.supplier_id : null)
    if (seen.has(line_id)) throw refuse("invalid_input", `lines[${i}] repeats the kind and reference of an earlier line`, "duplicate_line", { index: i })
    seen.add(line_id)
    if (side === "debit") d += fils
    else c += fils
    const held_reason: OpeningReason | null = l.kind === "receivable" ? (l.order_id ? null : "erp_requires_order_reference") : l.kind === "payable" ? (l.supplier_id ? null : "erp_requires_supplier_reference") : l.kind === "bank" || l.kind === "cash" ? null : "erp_event_not_available"
    lines.push({ line_id, kind: l.kind, side, reference: l.reference, as_of: set.as_of, amount: fromFils(fils), fils, order_id: l.order_id ?? null, supplier_id: l.supplier_id ?? null, supplier_name: l.supplier_name ?? null, due_date: l.due_date ?? null, status: held_reason ? "held" : "captured", held_reason })
  }
  const bankRefs = new Set(lines.filter((l) => l.kind === "bank").map((l) => l.reference))
  if (bankRefs.size > OPENING_MAX_BANK_REFERENCES) throw refuse("unprocessable", `At most ${OPENING_MAX_BANK_REFERENCES} distinct bank references fit in one opening balance event (accounting takes 2 to 50 lines); group the smaller accounts`, "too_many_bank_accounts", { distinct_bank_references: bankRefs.size, max: OPENING_MAX_BANK_REFERENCES })
  const diff = d - c
  const balance: Balance = { debits: fromFils(d), credits: fromFils(c), difference: fromFils(diff < 0n ? -diff : diff), balanced: diff === 0n, suggested_equity: diff === 0n ? null : { side: diff > 0n ? "credit" : "debit", amount: fromFils(diff < 0n ? -diff : diff) } }
  if (!balance.balanced) throw refuse("unprocessable", "The opening balances do not balance: debits and credits must be equal", "opening_balances_unbalanced", { ...balance })
  return { lines, balance }
}

const svc = (c: any) => c.resolve(ERP_MODULE)
/** A stored line holds other values than the line being captured (the key is the same). */
const differs = (e: any, l: PreparedLine) => e.amount !== l.amount || e.side !== l.side || (e.order_id ?? null) !== l.order_id || (e.supplier_id ?? null) !== l.supplier_id || (e.supplier_name ?? null) !== l.supplier_name || (e.due_date ?? null) !== l.due_date

/**
 * The only places that change or remove a stored line. A line that was sent to the ledger (status `sent`, or an event id) is
 * immutable: its kind, side, reference, date, amount and order are never rewritten and it is never deleted. Only the ledger's
 * answer (status, held_reason, event_id) may be recorded on it, and only by the sync and the sender below.
 */
const STATUS_KEYS = new Set(["status", "held_reason", "event_id"])
const isSent = (r: any) => r?.status === "sent" || !!r?.event_id
async function updateOpeningLine(c: any, row: any, patch: Record<string, unknown>) {
  const bad = Object.keys(patch).filter((k) => !STATUS_KEYS.has(k))
  if (bad.length && isSent(row)) throw refuse("conflict", "A sent opening balance can no longer be changed", "opening_line_immutable", { fields: bad })
  if (bad.length) throw refuse("conflict", "Opening balance values are never rewritten; only their status is recorded", "opening_line_immutable", { fields: bad })
  return svc(c).updateErpOpeningBalances({ id: row.id, ...patch })
}
async function deleteOpeningLines(c: any, rows: any[]) {
  if (rows.some(isSent)) throw refuse("conflict", "A sent opening balance can no longer be removed", "opening_line_immutable")
  return svc(c).deleteErpOpeningBalances(rows.map((r) => r.id))
}
export const __openingGuards = { updateOpeningLine, deleteOpeningLines }
const publicLine = (r: any) => ({ id: r.line_id, kind: r.kind, side: r.side, reference: r.reference, as_of: r.as_of, amount: r.amount, order_id: r.order_id ?? null, ...(r.supplier_id ? { supplier_id: r.supplier_id as string, supplier_name: (r.supplier_name ?? null) as string | null, due_date: (r.due_date ?? null) as string | null } : {}), status: r.status, held_reason: r.held_reason ?? null })
export type OpeningLineView = ReturnType<typeof publicLine>

/** Every captured line of the business (tenant-scoped query), oldest first. */
export const OPENING_LIST_LIMIT = 1000
export async function listOpeningPage(c: any, tenantId: string): Promise<{ rows: any[]; truncated: boolean }> {
  const rows = await svc(c).listErpOpeningBalances({ tenant_id: tenantId }, { take: OPENING_LIST_LIMIT + 1, order: { created_at: "ASC", id: "ASC" } })
  return { rows: rows.slice(0, OPENING_LIST_LIMIT), truncated: rows.length > OPENING_LIST_LIMIT }
}
export const listOpeningLines = async (c: any, tenantId: string): Promise<any[]> => (await listOpeningPage(c, tenantId)).rows

/**
 * The ERP's answer to a sent line, in the merchant's terms. A line whose event the ledger holds or refused (for example
 * tax_registration_unknown or tax_registration_required, the tax registration answers of the ledger, or a closed period) is shown
 * `held` with that reason; when the event is applied or pending again it is `sent`. Reasons are a closed list; anything else is
 * `erp_rejected`. Reads the business's own outbox rows; persists the change.
 */
export function openingHoldReasonOf(raw: unknown): OpeningReason {
  const last = String(raw ?? "").split(":").pop() ?? ""
  if (last === "closed_period" || last === "period_closed") return "period_closed"
  if (last === "tax_registration_unknown" || last === "tax_registration_required") return last
  return "erp_rejected"
}
export async function syncOpeningFromOutbox(c: any, tenantId: string, rows: any[]): Promise<any[]> {
  const withEvent = rows.filter((r) => r.event_id && (r.status === "sent" || (r.status === "held" && r.event_id)))
  if (!withEvent.length) return rows
  const { rows: ob } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select event_id, status, last_error_reason from foulad_erp_outbox where tenant_id = ? and deleted_at is null and event_id = any(?)`, [tenantId, withEvent.map((r) => r.event_id)])
  const by = new Map<string, any>(ob.map((x: any) => [x.event_id, x]))
  const out: any[] = []
  for (const r of rows) {
    const x = r.event_id ? by.get(r.event_id) : null
    if (!x) { out.push(r); continue }
    let next: any = null
    if ((x.status === "held" || x.status === "failed_permanent") && !(r.status === "held" && r.held_reason === openingHoldReasonOf(x.last_error_reason))) next = { status: "held", held_reason: openingHoldReasonOf(x.last_error_reason) }
    else if ((x.status === "pending" || x.status === "sent" || x.status === "applied") && r.status === "held" && r.event_id) next = { status: "sent", held_reason: null }
    if (next) {
      try { await updateOpeningLine(c, r, next) } catch { /* a read never fails on the sync */ }
      out.push({ ...r, ...next })
    } else out.push(r)
  }
  return out
}

/** Opening balances may be captured only before the books carry real postings or the ledger is active (pre-ledger skipped rows are the receivables' input and do not count). */
export type OpeningLock = { locked: boolean; reason: "postings_exist" | "ledger_active" | null }
export async function openingLockOf(c: any, tenantId: string, row?: any | null): Promise<OpeningLock> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status <> 'skipped'`, [tenantId])
  if ((rows[0]?.n ?? 0) > 0) return { locked: true, reason: "postings_exist" }
  const r = row === undefined ? await erpBusinessOf(c, tenantId) : row
  if (r?.state === "ready") return { locked: true, reason: "ledger_active" }
  return { locked: false, reason: null }
}

export type OpeningSummary = {
  total: number; captured: number; held: number; sent: number
  state: "not_started" | "captured" | "sent"
  debits: string; credits: string; balanced: boolean
  by_kind: Record<string, number>
  held_reasons: Record<string, number>
  /** True when more lines exist than were read (never with the one-set rule, which caps a business at 200 lines). */
  truncated: boolean
}
/** Pure summary of stored rows. */
export function summariseOpening(rows: any[], truncated = false): OpeningSummary {
  let d = 0n
  let c = 0n
  const by_kind: Record<string, number> = {}
  const held_reasons: Record<string, number> = {}
  const n = { captured: 0, held: 0, sent: 0 }
  for (const r of rows) {
    const f = toFils(r.amount) ?? 0n
    if (r.side === "debit") d += f
    else c += f
    by_kind[r.kind] = (by_kind[r.kind] ?? 0) + 1
    if (r.status in n) n[r.status as keyof typeof n] += 1
    if (r.status === "held" && r.held_reason) held_reasons[r.held_reason] = (held_reasons[r.held_reason] ?? 0) + 1
  }
  return { total: rows.length, ...n, state: rows.length === 0 ? "not_started" : n.captured === 0 && n.held === 0 ? "sent" : "captured", debits: fromFils(d), credits: fromFils(c), balanced: d === c, by_kind, held_reasons, truncated }
}

export type CaptureLineResult = OpeningLineView & { result: "created" | "exists" | "would_create" }

/**
 * Captures a balanced set. dry_run validates and reports without writing. A line whose key exists with the same values is
 * `exists`; the same key with another amount, kind side or order reference is 409 opening_balance_conflict and nothing of the set
 * is written. With `send_receivables` the lines that can be sent (a receivable with an order_id of a pre-ledger order, an active
 * ledger and started books) are enqueued as opening.receivable (same event id as the order import, so it is never sent twice).
 */
export async function captureOpeningBalances(c: any, tenantId: string, set: OpeningSet, actor: ErpActor & { id?: string | null }, opts: { dry_run?: boolean; books_start_date?: string | null } = {}, env: NodeJS.ProcessEnv = process.env) {
  if (!accountingSetupWritesEnabled(env)) throw refuse("conflict", "Capturing opening balances is not enabled", "accounting_setup_writes_disabled")
  const tenant = (await c.resolve(require("../../modules/tenant").TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 }))[0]
  if (!tenant) throw new FouladError("not_found", "Business not found")
  const { lines, balance } = prepareOpeningSet(tenantId, set, localDate(new Date(), tenant.timezone || undefined))
  const all = (await listOpeningPage(c, tenantId)).rows
  const existing = new Map<string, any>(all.filter((r: any) => lines.some((l) => l.line_id === r.line_id)).map((r: any) => [r.line_id, r]))
  // One opening set per business: once lines exist, only the very same set (a repeat) is accepted. A second set, another date or
  // an extra line would make Core record more than the ledger holds.
  if (all.length) {
    if (all.length !== lines.length || all.some((r: any) => !lines.some((l) => l.line_id === r.line_id))) throw refuse("conflict", "This business already has its opening balances; only the same set can be repeated", "opening_set_already_captured", { as_of: all[0].as_of })
  } else {
    const row = await erpBusinessOf(c, tenantId)
    const lock = await openingLockOf(c, tenantId, row)
    if (lock.locked) throw refuse("conflict", "Opening balances can no longer be captured: the books have started posting", "opening_balances_locked", { lock_reason: lock.reason })
    const expected = openingAsOfFor(opts.books_start_date ?? booksStartDateOf(tenant, row))
    if (!expected) throw refuse("unprocessable", "Set the books start date first: opening balances are stated as of the day before it", "books_start_required")
    if (set.as_of !== expected) throw refuse("unprocessable", `as_of must be ${expected}, the day before the books start`, "as_of_not_books_start", { expected_as_of: expected })
  }
  // One opening receivable per order: not already in this business under another line, nor already sent through the order import.
  const orderLines = lines.filter((l) => l.order_id && !existing.has(l.line_id))
  if (orderLines.length) {
    const ids = orderLines.map((l) => l.order_id as string)
    const clash = all.find((r: any) => r.order_id && ids.includes(r.order_id))
    if (clash) throw refuse("conflict", "This order already has an opening receivable", "duplicate_receivable", { order_id: clash.order_id })
    for (const id of ids) {
      if (await findByEventId(c, openingEventId(id))) throw refuse("conflict", "This order already has an opening receivable", "duplicate_receivable", { order_id: id })
    }
  }
  for (const l of lines) {
    const e = existing.get(l.line_id)
    if (e && differs(e, l)) throw refuse("conflict", "An opening balance with this kind, reference and date already exists with different values", "opening_balance_conflict", { reference: l.reference, kind: l.kind })
  }
  const results: CaptureLineResult[] = []
  const missing = lines.filter((l) => !existing.has(l.line_id))
  const created = new Map<string, any>()
  if (missing.length && !opts.dry_run) {
    // One array call: the service inserts the whole set in one transaction, so a failure writes none of it.
    const input = missing.map((l) => ({ tenant_id: tenantId, line_id: l.line_id, kind: l.kind, side: l.side, reference: l.reference, as_of: l.as_of, amount: l.amount, order_id: l.order_id, supplier_id: l.supplier_id, supplier_name: l.supplier_name, due_date: l.due_date, status: l.status, held_reason: l.held_reason, created_by: actor.id ?? null }))
    try {
      for (const r of await svc(c).createErpOpeningBalances(input)) created.set(r.line_id, r)
    } catch (err) {
      // A concurrent capture of the same keys won the unique index: read what is there; any difference is still a conflict.
      const again = new Map<string, any>((await svc(c).listErpOpeningBalances({ tenant_id: tenantId, line_id: missing.map((l) => l.line_id) }, { take: missing.length })).map((r: any) => [r.line_id, r]))
      if (again.size !== missing.length) {
        // The unique index on (business, order) refuses a second line for one order, whichever capture got there first.
        const orders = missing.filter((l) => l.order_id).map((l) => l.order_id as string)
        if (orders.length && (await svc(c).listErpOpeningBalances({ tenant_id: tenantId, order_id: orders }, { take: 1 })).length) throw refuse("conflict", "This order already has an opening receivable", "duplicate_receivable")
        throw err
      }
      for (const l of missing) {
        const e = again.get(l.line_id)
        if (differs(e, l)) throw refuse("conflict", "An opening balance with this kind, reference and date already exists with different values", "opening_balance_conflict", { reference: l.reference, kind: l.kind })
        existing.set(l.line_id, e)
      }
    }
    // Two first captures of different sets can both pass the check above: if lines outside this set now exist, take ours back.
    if (created.size && (await listOpeningPage(c, tenantId)).rows.some((r: any) => !lines.some((l) => l.line_id === r.line_id))) {
      await deleteOpeningLines(c, [...created.values()])
      throw refuse("conflict", "This business already has its opening balances; only the same set can be repeated", "opening_set_already_captured")
    }
  }
  for (const l of lines) {
    const e = existing.get(l.line_id)
    if (e) results.push({ ...publicLine(e), result: "exists" })
    else if (created.has(l.line_id)) results.push({ ...publicLine(created.get(l.line_id)), result: "created" })
    else results.push({ ...publicLine({ ...l }), result: "would_create" })
  }
  let sent: Awaited<ReturnType<typeof sendOpeningReceivables>> | null = null
  if (set.send_receivables && !opts.dry_run) sent = await sendOpeningReceivables(c, tenantId, actor, {}, env)
  let sentLedger: Awaited<ReturnType<typeof sendOpeningLedger>> | null = null
  if (set.send_ledger_balances && !opts.dry_run) sentLedger = await sendOpeningLedger(c, tenantId, actor, {}, env)
  return { dry_run: !!opts.dry_run, as_of: set.as_of, balance, created: results.filter((r) => r.result === "created").length, existing: results.filter((r) => r.result === "exists").length, would_create: results.filter((r) => r.result === "would_create").length, held: results.filter((r) => r.status === "held").length, lines: results, sent_receivables: sent, sent_ledger_balances: sentLedger, beta: true }
}

/**
 * The emitter: delegates to the existing order import (erp/opening.ts importOpeningReceivables), so the ONE event
 * `opening.receivable` (id `ord_<order>:opening`) always carries the same content whichever path sends it: the order's own
 * customer, date and amount (total less paid before the books). The import only considers the business's pre-ledger orders, which
 * ties the order id to the tenant. A captured receivable line is sent only when the amount the import computes equals the amount
 * the merchant captured; otherwise it stays captured (`amount_differs_from_order`) and nothing is sent for it. A line becomes
 * `sent` only when the event was enqueued or already exists. Needs an active ledger and started books (the import's own gates).
 */
export async function sendOpeningReceivables(c: any, tenantId: string, actor: ErpActor, opts: { dry_run?: boolean } = {}, env: NodeJS.ProcessEnv = process.env) {
  type R = { id: string; status: "sent" | "would_send" | "exists" | "skipped"; reason?: OpeningReason }
  let lines: any[] = []
  const done = (results: R[], blocked: OpeningReason | null = null) => {
    const n = (x: string) => results.filter((r) => r.status === x).length
    return { dry_run: !!opts.dry_run, sent: n("sent"), would_send: n("would_send"), skipped: n("skipped"), results, blocked, has_more: lines.length >= 200 }
  }
  lines = (await svc(c).listErpOpeningBalances({ tenant_id: tenantId, kind: "receivable", status: "captured" }, { take: 200, order: { created_at: "ASC", id: "ASC" } })).filter((r: any) => r.order_id)
  if (!lines.length) return done([])
  const orderIds = [...new Set<string>(lines.map((r: any) => String(r.order_id)))]
  const call = async (dry: boolean, ids: string[]) => {
    try {
      return { r: await importOpeningReceivables(c, tenantId, actor, { dry_run: dry, order_ids: ids, limit: 200 }, env) }
    } catch (e: any) {
      const reason = e?.details?.reason
      if (reason === "erp_not_active" || reason === "books_not_started") return { blocked: reason as OpeningReason }
      throw e
    }
  }
  const dry = await call(true, orderIds)
  if ("blocked" in dry) return done([], dry.blocked)
  const byOrder = new Map<string, any>(dry.r!.results.map((x: any) => [x.order_id, x]))
  const results: R[] = []
  const go: string[] = []
  for (const l of lines) {
    const x = byOrder.get(l.order_id)
    if (!x) results.push({ id: l.line_id, status: "skipped", reason: "order_not_pre_ledger" })
    else if (x.status === "skipped") results.push({ id: l.line_id, status: "skipped", reason: "order_not_pre_ledger" })
    else if (x.status === "exists") {
      if (!opts.dry_run) await updateOpeningLine(c, l, { status: "sent", event_id: x.event_id ?? null })
      results.push({ id: l.line_id, status: "exists" })
    } else if (x.amount !== l.amount) results.push({ id: l.line_id, status: "skipped", reason: "amount_differs_from_order" })
    else if (opts.dry_run) results.push({ id: l.line_id, status: "would_send" })
    else go.push(String(l.order_id))
  }
  if (go.length) {
    const applied = await call(false, go)
    if ("blocked" in applied) return done(results, applied.blocked)
    const sent = new Map<string, any>(applied.r!.results.map((x: any) => [x.order_id, x]))
    for (const l of lines.filter((x: any) => go.includes(String(x.order_id)))) {
      const x = sent.get(l.order_id)
      if (x && (x.status === "sent" || x.status === "exists")) {
        await updateOpeningLine(c, l, { status: "sent", event_id: x.event_id ?? null })
        results.push({ id: l.line_id, status: x.status === "exists" ? "exists" : "sent" })
      } else results.push({ id: l.line_id, status: "skipped", reason: "order_not_pre_ledger" })
    }
  }
  return done(results)
}

/** The summary and the lines of the business (read-only; lines are the merchant's own entries). */
export async function openingBalancesOf(c: any, tenantId: string) {
  const page = await listOpeningPage(c, tenantId)
  const rows = await syncOpeningFromOutbox(c, tenantId, page.rows)
  return { summary: summariseOpening(rows, page.truncated), lines: rows.map(publicLine), beta: true }
}

/** Pure: the opening.payable of a captured payable line. */
export function buildOpeningPayableEvent(row: any) {
  return { type: "opening.payable" as const, event_id: openingPayableEventId(row.line_id), date: row.as_of as string, supplier_id: row.supplier_id as string, ...(row.supplier_name ? { supplier_name: row.supplier_name as string } : {}), bill_no: row.reference as string, amount: Number(row.amount), ...(row.due_date ? { due_date: row.due_date as string } : {}) }
}

/**
 * Pure: the ONE opening.balance of a set's bank and cash lines. Bank lines whose reference is a bank account code recorded for the
 * business (`registeredBankCodes`) go to that account; the others are one total on the default bank account; cash is one total. The
 * equity side is Opening Balance Equity for exactly the sum of bank and cash (the other captured kinds post against it through their
 * own events), so the event always balances in exact thousandths. Sums are in integer fils.
 */
export function buildOpeningBalanceEvent(tenantId: string, rows: any[], registeredBankCodes: Set<string>) {
  let uncoded = 0n, cash = 0n, total = 0n
  const coded = new Map<string, bigint>()
  for (const r of rows) {
    const f = toFils(r.amount) ?? 0n
    total += f
    if (r.kind === "cash") cash += f
    else if (registeredBankCodes.has(r.reference)) coded.set(r.reference, (coded.get(r.reference) ?? 0n) + f)
    else uncoded += f
  }
  const num = (f: bigint) => Number(fromFils(f))
  const lines: Record<string, unknown>[] = [
    ...(uncoded > 0n ? [{ kind: "bank", amount: num(uncoded) }] : []),
    ...[...coded.entries()].map(([code, f]) => ({ kind: "bank", amount: num(f), bank_account_code: code })),
    ...(cash > 0n ? [{ kind: "cash", amount: num(cash) }] : []),
    { kind: "equity", amount: num(total), equity_account: "opening_balance_equity" },
  ]
  return { type: "opening.balance" as const, event_id: openingBalanceEventId(tenantId, rows[0].as_of), date: rows[0].as_of as string, lines }
}

/**
 * The emitter of the other two opening events of the ERP contract (erp-accounting-setup.md): `opening.payable` per payable line that
 * carries a supplier, and ONE `opening.balance` for the bank and cash lines. Same gates as the receivable import (an eligible ERP
 * business and started books; nothing is enqueued otherwise, `blocked` says why), through the same outbox (so the hold on an unknown VAT
 * registration, the closed-period hold and retries behave as for every event). A line becomes `sent` only when its event was enqueued or
 * already exists. `dry_run` changes nothing.
 */
export async function sendOpeningLedger(c: any, tenantId: string, actor: ErpActor, opts: { dry_run?: boolean } = {}, env: NodeJS.ProcessEnv = process.env) {
  type R = { id: string; status: "sent" | "would_send" | "exists" | "skipped"; reason?: OpeningReason; event_id?: string }
  const results: R[] = []
  const done = (blocked: OpeningReason | null = null) => {
    const n = (x: string) => results.filter((r) => r.status === x).length
    return { dry_run: !!opts.dry_run, sent: n("sent"), would_send: n("would_send"), skipped: n("skipped"), results, blocked }
  }
  const rows: any[] = await svc(c).listErpOpeningBalances({ tenant_id: tenantId, kind: ["payable", "bank", "cash"], status: "captured" }, { take: 200, order: { created_at: "ASC", id: "ASC" } })
  if (!rows.length) return done()
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return done("erp_not_active")
  const biz = await erpBusinessOf(c, tenantId)
  if (!biz?.books_start_at) return done("books_not_started")
  const mark = async (row: any, eventId: string) => { if (!opts.dry_run) await updateOpeningLine(c, row, { status: "sent", event_id: eventId }) }
  const enqueue = async (type: "opening.payable" | "opening.balance", event: any, sourceId: string, dependsOn: string[], group: any[]) => {
    const violation = erpContractViolation(event)
    if (violation) { for (const g of group) results.push({ id: g.line_id, status: "skipped", reason: "erp_rejected" }); return }
    if (await findByEventId(c, event.event_id)) { for (const g of group) { await mark(g, event.event_id); results.push({ id: g.line_id, status: "exists", event_id: event.event_id }) } return }
    if (opts.dry_run) { for (const g of group) results.push({ id: g.line_id, status: "would_send", event_id: event.event_id }); return }
    const r = settleDeterministic(c, await enqueueErpEvent(c, { tenantId, type, eventId: event.event_id, sourceId, event, actor, dependsOn, meta: { core: { as_of: event.date, lines: group.map((g) => g.line_id) } } }, env), "opening balance")
    if (r.status === "skipped") { for (const g of group) results.push({ id: g.line_id, status: "skipped", reason: "erp_not_active" }); return }
    for (const g of group) { await mark(g, event.event_id); results.push({ id: g.line_id, status: r.status === "exists" ? "exists" : "sent", event_id: event.event_id }) }
  }
  for (const r of rows.filter((x) => x.kind === "payable")) {
    if (!r.supplier_id) { results.push({ id: r.line_id, status: "skipped", reason: "erp_requires_supplier_reference" }); continue }
    const master = await latestSupplierEvent(c, tenantId, r.supplier_id)
    await enqueue("opening.payable", buildOpeningPayableEvent(r), r.line_id, master ? [master.event_id] : [], [r])
  }
  const bankCash = rows.filter((x) => x.kind === "bank" || x.kind === "cash")
  if (bankCash.length) {
    const refs = [...new Set<string>(bankCash.filter((x) => x.kind === "bank").map((x) => x.reference))]
    const { rows: accounts } = refs.length
      ? await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select event_id, payload->>'code' as code from foulad_erp_outbox where tenant_id = ? and type = 'bank_account.upserted' and deleted_at is null and status <> 'failed_permanent' and payload->>'code' = any(?)`, [tenantId, refs])
      : { rows: [] as any[] }
    const byCode = new Map<string, string>(accounts.map((a: any) => [a.code, a.event_id]))
    const event = buildOpeningBalanceEvent(tenantId, bankCash, new Set(byCode.keys()))
    const deps = [...new Set((event.lines as any[]).filter((l) => l.bank_account_code).map((l) => byCode.get(l.bank_account_code as string)!))]
    await enqueue("opening.balance", event, event.event_id, deps, bankCash)
  }
  return done()
}
