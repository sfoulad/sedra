import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { roleIn } from "../authz"
import { FouladError } from "../errors"
import { erpContractViolation, localDate } from "./events"
import { actorFrom, enqueueErpEvent, erpEligible, filedPeriodOf, findByEventId } from "./outbox"
import { CLEARABLE_TYPES, alreadyCleared } from "./purchasing"
import {
  ALLOCATION_EVENT_TYPES, LIVE, bankAllocationEnabled, bankItemsLockKey, erpStateOf, foldAllocations, itemsOf, milliOfStored, moneyOf, requireBankAllocation, svcRows, totalsOf,
  type AllocationEventType, type Db, type FoldedAllocation,
} from "./bank-allocation-state"

export { ALLOCATION_EVENT_TYPES, foldAllocations, totalsOf, moneyOf }
export type { AllocationEventType }

/**
 * Bank statement allocation (contracts issue 39, FINAL v1; docs/contracts/bank-allocation.md). A statement line is matched to one or
 * more bank items by three immutable ERP outbox events: bank.allocated, bank.allocation_corrected (ONE atomic event that replaces a
 * version) and bank.allocation_reversed. Core keeps NO new table: the state of every line and allocation is the fold of the business's own
 * outbox rows (statement imports, allocation events; failed and held rows are kept and shown, never dropped). ERP is the system of record.
 *
 * AMOUNT RULE (ERPNext native, Cloud Guardian decision 2026-12-22): taken item by item in the order sent, an item amount equals the lesser of
 * what is left of the statement line and what is left of the item. Anything else is refused BEFORE it is enqueued: `item_over_allocated` or
 * `line_over_allocated` above the lesser, `amount_not_expressible` below it. ERP asserts the same (`bank_alloc_amount_mismatch`, a backstop).
 *
 * Default OFF: SEDRA_ERP_BANK_ALLOCATION gates preview, handler, the enqueue and both reads. Money is handled in thousandths (BHD) as integers.
 */
/** Machine codes of the contract (ERP answers some; Core mirrors the ones it can check from its own records). */
export const ALLOCATION_CODES = ["unknown_line", "unknown_item", "line_over_allocated", "item_over_allocated", "direction_mismatch", "wrong_account", "period_closed", "allocation_not_latest", "allocation_reversed", "duplicate_allocation", "event_id_reused", "bank_allocation_disabled", "bank_alloc_amount_mismatch", "bank_alloc_refused"] as const

/** Item types by the side of the bank movement they belong to. payment.reversed reverses a receipt, so it is a money-out item (ERP decides the side from the document). */
const DEPOSIT_TYPES = ["payment.captured", "deposit.received", "payout.settled"]
export const itemDirection = (type: string): "deposit" | "withdrawal" => (DEPOSIT_TYPES.includes(type) ? "deposit" : "withdrawal")

export const allocatedEventId = (allocationId: string) => `alloc_${allocationId}:v1`
export const correctedEventId = (allocationId: string, version: number) => `alloc_${allocationId}:v${version}`
export const allocationReversedEventId = (allocationId: string) => `alloc_${allocationId}:reversed`
export const allocationIdFor = (tenantId: string, actor: { type: string; id: string }, key: string) =>
  `alc_${crypto.createHash("sha256").update(`${tenantId}|${actor.type}:${actor.id}|bank-allocation|${key}`, "utf8").digest("hex").slice(0, 24)}`

/* ------------------------------------------------------------------ money */

const unprocessable = (reason: string, message: string, extra: Record<string, unknown> = {}) => new FouladError("unprocessable", message, { reason, ...extra })

/** "12", "12.5" or "12.500" to thousandths. invalid_amount for anything but a positive decimal, too_many_decimals above 3 places. */
export function milliOf(v: unknown, field: string): number {
  const s = typeof v === "string" ? v.trim() : ""
  if (!/^\d{1,9}(\.\d+)?$/.test(s)) throw unprocessable("invalid_amount", `${field}: a positive decimal string`, { field })
  const [whole, frac = ""] = s.split(".")
  if (frac.length > 3) throw unprocessable("too_many_decimals", `${field}: at most 3 decimal places (BHD)`, { field })
  const m = Number(whole) * 1000 + Number(frac.padEnd(3, "0"))
  if (!(m > 0)) throw unprocessable("invalid_amount", `${field}: must be greater than zero`, { field })
  return m
}

/* ------------------------------------------------------------------ builders (pure) */

export type AllocationItemInput = { event_id: string; amount: string }
type Common = { allocation_id: string; bank_account_code: string; statement_line_id: string; date: string; items: AllocationItemInput[]; authorized_by_role: "manager" | "owner"; note?: string }

