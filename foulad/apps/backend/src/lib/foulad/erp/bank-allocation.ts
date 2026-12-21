import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { roleIn } from "../authz"
import { FouladError } from "../errors"
import { erpContractViolation, localDate } from "./events"
import { actorFrom, enqueueErpEvent, erpEligible, findByEventId } from "./outbox"
import { CLEARABLE_TYPES, alreadyCleared, stateOf } from "./purchasing"

/**
 * Bank statement allocation (contracts issue 39, FINAL v1; docs/contracts/bank-allocation.md). A statement line is matched to one or
 * more bank items (partial matching allowed) by three immutable ERP outbox events: bank.allocated, bank.allocation_corrected (ONE atomic
 * event that replaces a version) and bank.allocation_reversed. Core keeps NO new table: the state of every line and allocation is the
 * fold of the business's own outbox rows (statement imports, allocation events; dead letters never count). ERP is the system of record.
 *
 * Money is handled in thousandths (BHD, 3 digits) as integers and written as exact decimal strings.
 */
export const ALLOCATION_EVENT_TYPES = ["bank.allocated", "bank.allocation_corrected", "bank.allocation_reversed"] as const
export type AllocationEventType = (typeof ALLOCATION_EVENT_TYPES)[number]
/** Machine codes of the contract (ERP answers some; Core mirrors the ones it can check from its own records). */
export const ALLOCATION_CODES = ["unknown_line", "unknown_item", "line_over_allocated", "item_over_allocated", "direction_mismatch", "wrong_account", "period_closed", "allocation_not_latest", "allocation_reversed", "duplicate_allocation", "event_id_reused"] as const

const LIVE = ["pending", "sent", "applied"]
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
export const moneyOf = (milli: number) => `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, "0")}`
/** Thousandths of a stored ledger amount (a number for most events, an exact decimal string for payment.reversed). */
const milliOfStored = (v: unknown) => (typeof v === "string" ? Math.round(Number(v) * 1000) : typeof v === "number" ? Math.round(v * 1000) : 0)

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

/* ------------------------------------------------------------------ the fold (reads the business's own outbox rows) */

type Db = { raw: (sql: string, params?: any[]) => Promise<{ rows: any[] }>; transaction?: (fn: (trx: any) => Promise<any>) => Promise<any> }
const pg = (c: any): Db => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const svcRows = (v: any) => (typeof v === "string" ? JSON.parse(v) : v)

export type FoldedVersion = { version: number; event_id: string; kind: "allocated" | "corrected"; row: any; live: boolean }
export type FoldedAllocation = {
  allocation_id: string; line_id: string; bank_account_code: string
  versions: FoldedVersion[]
  /** Latest live version (the one in force), or null when none is live. */
  current: FoldedVersion | null
  reversal: any | null
  reversed: boolean
  /** Highest version number ever used, dead letters included (an event id is never reused). */
  max_version: number
  rows: any[]
}

/** Every allocation event row of the business (all statuses but skipped and held), grouped by allocation id. Tenant-scoped. */
export async function foldAllocations(db: Db, tenantId: string): Promise<Map<string, FoldedAllocation>> {
  const { rows } = await db.raw(
    `select id, event_id, type, status, payload, last_error_reason, actor_id, created_at, meta from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null and type in ('bank.allocated', 'bank.allocation_corrected', 'bank.allocation_reversed') and status in ('pending', 'sent', 'applied', 'failed_permanent')
      order by created_at asc, id asc`, [tenantId])
  const out = new Map<string, FoldedAllocation>()
  for (const r of rows) {
    const p = svcRows(r.payload) ?? {}
    const id = String(p.allocation_id ?? "")
    if (!id) continue
    let g = out.get(id)
    if (!g) out.set(id, (g = { allocation_id: id, line_id: "", bank_account_code: "", versions: [], current: null, reversal: null, reversed: false, max_version: 0, rows: [] }))
    g.rows.push({ ...r, payload: p })
    const live = LIVE.includes(r.status)
    if (r.type === "bank.allocation_reversed") {
      if (live && !g.reversal) { g.reversal = { ...r, payload: p }; g.reversed = true }
      continue
    }
    const version = r.type === "bank.allocated" ? 1 : Number(p.version)
    g.max_version = Math.max(g.max_version, version)
    g.line_id = g.line_id || String(p.statement_line_id ?? "")
    g.bank_account_code = g.bank_account_code || String(p.bank_account_code ?? "")
    g.versions.push({ version, event_id: r.event_id, kind: r.type === "bank.allocated" ? "allocated" : "corrected", row: { ...r, payload: p }, live })
  }
  for (const g of out.values()) {
    g.versions.sort((a, b) => a.version - b.version)
    g.current = [...g.versions].reverse().find((v) => v.live) ?? null
  }
  return out
}

