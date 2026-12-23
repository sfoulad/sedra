import { FouladError } from "../errors"

/**
 * Shared state of bank statement allocation (docs/contracts/bank-allocation.md): the default-OFF flag, the one lock that both allocation and
 * the legacy bank.cleared take, the money helpers and the fold of the business's own outbox rows. It imports nothing from purchasing.ts, so
 * both purchasing.ts (bank.cleared, the clearable read) and bank-allocation.ts can use it.
 */

/** Default OFF, fail closed: only 1/true/on/yes turns bank allocation on. Gates preview, handler, the enqueue and both reads. */
export const BANK_ALLOCATION_ENV = "SEDRA_ERP_BANK_ALLOCATION"
export const bankAllocationEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[BANK_ALLOCATION_ENV] ?? "").trim())
export function requireBankAllocation(env: NodeJS.ProcessEnv = process.env) {
  if (!bankAllocationEnabled(env)) throw new FouladError("conflict", "Bank statement allocation is not enabled", { reason: "bank_allocation_disabled" })
}

/** ONE lock for every write that takes bank items (allocation and bank.cleared), so they exclude each other. */
export const bankItemsLockKey = (tenantId: string) => `sedra:bank-items:${tenantId}`

export const ALLOCATION_EVENT_TYPES = ["bank.allocated", "bank.allocation_corrected", "bank.allocation_reversed"] as const
export type AllocationEventType = (typeof ALLOCATION_EVENT_TYPES)[number]

/** Rows that count toward capacity: not yet applied, sent, or applied. */
export const LIVE = ["pending", "sent", "applied"]
/** Rows that never reached ERP and wait for a person (closed period, hold). Their payload is stripped. */
const HELD = ["held", "skipped"]

/** The accounting state shown to the app for one outbox row. */
export const erpStateOf = (row: any): "pending" | "applied" | "failed" | "held" =>
  row.status === "applied" ? "applied" : row.status === "failed_permanent" ? "failed" : HELD.includes(row.status) ? "held" : "pending"

/* ------------------------------------------------------------------ money (thousandths of BHD as integers) */

export const moneyOf = (milli: number) => `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, "0")}`
/** Thousandths of a stored ledger amount (a number for most events, an exact decimal string for payment.reversed). */
export const milliOfStored = (v: unknown) => (typeof v === "string" ? Math.round(Number(v) * 1000) : typeof v === "number" ? Math.round(v * 1000) : 0)

/* ------------------------------------------------------------------ the fold */

export type Db = { raw: (sql: string, params?: any[]) => Promise<{ rows: any[] }>; transaction?: (fn: (trx: any) => Promise<any>) => Promise<any> }
export const svcRows = (v: any) => (typeof v === "string" ? JSON.parse(v) : v)

export type FoldedVersion = { version: number; event_id: string; kind: "allocated" | "corrected"; row: any; live: boolean; held: boolean }
export type FoldedAllocation = {
  allocation_id: string; line_id: string; bank_account_code: string
  versions: FoldedVersion[]
  /** Latest live version (the one in force), or null when none is live. */
  current: FoldedVersion | null
  /** The live reversal, if any. */
  reversal: any | null
  reversed: boolean
  /** A dead-lettered reversal (its event id is spent; support retries it). */
  failed_reversal: any | null
  /** Event ids of rows held for a person (closed period, hold): never silently dropped, they block the allocation and its line. */
  held_events: string[]
  /** Highest version number ever used, dead letters and held rows included (an event id is never reused). */
  max_version: number
  rows: any[]
}

const versionOfRow = (type: string, payload: any, eventId: string) => {
  if (type === "bank.allocated") return 1
  const n = Number(payload?.version ?? /:v(\d+)$/.exec(eventId)?.[1])
  return Number.isInteger(n) && n > 0 ? n : 0
}

/**
 * Every allocation event row of the business, dead letters and held rows included, grouped by allocation id (the payload's, or the row's
 * source_id when the payload was stripped by a hold). Tenant-scoped.
 */
export async function foldAllocations(db: Db, tenantId: string): Promise<Map<string, FoldedAllocation>> {
  const { rows } = await db.raw(
    `select id, event_id, type, status, payload, source_id, last_error_reason, actor_id, created_at, meta, depends_on from foulad_erp_outbox
      where tenant_id = ? and deleted_at is null and type in ('bank.allocated', 'bank.allocation_corrected', 'bank.allocation_reversed') and status in ('pending', 'sent', 'applied', 'failed_permanent', 'held', 'skipped')
      order by created_at asc, id asc`, [tenantId])
  const out = new Map<string, FoldedAllocation>()
  for (const r of rows) {
    const p = svcRows(r.payload) ?? {}
    const id = String(p.allocation_id ?? r.source_id ?? "")
    if (!id) continue
    let g = out.get(id)
    if (!g) out.set(id, (g = { allocation_id: id, line_id: "", bank_account_code: "", versions: [], current: null, reversal: null, reversed: false, failed_reversal: null, held_events: [], max_version: 0, rows: [] }))
    g.rows.push({ ...r, payload: p })
    const live = LIVE.includes(r.status)
    const held = HELD.includes(r.status)
    if (held) g.held_events.push(r.event_id)
    if (r.type === "bank.allocation_reversed") {
      if (live && !g.reversal) { g.reversal = { ...r, payload: p }; g.reversed = true }
      if (r.status === "failed_permanent") g.failed_reversal = { ...r, payload: p }
      continue
    }
    const version = versionOfRow(r.type, p, r.event_id)
    g.max_version = Math.max(g.max_version, version)
    g.line_id = g.line_id || String(p.statement_line_id ?? "")
    g.bank_account_code = g.bank_account_code || String(p.bank_account_code ?? "")
    g.versions.push({ version, event_id: r.event_id, kind: r.type === "bank.allocated" ? "allocated" : "corrected", row: { ...r, payload: p }, live, held })
  }
  for (const g of out.values()) {
    g.versions.sort((a, b) => a.version - b.version)
    g.current = [...g.versions].reverse().find((v) => v.live) ?? null
  }
  return out
}

export const itemsOf = (v: FoldedVersion | null): { event_id: string; milli: number }[] => (v ? (v.row.payload.items ?? []).map((i: any) => ({ event_id: String(i.event_id), milli: milliOfStored(i.amount) })) : [])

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

/**
 * Allocated thousandths per item event id (live allocations not reversed). Used by the clearable read and by bank.cleared.
 * Tenant-scoped through the fold.
 */
export async function allocatedByItem(db: Db, tenantId: string): Promise<Map<string, number>> {
  return totalsOf(await foldAllocations(db, tenantId)).item
}

/** Subset of `ids` that a live allocation of this business holds (bank.cleared refuses them: one lock, both ways). */
export async function alreadyAllocated(db: Db, tenantId: string, ids: string[]): Promise<string[]> {
  const t = await allocatedByItem(db, tenantId)
  return ids.filter((id) => (t.get(id) ?? 0) > 0)
}