const cleanNote = (n: unknown) => (typeof n === "string" ? n.replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140) : "")
const normItems = (items: AllocationItemInput[]) => (Array.isArray(items) ? items : []).map((i) => ({ event_id: String(i?.event_id ?? ""), amount: moneyOf(milliOf(i?.amount, "items.amount")) }))

function check<T extends Record<string, unknown>>(ev: T): T {
  const v = erpContractViolation(ev)
  if (v) throw new FouladError("unprocessable", `ERP would refuse this record: ${v}`, { reason: "erp_contract_violation", violation: v })
  return ev
}

export function buildAllocatedEvent(i: Common) {
  const note = cleanNote(i.note)
  return check({ type: "bank.allocated", event_id: allocatedEventId(i.allocation_id), allocation_id: i.allocation_id, bank_account_code: i.bank_account_code, statement_line_id: i.statement_line_id, date: i.date, items: normItems(i.items), authorized_by_role: i.authorized_by_role, ...(note ? { note } : {}) })
}
export function buildCorrectedEvent(i: Common & { version: number; reason: string }) {
  const note = cleanNote(i.note)
  return check({
    type: "bank.allocation_corrected", event_id: correctedEventId(i.allocation_id, i.version), allocation_id: i.allocation_id, version: i.version, supersedes: i.version >= 2 ? (i.version - 1 === 1 ? allocatedEventId(i.allocation_id) : correctedEventId(i.allocation_id, i.version - 1)) : "",
    bank_account_code: i.bank_account_code, statement_line_id: i.statement_line_id, date: i.date, items: normItems(i.items), authorized_by_role: i.authorized_by_role, ...(note ? { note } : {}), reason: cleanNote(i.reason),
  })
}
export function buildAllocationReversedEvent(i: { allocation_id: string; reverses: string; reason: string; date: string; authorized_by_role: "manager" | "owner" }) {
  return check({ type: "bank.allocation_reversed", event_id: allocationReversedEventId(i.allocation_id), allocation_id: i.allocation_id, reverses: i.reverses, reason: cleanNote(i.reason), date: i.date, authorized_by_role: i.authorized_by_role })
}

const pg = (c: any): Db => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

export const parseLineId = (lineId: unknown): { statementEventId: string; index: number } | null => {
  const m = /^([A-Za-z0-9_.:-]{8,90})#(\d{1,3})$/.exec(typeof lineId === "string" ? lineId : "")
  return m ? { statementEventId: m[1], index: Number(m[2]) } : null
}

export type StatementLine = { status: string; line_id: string; bank_account_code: string; statement_event_id: string; index: number; date: string; description: string | null; reference: string | null; direction: "deposit" | "withdrawal"; amount_milli: number }

const shapeLine = (statementEventId: string, account: string, index: number, l: any): StatementLine => ({
  status: "applied", line_id: `${statementEventId}#${index}`, bank_account_code: account, statement_event_id: statementEventId, index, date: String(l?.date ?? ""),
  description: typeof l?.description === "string" ? l.description : null, reference: typeof l?.reference === "string" ? l.reference : null,
  direction: l?.deposit !== undefined && l?.deposit !== null ? "deposit" : "withdrawal", amount_milli: milliOfStored(l?.deposit ?? l?.withdrawal),
})

/** One statement line of this business, or null (unknown id, another business's statement, a dead-lettered import). */
export async function statementLineOf(db: Db, tenantId: string, lineId: unknown): Promise<StatementLine | null> {
  const p = parseLineId(lineId)
  if (!p) return null
  const { rows } = await db.raw(
    `select payload->>'bank_account_code' as account, payload->'lines'->?::int as line, status from foulad_erp_outbox
      where tenant_id = ? and event_id = ? and type = 'bank.statement_imported' and deleted_at is null and status in ('pending', 'sent', 'applied')`, [p.index, tenantId, p.statementEventId])
  const r = rows[0]
  if (!r || !r.line) return null
  return { ...shapeLine(p.statementEventId, String(r.account), p.index, svcRows(r.line)), status: String(r.status) }
}

/* ------------------------------------------------------------------ validation of one allocation */

type Plan = { items: { event_id: string; amount: string; milli: number; type: string; status: string }[]; dependsOn: string[] }

/** Event ids of rows of other (or the same) allocations that touch this line or any of these items and ERP has not applied yet. */
export function pendingDependencies(folded: Map<string, FoldedAllocation>, lineId: string, itemIds: string[]): string[] {
  const out: string[] = []
  for (const g of folded.values()) {
    const touched = new Set<string>()
    for (const v of g.versions) for (const i of itemsOf(v)) touched.add(i.event_id)
    if (!(g.line_id === lineId || itemIds.some((id) => touched.has(id)))) continue
    for (const r of g.rows) if (r.status === "pending" || r.status === "sent") out.push(r.event_id)
  }
  return out
}