const itemsOf = (v: FoldedVersion | null): { event_id: string; milli: number }[] => (v ? (v.row.payload.items ?? []).map((i: any) => ({ event_id: String(i.event_id), milli: milliOfStored(i.amount) })) : [])

/** Amounts in force: per line and per item, from allocations that are not reversed (optionally leaving one allocation out). */
export function totalsOf(folded: Map<string, FoldedAllocation>, exceptAllocationId?: string) {
  const line = new Map<string, number>(), item = new Map<string, number>(), lineAllocations = new Map<string, string[]>()
  for (const g of folded.values()) {
    if (g.reversed || !g.current || g.allocation_id === exceptAllocationId) continue
    const its = itemsOf(g.current)
    line.set(g.line_id, (line.get(g.line_id) ?? 0) + its.reduce((s, i) => s + i.milli, 0))
    lineAllocations.set(g.line_id, [...(lineAllocations.get(g.line_id) ?? []), g.allocation_id])
    for (const i of its) item.set(i.event_id, (item.get(i.event_id) ?? 0) + i.milli)
  }
  return { line, item, lineAllocations }
}

export const parseLineId = (lineId: unknown): { statementEventId: string; index: number } | null => {
  const m = /^([A-Za-z0-9_.:-]{8,90})#(\d{1,3})$/.exec(typeof lineId === "string" ? lineId : "")
  return m ? { statementEventId: m[1], index: Number(m[2]) } : null
}

export type StatementLine = { line_id: string; bank_account_code: string; statement_event_id: string; index: number; date: string; description: string | null; reference: string | null; direction: "deposit" | "withdrawal"; amount_milli: number }

const shapeLine = (statementEventId: string, account: string, index: number, l: any): StatementLine => ({
  line_id: `${statementEventId}#${index}`, bank_account_code: account, statement_event_id: statementEventId, index, date: String(l?.date ?? ""),
  description: typeof l?.description === "string" ? l.description : null, reference: typeof l?.reference === "string" ? l.reference : null,
  direction: l?.deposit !== undefined && l?.deposit !== null ? "deposit" : "withdrawal", amount_milli: milliOfStored(l?.deposit ?? l?.withdrawal),
})

/** One statement line of this business, or null (unknown id, another business's statement, a dead-lettered import). */
export async function statementLineOf(db: Db, tenantId: string, lineId: unknown): Promise<StatementLine | null> {
  const p = parseLineId(lineId)
  if (!p) return null
  const { rows } = await db.raw(
    `select payload->>'bank_account_code' as account, payload->'lines'->?::int as line from foulad_erp_outbox
      where tenant_id = ? and event_id = ? and type = 'bank.statement_imported' and deleted_at is null and status in ('pending', 'sent', 'applied')`, [p.index, tenantId, p.statementEventId])
  const r = rows[0]
  if (!r || !r.line) return null
  return shapeLine(p.statementEventId, String(r.account), p.index, svcRows(r.line))
}

/* ------------------------------------------------------------------ validation of one allocation */

type Plan = { items: { event_id: string; amount: string; milli: number; type: string }[]; dependsOn: string[] }