const MAX_DEPENDENCIES = 50
/** The rows the new event must wait for: only what ERP has not applied yet (an applied row is already satisfied). Refused above the 50 the outbox and the exchange file allow. */
export function waitsFor(statement: { event_id: string; status: string } | null, items: { event_id: string; status: string }[], pending: string[], own: string[] = []): string[] {
  const set = new Set<string>()
  if (statement && statement.status !== "applied") set.add(statement.event_id)
  for (const i of items) if (i.status !== "applied") set.add(i.event_id)
  for (const id of [...pending, ...own]) set.add(id)
  if (set.size > MAX_DEPENDENCIES) throw new FouladError("conflict", "Too many earlier events are still waiting for accounting; try again when they are applied", { reason: "allocation_pending_dependencies", waiting: set.size })
  return [...set]
}

/**
 * The amount rule, pure (a port of ERP's judge_allocation, bank_allocation_rules.py): item by item in the order sent, with the line's room
 * falling after each item. `remainder` is what is left of the item with this allocation's own previous share already released. Throws the
 * stable code of the first refusal; returns nothing when every amount is the lesser of the line's room and the item's remainder.
 */
export function judgeAmounts(lineId: string, lineRoom: number, items: { event_id: string; amount: number; remainder: number }[]): void {
  let room = lineRoom
  for (const it of items) {
    if (it.amount > it.remainder) throw unprocessable("item_over_allocated", "An item amount is more than what is left of the item", { items: [it.event_id], item_remaining: moneyOf(Math.max(it.remainder, 0)) })
    if (it.amount > room) throw unprocessable("line_over_allocated", "The items add up to more than what is left of the statement line", { line_id: lineId, items: [it.event_id], remaining: moneyOf(Math.max(room, 0)) })
    const expected = Math.min(room, it.remainder)
    if (it.amount !== expected) {
      throw unprocessable("amount_not_expressible", "An item amount must equal the lesser of what is left of the statement line and what is left of the item", {
        items: [it.event_id], expected: moneyOf(expected), line_remaining: moneyOf(Math.max(room, 0)), item_remaining: moneyOf(Math.max(it.remainder, 0)),
      })
    }
    room -= it.amount
  }
}

/**
 * Checks the items against the line and against this business's own records (Core mirrors every rule it can; ERP re-checks). `except` is
 * the allocation being corrected: its old version is released first, exactly as ERP counts a correction. Tenant-scoped; call it under the
 * per-business lock. Item by item, in the order sent, like ERP's judge_allocation:
 *   1. an item taken by another allocation of this line is `duplicate_allocation`;
 *   2. above what is left of the item: `item_over_allocated`; above what is left of the line: `line_over_allocated`;
 *   3. anything else but the lesser of the two: `amount_not_expressible` (with the expected amount, so a client derives it).
 */
async function planItems(db: Db, tenantId: string, line: StatementLine, rawItems: AllocationItemInput[], folded: Map<string, FoldedAllocation>, except?: string): Promise<Plan> {
  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > 50) throw new FouladError("invalid_input", "items: 1 to 50 items", { field: "items" })
  const ids = rawItems.map((i) => String(i?.event_id ?? ""))
  if (new Set(ids).size !== ids.length) throw new FouladError("invalid_input", "items: each item once", { field: "items" })
  const millis = rawItems.map((i, n) => milliOf(i?.amount, `items[${n}].amount`))
  const { rows } = await db.raw(`select event_id, type, status, payload from foulad_erp_outbox where tenant_id = ? and deleted_at is null and event_id = any(?::text[])`, [tenantId, ids])
  const byId = new Map<string, any>(rows.map((r: any) => [r.event_id, r]))
  const unknown = ids.filter((id) => !byId.has(id) || !CLEARABLE_TYPES.includes(byId.get(id).type) || !["pending", "sent", "applied", "failed_permanent"].includes(byId.get(id).status))
  if (unknown.length) throw unprocessable("unknown_item", "Some items are not payments, deposits, refunds, payouts, expenses or supplier payments recorded for this business", { items: unknown.slice(0, 20) })
  const failed = ids.filter((id) => byId.get(id).status === "failed_permanent")
  if (failed.length) throw new FouladError("conflict", "Some items were refused by accounting (dead letter); fix or retry them before allocating", { reason: "item_failed", items: failed.slice(0, 20) })
  const cleared = await alreadyCleared({ resolve: () => db }, tenantId, ids, "", db)
  if (cleared.length) throw new FouladError("conflict", "Some items are already cleared by a bank clearance", { reason: "already_cleared", items: cleared.slice(0, 20) })
  const wrongSide = ids.filter((id) => itemDirection(byId.get(id).type) !== line.direction)
  if (wrongSide.length) throw unprocessable("direction_mismatch", `A ${line.direction} line can only be allocated to ${line.direction === "deposit" ? "receipts and deposits" : "payments, refunds and expenses"}`, { items: wrongSide.slice(0, 20) })
  const t = totalsOf(folded, except)
  // A voucher already on this line under another allocation is never added a second time: correct that allocation instead.
  const onLine = new Set<string>()
  for (const g of folded.values()) if (!g.reversed && g.current && g.line_id === line.line_id && g.allocation_id !== except) for (const i of itemsOf(g.current)) onLine.add(i.event_id)
  const twice = ids.filter((id) => onLine.has(id))
  if (twice.length) throw unprocessable("duplicate_allocation", "Some items are already allocated to this statement line by another allocation", { items: twice.slice(0, 20) })
  const remainders = ids.map((id) => milliOfStored(byId.get(id).payload?.amount) - (t.item.get(id) ?? 0))
  judgeAmounts(line.line_id, line.amount_milli - (t.line.get(line.line_id) ?? 0), ids.map((id, n) => ({ event_id: id, amount: millis[n], remainder: remainders[n] })))
  const plan: Plan["items"] = ids.map((id, n) => ({ event_id: id, amount: moneyOf(millis[n]), milli: millis[n], type: byId.get(id).type, status: byId.get(id).status }))
  return { items: plan, dependsOn: [] }
}

/* ------------------------------------------------------------------ writes */

type Ctx = { container: any; actor: { type: string; id: string }; tenantId: string | null; requestId: string; idempotencyKey?: string | null }
export type AllocateInput = { line_id: string; items: AllocationItemInput[]; date?: string; note?: string }
export type CorrectInput = { allocation_id: string; items: AllocationItemInput[]; date?: string; note?: string; reason: string; version?: number }
export type ReverseInput = { allocation_id: string; reason: string; date?: string; version?: number }
type Kind = "allocate" | "correct" | "reverse"

const stableJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))
const hashOf = (kind: Kind, input: unknown) => crypto.createHash("sha256").update(stableJson({ kind, input }), "utf8").digest("hex")
const idemOf = (tenantId: string, actor: { type: string; id: string }, key: string, kind: Kind) => crypto.createHash("sha256").update(`${tenantId}|${actor.type}:${actor.id}|${kind}|${key}`, "utf8").digest("hex")

function keyOf(ctx: Ctx) {
  if (!ctx.idempotencyKey) throw new FouladError("idempotency_key_required", "Write operations require an idempotency_key (8-128 chars)")
  return ctx.idempotencyKey
}

async function gate(ctx: Ctx, env: NodeJS.ProcessEnv) {
  requireBankAllocation(env)
  const g = await erpEligible(ctx.container, ctx.tenantId!, env)
  if (!g.ok) throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: g.reason })
  return g.tenant
}

const roleOf = (ctx: Ctx): "manager" | "owner" => (roleIn(ctx.actor as any, ctx.tenantId!) === "owner" ? "owner" : "manager")

function dateOf(input: string | undefined, tenant: any): string {
  const today = localDate(new Date(), tenant?.timezone || undefined)
  if (input === undefined) return today
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || Number.isNaN(Date.parse(input)) || new Date(input).toISOString().slice(0, 10) !== input) throw new FouladError("invalid_input", "date must be a real date (YYYY-MM-DD)", { field: "date" })
  if (input > today) throw new FouladError("invalid_input", "date cannot be in the future", { field: "date" })
  return input
}

/** The event date is in a VAT period already filed: refused up front with period_closed (no row is stored, so no capacity is hidden). ERP decides the other dates and answers period_closed itself. */
async function requireOpenPeriod(db: Db, tenantId: string, date: string) {
  const late = await filedPeriodOf({ resolve: () => db }, tenantId, "bank.allocated", { date })
  if (late) throw unprocessable("period_closed", "The date is inside a VAT period already filed; choose a date after it", { period_start: late.period_start, period_end: late.period_end })
}

/** An allocation held for a person (closed period, hold) is never silently reused or retried: say so. */
const heldError = (g: FoldedAllocation) => new FouladError("conflict", "An event of this allocation is held and needs a person; nothing new can be recorded on it or its statement line until it is released", { reason: "allocation_held", allocation_id: g.allocation_id, events: g.held_events.slice(0, 20) })

type Built = { type: AllocationEventType; event: Record<string, any>; dependsOn: string[]; allocationId: string; version: number; existing?: any }