/**
 * Checks the items against the line and against this business's own records (Core mirrors every rule it can; ERP re-checks). `except` is
 * the allocation being corrected (its old version is released first). Tenant-scoped; call it under the per-business lock.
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
  const over = ids.filter((id, n) => millis[n] > milliOfStored(byId.get(id).payload?.amount) - (t.item.get(id) ?? 0))
  if (over.length) throw unprocessable("item_over_allocated", "An item amount is more than what is left of the item", { items: over.slice(0, 20) })
  const total = millis.reduce((s, m) => s + m, 0)
  const remaining = line.amount_milli - (t.line.get(line.line_id) ?? 0)
  if (total > remaining) throw unprocessable("line_over_allocated", "The items add up to more than what is left of the statement line", { line_id: line.line_id, remaining: moneyOf(Math.max(remaining, 0)) })
  return { items: ids.map((id, n) => ({ event_id: id, amount: moneyOf(millis[n]), milli: millis[n], type: byId.get(id).type })), dependsOn: ids }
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
const lockKey = (tenantId: string) => `sedra:bank-allocation:${tenantId}`

function keyOf(ctx: Ctx) {
  if (!ctx.idempotencyKey) throw new FouladError("idempotency_key_required", "Write operations require an idempotency_key (8-128 chars)")
  return ctx.idempotencyKey
}

async function gate(ctx: Ctx, env: NodeJS.ProcessEnv) {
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

type Built = { type: AllocationEventType; event: Record<string, any>; dependsOn: string[]; allocationId: string; version: number; existing?: any }

/** Validates and builds the event for one write against the CURRENT state (`db`: a connection inside the per-business lock for real writes). */
async function build(ctx: Ctx, kind: Kind, input: any, tenant: any, db: Db): Promise<Built> {
  const tenantId = ctx.tenantId!
  const folded = await foldAllocations(db, tenantId)
  const role = roleOf(ctx)
  const date = dateOf(input.date, tenant)
  if (kind === "allocate") {
    const allocationId = allocationIdFor(tenantId, ctx.actor, keyOf(ctx))
    const eventId = allocatedEventId(allocationId)
    const line = await statementLineOf(db, tenantId, input.line_id)
    if (!line) throw unprocessable("unknown_line", "No statement line with this id in this business", { line_id: String(input.line_id ?? "").slice(0, 100) })
    if (folded.has(allocationId)) return { type: "bank.allocated", event: folded.get(allocationId)!.versions[0]?.row.payload, dependsOn: [], allocationId, version: 1, existing: folded.get(allocationId)!.versions[0]?.row }
    const plan = await planItems(db, tenantId, line, input.items, folded)
    const same = [...folded.values()].find((g) => !g.reversed && g.current && g.line_id === line.line_id && stableJson(itemsOf(g.current).map((i) => [i.event_id, i.milli]).sort()) === stableJson(plan.items.map((i) => [i.event_id, i.milli]).sort()))
    if (same) throw unprocessable("duplicate_allocation", "This line already has an allocation with the same items and amounts", { allocation_id: same.allocation_id })
    const event = buildAllocatedEvent({ allocation_id: allocationId, bank_account_code: line.bank_account_code, statement_line_id: line.line_id, date, items: plan.items, authorized_by_role: role, note: input.note })
    void eventId
    return { type: "bank.allocated", event, dependsOn: [line.statement_event_id, ...plan.dependsOn], allocationId, version: 1 }
  }
  const g = folded.get(String(input.allocation_id ?? ""))
  if (!g || !g.current) throw new FouladError("not_found", "No allocation with this id in this business", { reason: "not_found" })
  if (kind === "reverse") {
    if (g.reversed) return { type: "bank.allocation_reversed", event: g.reversal.payload, dependsOn: [], allocationId: g.allocation_id, version: g.current.version, existing: g.reversal }
    if (input.version !== undefined && input.version !== g.current.version) throw unprocessable("allocation_not_latest", "The allocation changed; reload it and try again", { version: g.current.version })
    const event = buildAllocationReversedEvent({ allocation_id: g.allocation_id, reverses: g.current.event_id, reason: input.reason, date, authorized_by_role: role })
    return { type: "bank.allocation_reversed", event, dependsOn: [g.current.event_id], allocationId: g.allocation_id, version: g.current.version }
  }
  if (g.reversed) throw unprocessable("allocation_reversed", "This allocation was reversed; allocate the line again instead", { allocation_id: g.allocation_id })
  if (input.version !== undefined && input.version !== g.current.version) throw unprocessable("allocation_not_latest", "The allocation changed; reload it and try again", { version: g.current.version })
  const version = g.max_version + 1
  // A dead-lettered later version holds its event id for ever; correcting from the live version would skip a number, which the chain does not allow.
  if (version !== g.current.version + 1) throw new FouladError("conflict", "A later version of this allocation was refused by accounting; ask support to retry it", { reason: "allocation_version_failed", version: g.max_version })
  const line = await statementLineOf(db, tenantId, g.line_id)
  if (!line) throw unprocessable("unknown_line", "The statement line of this allocation is not available", { line_id: g.line_id })
  const plan = await planItems(db, tenantId, line, input.items, folded, g.allocation_id)
  const event = buildCorrectedEvent({ allocation_id: g.allocation_id, version, bank_account_code: line.bank_account_code, statement_line_id: line.line_id, date, items: plan.items, authorized_by_role: role, note: input.note, reason: input.reason })
  return { type: "bank.allocation_corrected", event, dependsOn: [g.current.event_id, ...plan.dependsOn], allocationId: g.allocation_id, version }
}