/** Validates and builds the event for one write against the CURRENT state (`db`: a connection inside the per-business lock for real writes). */
async function build(ctx: Ctx, kind: Kind, input: any, tenant: any, db: Db): Promise<Built> {
  const tenantId = ctx.tenantId!
  const folded = await foldAllocations(db, tenantId)
  const role = roleOf(ctx)
  const date = dateOf(input.date, tenant)
  if (kind === "allocate") {
    const allocationId = allocationIdFor(tenantId, ctx.actor, keyOf(ctx))
    const line = await statementLineOf(db, tenantId, input.line_id)
    if (!line) throw unprocessable("unknown_line", "No statement line with this id in this business", { line_id: String(input.line_id ?? "").slice(0, 100) })
    const seen = folded.get(allocationId)
    if (seen) {
      // A replay of this allocation id: its first row is returned as is (failed and held rows are reported by the caller, never replaced).
      const first = seen.versions[0]?.row
      return { type: "bank.allocated", event: first?.payload, dependsOn: [], allocationId, version: 1, existing: first }
    }
    for (const g of folded.values()) if (g.held_events.length && (g.line_id === line.line_id || !g.line_id)) throw heldError(g)
    await requireOpenPeriod(db, tenantId, date)
    const plan = await planItems(db, tenantId, line, input.items, folded)
    const same = [...folded.values()].find((g) => !g.reversed && g.current && g.line_id === line.line_id && stableJson(itemsOf(g.current).map((i) => [i.event_id, i.milli]).sort()) === stableJson(plan.items.map((i) => [i.event_id, i.milli]).sort()))
    if (same) throw unprocessable("duplicate_allocation", "This line already has an allocation with the same items and amounts", { allocation_id: same.allocation_id })
    const event = buildAllocatedEvent({ allocation_id: allocationId, bank_account_code: line.bank_account_code, statement_line_id: line.line_id, date, items: plan.items, authorized_by_role: role, note: input.note })
    const dependsOn = waitsFor({ event_id: line.statement_event_id, status: line.status }, plan.items, pendingDependencies(folded, line.line_id, plan.items.map((i) => i.event_id)))
    return { type: "bank.allocated", event, dependsOn, allocationId, version: 1 }
  }
  const g = folded.get(String(input.allocation_id ?? ""))
  if (!g || (!g.current && !g.versions.length)) throw new FouladError("not_found", "No allocation with this id in this business", { reason: "not_found" })
  if (g.held_events.length) throw heldError(g)
  if (!g.current) throw new FouladError("conflict", "The first version of this allocation was refused by accounting; ask support to retry it, or allocate the line again", { reason: "allocation_version_failed", version: g.max_version })
  if (kind === "reverse") {
    if (g.reversed) return { type: "bank.allocation_reversed", event: g.reversal.payload, dependsOn: [], allocationId: g.allocation_id, version: g.current.version, existing: g.reversal }
    if (g.failed_reversal) throw new FouladError("conflict", "The reversal of this allocation was refused by accounting; ask support to retry it", { reason: "allocation_reversal_failed", event_id: g.failed_reversal.event_id, ...(codeOf(g.failed_reversal) ? { code: codeOf(g.failed_reversal) } : {}) })
    if (input.version !== undefined && input.version !== g.current.version) throw unprocessable("allocation_not_latest", "The allocation changed; reload it and try again", { version: g.current.version })
    await requireOpenPeriod(db, tenantId, date)
    const event = buildAllocationReversedEvent({ allocation_id: g.allocation_id, reverses: g.current.event_id, reason: input.reason, date, authorized_by_role: role })
    const dependsOn = waitsFor(null, [], pendingDependencies(folded, g.line_id, itemsOf(g.current).map((i) => i.event_id)), g.current.row.status === "applied" ? [] : [g.current.event_id])
    return { type: "bank.allocation_reversed", event, dependsOn, allocationId: g.allocation_id, version: g.current.version }
  }
  if (g.reversed) throw unprocessable("allocation_reversed", "This allocation was reversed; allocate the line again instead", { allocation_id: g.allocation_id })
  if (input.version !== undefined && input.version !== g.current.version) throw unprocessable("allocation_not_latest", "The allocation changed; reload it and try again", { version: g.current.version })
  const version = g.max_version + 1
  // A dead-lettered later version holds its event id for ever; correcting from the live version would skip a number, which the chain does not allow.
  if (version !== g.current.version + 1) throw new FouladError("conflict", "A later version of this allocation was refused by accounting; ask support to retry it", { reason: "allocation_version_failed", version: g.max_version })
  const line = await statementLineOf(db, tenantId, g.line_id)
  if (!line) throw unprocessable("unknown_line", "The statement line of this allocation is not available", { line_id: g.line_id })
  await requireOpenPeriod(db, tenantId, date)
  const plan = await planItems(db, tenantId, line, input.items, folded, g.allocation_id)
  const event = buildCorrectedEvent({ allocation_id: g.allocation_id, version, bank_account_code: line.bank_account_code, statement_line_id: line.line_id, date, items: plan.items, authorized_by_role: role, note: input.note, reason: input.reason })
  const ids = [...plan.items.map((i) => i.event_id), ...itemsOf(g.current).map((i) => i.event_id)]
  const dependsOn = waitsFor({ event_id: line.statement_event_id, status: line.status }, plan.items, pendingDependencies(folded, line.line_id, ids), g.current.row.status === "applied" ? [] : [g.current.event_id])
  return { type: "bank.allocation_corrected", event, dependsOn, allocationId: g.allocation_id, version }
}

const shapeResult = (b: { allocationId: string; version: number; type: AllocationEventType }, row: any, duplicate: boolean) => ({
  allocation_id: b.allocationId, event_id: row.event_id, ...(b.type === "bank.allocation_corrected" ? { version: b.version } : {}), state: erpStateOf(row), duplicate, beta: true,
})

/**
 * An AI assistant only proposes, and the approved action runs later as a person: a proposal therefore binds what it was shown. A correction
 * or reversal names the `version` it saw, and every proposal fixes its `date` (otherwise it would default to the day somebody approves it).
 */
function requireBoundProposal(ctx: Ctx, kind: Kind, input: any) {
  if (ctx.actor.type === "user") return
  if (kind !== "allocate" && !(Number.isInteger(input?.version) && input.version >= 1)) throw new FouladError("invalid_input", "A proposal must name the version of the allocation it was made against", { field: "version" })
  if (typeof input?.date !== "string" || !input.date) throw new FouladError("invalid_input", "A proposal must fix its date (YYYY-MM-DD); it is not defaulted to the day of approval", { field: "date" })
}

/** Side-effect-free: the validated event that would be enqueued (dry run and approval preview). */
export async function previewAllocation(ctx: Ctx, kind: Kind, input: any, env: NodeJS.ProcessEnv = process.env) {
  const tenant = await gate(ctx, env)
  requireBoundProposal(ctx, kind, input)
  const b = await build({ ...ctx, idempotencyKey: ctx.idempotencyKey ?? "preview" }, kind, input, tenant, pg(ctx.container))
  return { would_enqueue: { type: b.type, event: { ...b.event, event_id: undefined }, waits_for: b.dependsOn }, beta: true }
}

/**
 * Validates under the per-business lock, then enqueues exactly one event. The lock is the one bank.cleared takes too, so a clearance and an
 * allocation can never both take an item. Two requests with different keys cannot both pass the checks: the re-read of the state and the
 * enqueue run inside the same advisory lock. Nothing is enqueued when the business is not active or the input is refused.
 */
export async function recordAllocation(ctx: Ctx, kind: Kind, input: any, env: NodeJS.ProcessEnv = process.env) {
  const tenantId = ctx.tenantId!
  const tenant = await gate(ctx, env)
  const key = keyOf(ctx)
  const requestHash = hashOf(kind, input)
  const idem = idemOf(tenantId, ctx.actor, key, kind)
  const actor = actorFrom(`${ctx.actor.type === "api_client" ? "api_client" : ctx.actor.type}:${ctx.actor.id}`, ctx.requestId)
  const r = await pg(ctx.container).transaction!(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [bankItemsLockKey(tenantId)])
    // A replay of the same key never builds a new version: the row that key created is returned (a correction's id depends on the chain, not on the key).
    const { rows: seen } = await trx.raw(`select event_id from foulad_erp_outbox where tenant_id = ? and deleted_at is null and meta->>'idem' = ? limit 1`, [tenantId, idem])
    if (seen[0]) {
      const row = await findByEventId(ctx.container, seen[0].event_id)
      if (row) return { b: { allocationId: String(row.payload?.allocation_id ?? row.source_id), version: Number(row.payload?.version ?? 1), type: row.type as AllocationEventType }, row, duplicate: true, hashMismatch: !!row.meta?.request_hash && row.meta.request_hash !== requestHash }
    }
    const b = await build(ctx, kind, input, tenant, trx)
    if (b.existing) {
      // Reversing twice (or a replayed allocation id) is a duplicate of the existing row.
      const row = await findByEventId(ctx.container, b.existing.event_id)
      return { b, row, duplicate: true, hashMismatch: !!row?.meta?.request_hash && row.meta.idem === idem && row.meta.request_hash !== requestHash }
    }
    const e = await enqueueErpEvent(ctx.container, { tenantId, type: b.type as any, eventId: String(b.event.event_id), sourceId: b.allocationId, event: b.event, actor, dependsOn: b.dependsOn, meta: { request_hash: requestHash, idem } }, env)
    // The event id is derived for this allocation and version; the same id with other content is a reused key: never rewritten, refused.
    if (e.status === "refused") throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
    if (e.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: e.reason })
    // Held by the outbox (a period filed between the check and the enqueue): refuse, which rolls the held row back, rather than store capacity nobody can see.
    if (e.status === "created" && ["held", "skipped"].includes(e.row.status)) throw unprocessable(e.row.last_error_reason === "closed_period" ? "period_closed" : "allocation_held", "The event was held by accounting and nothing was recorded", { why: e.row.last_error_reason ?? null })
    return { b, row: e.row, duplicate: e.status === "exists", hashMismatch: false }
  })
  if (r.hashMismatch) throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
  if (r.row.status === "failed_permanent") {
    const code = codeOf(r.row)
    const violation = String(r.row.last_error_reason ?? "")
    if (!code && violation.startsWith("contract:")) throw new FouladError("unprocessable", "ERP would refuse this record", { reason: "erp_contract_violation", violation })
    throw new FouladError("conflict", "Accounting refused this event; it is shown on the allocation with its code, and support can retry it", { reason: "allocation_failed", event_id: r.row.event_id, ...(code ? { code } : {}) })
  }
  if (["held", "skipped"].includes(r.row.status)) throw heldError({ allocation_id: r.b.allocationId, held_events: [r.row.event_id] } as FoldedAllocation)
  return shapeResult(r.b, r.row, r.duplicate)
}