const shapeResult = (b: { allocationId: string; version: number; type: AllocationEventType }, row: any, duplicate: boolean) => ({
  allocation_id: b.allocationId, event_id: row.event_id, ...(b.type === "bank.allocation_corrected" ? { version: b.version } : {}), state: stateOf(row), duplicate, beta: true,
})

/** Side-effect-free: the validated event that would be enqueued (dry run and approval preview). */
export async function previewAllocation(ctx: Ctx, kind: Kind, input: any, env: NodeJS.ProcessEnv = process.env) {
  const tenant = await gate(ctx, env)
  const b = await build({ ...ctx, idempotencyKey: ctx.idempotencyKey ?? "preview" }, kind, input, tenant, pg(ctx.container))
  return { would_enqueue: { type: b.type, event: { ...b.event, event_id: undefined }, waits_for: b.dependsOn }, beta: true }
}

/**
 * Validates under the per-business lock, then enqueues exactly one event. Two requests with different keys cannot both pass the
 * over-allocation checks: the re-read of the state and the enqueue run inside the same advisory lock. Nothing is enqueued when the
 * business is not active or the input is refused.
 */
export async function recordAllocation(ctx: Ctx, kind: Kind, input: any, env: NodeJS.ProcessEnv = process.env) {
  const tenantId = ctx.tenantId!
  const tenant = await gate(ctx, env)
  const key = keyOf(ctx)
  const requestHash = hashOf(kind, input)
  const idem = idemOf(tenantId, ctx.actor, key, kind)
  const actor = actorFrom(`${ctx.actor.type === "api_client" ? "api_client" : ctx.actor.type}:${ctx.actor.id}`, ctx.requestId)
  const r = await pg(ctx.container).transaction!(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [lockKey(tenantId)])
    // A replay of the same key never builds a new version: the row that key created is returned (a correction's id depends on the chain, not on the key).
    const { rows: seen } = await trx.raw(`select event_id from foulad_erp_outbox where tenant_id = ? and deleted_at is null and meta->>'idem' = ? limit 1`, [tenantId, idem])
    if (seen[0]) {
      const row = await findByEventId(ctx.container, seen[0].event_id)
      if (row) return { b: { allocationId: String(row.payload?.allocation_id), version: Number(row.payload?.version ?? 1), type: row.type as AllocationEventType }, row, duplicate: true, hashMismatch: !!row.meta?.request_hash && row.meta.request_hash !== requestHash }
    }
    const b = await build(ctx, kind, input, tenant, trx)
    if (b.existing) {
      // Reversing twice (or a replayed allocation id) is a duplicate of the existing row.
      const row = await findByEventId(ctx.container, b.existing.event_id)
      return { b, row, duplicate: true, hashMismatch: !!row?.meta?.request_hash && row.meta.idem === idem && row.meta.request_hash !== requestHash }
    }
    const e = await enqueueErpEvent(ctx.container, { tenantId, type: b.type as any, eventId: String(b.event.event_id), sourceId: b.allocationId, event: b.event, actor, dependsOn: b.dependsOn, meta: { request_hash: requestHash, idem } }, env)
    if (e.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: e.reason })
    return { b, row: e.row, duplicate: e.status === "exists", hashMismatch: false }
  })
  if (r.hashMismatch) throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
  if (r.row.status === "failed_permanent") throw new FouladError("unprocessable", "ERP would refuse this record", { reason: "erp_contract_violation", violation: r.row.last_error_reason ?? null })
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
const codeOf = (row: any): string | undefined => {
  if (stateOf(row) !== "failed") return undefined
  const last = String(row.last_error_reason ?? "").split(":").pop() ?? ""
  return (ALLOCATION_CODES as readonly string[]).includes(last) ? last : undefined
}
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null)

export type StatementLinesInput = { bank_account_code?: string; state?: "open" | "partial" | "allocated"; limit?: number; cursor?: string }