/* ------------------------------------------------------------------ reads */

const CURSOR = /^o:\d{1,7}$/
const decodeOffset = (cursor?: string) => {
  if (!cursor) return 0
  const s = Buffer.from(cursor, "base64url").toString("utf8")
  if (!CURSOR.test(s)) throw new FouladError("invalid_input", "cursor is not valid", { field: "cursor" })
  return Number(s.slice(2))
}
const encodeOffset = (n: number) => Buffer.from(`o:${n}`, "utf8").toString("base64url")
/** The machine code ERP answered (failed rows) or the reason a row is held (a closed period reads as period_closed). */
const codeOf = (row: any): string | undefined => {
  const state = erpStateOf(row)
  const reason = String(row.last_error_reason ?? "")
  if (state === "held") return reason === "closed_period" ? "period_closed" : reason || undefined
  if (state !== "failed") return undefined
  const last = reason.split(":").pop() ?? ""
  return (ALLOCATION_CODES as readonly string[]).includes(last) ? last : undefined
}
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null)
const disabled = { available: false, reason: "bank_allocation_disabled", beta: true, count: 0, next_cursor: null }

/** failed or held when the newest event of the chain is, so a person sees what needs support instead of a line that silently looks free. */
const attentionOf = (a: FoldedAllocation): "failed" | "held" | null => {
  if (a.held_events.length) return "held"
  const latest = a.versions[a.versions.length - 1]
  if (latest && erpStateOf(latest.row) === "failed") return "failed"
  return a.failed_reversal ? "failed" : null
}

export type StatementLinesInput = { bank_account_code?: string; state?: "open" | "partial" | "allocated"; limit?: number; cursor?: string }

/** Lines of the business's imported statements with what is allocated and left, newest line first. Without an active ledger an explicit empty state. */
export async function listStatementLines(c: any, tenantId: string, i: StatementLinesInput, env: NodeJS.ProcessEnv = process.env) {
  if (!bankAllocationEnabled(env)) return { ...disabled, lines: [] }
  const g = await erpEligible(c, tenantId, env)
  if (!g.ok) return { available: false, reason: "erp_not_active", why: g.reason, beta: true, lines: [], count: 0, next_cursor: null }
  const limit = Math.min(Math.max(i.limit ?? 50, 1), 200)
  const offset = decodeOffset(i.cursor)
  const db = pg(c)
  const folded = await foldAllocations(db, tenantId)
  const t = totalsOf(folded)
  const attention = new Map<string, number>()
  for (const a of folded.values()) if (attentionOf(a)) attention.set(a.line_id, (attention.get(a.line_id) ?? 0) + 1)
  const { rows } = await db.raw(
    `select s.event_id as statement_event_id, s.payload->>'bank_account_code' as account, (l.ord - 1)::int as idx, l.line as line
       from foulad_erp_outbox s cross join lateral jsonb_array_elements(s.payload->'lines') with ordinality as l(line, ord)
      where s.tenant_id = ? and s.type = 'bank.statement_imported' and s.deleted_at is null and s.status in ('pending', 'sent', 'applied')${i.bank_account_code ? " and s.payload->>'bank_account_code' = ?" : ""}
      order by l.line->>'date' desc, s.created_at desc, s.id desc, l.ord asc`, [tenantId, ...(i.bank_account_code ? [i.bank_account_code] : [])])
  const all = rows.map((r: any) => {
    const l = shapeLine(r.statement_event_id, r.account, r.idx, svcRows(r.line))
    const allocated = Math.min(t.line.get(l.line_id) ?? 0, l.amount_milli)
    const state = allocated <= 0 ? "open" : allocated >= l.amount_milli ? "allocated" : "partial"
    return { line_id: l.line_id, bank_account_code: l.bank_account_code, statement_event_id: l.statement_event_id, index: l.index, date: l.date, description: l.description, reference: l.reference, direction: l.direction, amount: moneyOf(l.amount_milli), currency: "BHD", allocated: moneyOf(allocated), remaining: moneyOf(l.amount_milli - allocated), state, allocation_ids: t.lineAllocations.get(l.line_id) ?? [], needs_attention: attention.get(l.line_id) ?? 0 }
  }).filter((l: any) => !i.state || l.state === i.state)
  const page = all.slice(offset, offset + limit)
  return { available: true, beta: true, count: page.length, lines: page, next_cursor: all.length > offset + limit ? encodeOffset(offset + limit) : null }
}

export type AllocationsInput = { line_id?: string; state?: "active" | "reversed" | "failed" | "held" | "all"; limit?: number; cursor?: string }

const stateOfAllocation = (a: FoldedAllocation): "active" | "reversed" | "failed" | "held" => (a.reversed ? "reversed" : a.current ? "active" : a.held_events.length ? "held" : "failed")

/**
 * Allocation history: every allocation with its versions (superseded, failed and held ones too) and its reversal, each with `erp_state`
 * (pending, applied, failed, held) and `code`. A failed or held allocation is listed, never hidden, with `attention`.
 */
export async function listAllocations(c: any, tenantId: string, i: AllocationsInput, env: NodeJS.ProcessEnv = process.env) {
  if (!bankAllocationEnabled(env)) return { ...disabled, allocations: [] }
  const g = await erpEligible(c, tenantId, env)
  if (!g.ok) return { available: false, reason: "erp_not_active", why: g.reason, beta: true, allocations: [], count: 0, next_cursor: null }
  const limit = Math.min(Math.max(i.limit ?? 50, 1), 200)
  const offset = decodeOffset(i.cursor)
  const folded = await foldAllocations(pg(c), tenantId)
  const all = [...folded.values()].filter((a) => a.rows.length && (!i.line_id || a.line_id === i.line_id)).filter((a) => (i.state ?? "all") === "all" || stateOfAllocation(a) === i.state)
    .sort((a, b) => String(iso(b.rows[0].created_at)).localeCompare(String(iso(a.rows[0].created_at))) || b.allocation_id.localeCompare(a.allocation_id))
    .map((a) => {
      const shown = a.current ?? a.versions[a.versions.length - 1] ?? null
      const p = shown?.row.payload ?? {}
      const history = [
        ...a.versions.map((v) => ({ version: v.version, event_id: v.event_id, kind: v.kind, at: iso(v.row.created_at), by: v.row.actor_id ?? null, ...(v.row.payload.reason ? { reason: v.row.payload.reason } : {}), erp_state: erpStateOf(v.row), ...(codeOf(v.row) ? { code: codeOf(v.row) } : {}) })),
        ...a.rows.filter((r) => r.type === "bank.allocation_reversed").map((r) => ({ version: a.current?.version ?? a.max_version, event_id: r.event_id, kind: "reversed", at: iso(r.created_at), by: r.actor_id ?? null, reason: r.payload.reason, erp_state: erpStateOf(r), ...(codeOf(r) ? { code: codeOf(r) } : {}) })),
      ].sort((x, y) => String(x.at).localeCompare(String(y.at)))
      const latest = history[history.length - 1]
      return {
        allocation_id: a.allocation_id, line_id: a.line_id, version: a.current?.version ?? a.max_version, state: stateOfAllocation(a),
        erp_state: latest?.erp_state ?? "pending", ...(latest && "code" in latest && latest.code ? { code: latest.code } : {}), attention: attentionOf(a),
        items: (p.items ?? []).map((it: any) => ({ event_id: it.event_id, amount: it.amount })), date: p.date ?? null, note: p.note ?? null,
        created_by: a.rows[0].actor_id ?? null, created_at: iso(a.rows[0].created_at), history,
      }
    })
  const page = all.slice(offset, offset + limit)
  return { available: true, beta: true, count: page.length, allocations: page, next_cursor: all.length > offset + limit ? encodeOffset(offset + limit) : null }
}