/** Lines of the business's imported statements with what is allocated and left, newest line first. Without an active ledger an explicit empty state. */
export async function listStatementLines(c: any, tenantId: string, i: StatementLinesInput, env: NodeJS.ProcessEnv = process.env) {
  const g = await erpEligible(c, tenantId, env)
  if (!g.ok) return { available: false, reason: "erp_not_active", why: g.reason, beta: true, lines: [], count: 0, next_cursor: null }
  const limit = Math.min(Math.max(i.limit ?? 50, 1), 200)
  const offset = decodeOffset(i.cursor)
  const db = pg(c)
  const folded = await foldAllocations(db, tenantId)
  const t = totalsOf(folded)
  const { rows } = await db.raw(
    `select s.event_id as statement_event_id, s.payload->>'bank_account_code' as account, (l.ord - 1)::int as idx, l.line as line
       from foulad_erp_outbox s cross join lateral jsonb_array_elements(s.payload->'lines') with ordinality as l(line, ord)
      where s.tenant_id = ? and s.type = 'bank.statement_imported' and s.deleted_at is null and s.status in ('pending', 'sent', 'applied')${i.bank_account_code ? " and s.payload->>'bank_account_code' = ?" : ""}
      order by l.line->>'date' desc, s.created_at desc, s.id desc, l.ord asc`, [tenantId, ...(i.bank_account_code ? [i.bank_account_code] : [])])
  const all = rows.map((r: any) => {
    const l = shapeLine(r.statement_event_id, r.account, r.idx, svcRows(r.line))
    const allocated = Math.min(t.line.get(l.line_id) ?? 0, l.amount_milli)
    const state = allocated <= 0 ? "open" : allocated >= l.amount_milli ? "allocated" : "partial"
    return { line_id: l.line_id, bank_account_code: l.bank_account_code, statement_event_id: l.statement_event_id, index: l.index, date: l.date, description: l.description, reference: l.reference, direction: l.direction, amount: moneyOf(l.amount_milli), currency: "BHD", allocated: moneyOf(allocated), remaining: moneyOf(l.amount_milli - allocated), state, allocation_ids: t.lineAllocations.get(l.line_id) ?? [] }
  }).filter((l: any) => !i.state || l.state === i.state)
  const page = all.slice(offset, offset + limit)
  return { available: true, beta: true, count: page.length, lines: page, next_cursor: all.length > offset + limit ? encodeOffset(offset + limit) : null }
}

export type AllocationsInput = { line_id?: string; state?: "active" | "reversed" | "all"; limit?: number; cursor?: string }

/** Allocation history: every allocation with its versions (superseded and failed ones too) and its reversal. */
export async function listAllocations(c: any, tenantId: string, i: AllocationsInput, env: NodeJS.ProcessEnv = process.env) {
  const g = await erpEligible(c, tenantId, env)
  if (!g.ok) return { available: false, reason: "erp_not_active", why: g.reason, beta: true, allocations: [], count: 0, next_cursor: null }
  const limit = Math.min(Math.max(i.limit ?? 50, 1), 200)
  const offset = decodeOffset(i.cursor)
  const folded = await foldAllocations(pg(c), tenantId)
  const all = [...folded.values()].filter((a) => a.current && (!i.line_id || a.line_id === i.line_id)).filter((a) => (i.state ?? "all") === "all" || (i.state === "reversed") === a.reversed)
    .sort((a, b) => String(iso(b.versions[0].row.created_at)).localeCompare(String(iso(a.versions[0].row.created_at))) || b.allocation_id.localeCompare(a.allocation_id))
    .map((a) => {
      const cur = a.current!, p = cur.row.payload
      const history = [
        ...a.versions.map((v) => ({ version: v.version, event_id: v.event_id, kind: v.kind, at: iso(v.row.created_at), by: v.row.actor_id ?? null, ...(v.row.payload.reason ? { reason: v.row.payload.reason } : {}), erp_state: stateOf(v.row), ...(codeOf(v.row) ? { code: codeOf(v.row) } : {}) })),
        ...a.rows.filter((r) => r.type === "bank.allocation_reversed").map((r) => ({ version: cur.version, event_id: r.event_id, kind: "reversed", at: iso(r.created_at), by: r.actor_id ?? null, reason: r.payload.reason, erp_state: stateOf(r), ...(codeOf(r) ? { code: codeOf(r) } : {}) })),
      ].sort((x, y) => String(x.at).localeCompare(String(y.at)))
      return {
        allocation_id: a.allocation_id, line_id: a.line_id, version: cur.version, state: a.reversed ? "reversed" : "active",
        items: (p.items ?? []).map((it: any) => ({ event_id: it.event_id, amount: it.amount })), date: p.date, note: p.note ?? null,
        created_by: a.versions[0].row.actor_id ?? null, created_at: iso(a.versions[0].row.created_at), history,
      }
    })
  const page = all.slice(offset, offset + limit)
  return { available: true, beta: true, count: page.length, allocations: page, next_cursor: all.length > offset + limit ? encodeOffset(offset + limit) : null }
}
