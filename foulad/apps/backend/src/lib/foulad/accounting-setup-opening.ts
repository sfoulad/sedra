import crypto from "node:crypto"
import { z } from "zod"
import { ERP_MODULE } from "../../modules/erp"
import { FouladError } from "./errors"
import { accountingSetupWritesEnabled, validDate } from "./accounting-setup"
import { localDate } from "./erp/events"
import { importOpeningReceivables } from "./erp/opening"
import type { ErpActor } from "./erp/outbox"

/**
 * Opening balances beyond receivables (docs/contracts/accounting-setup-readiness.md). Core captures what the merchant states the
 * books start with, validates it and keeps it as a record (model foulad_erp_opening_balance). It sends to ERP ONLY what the
 * deployed contract has an event for: `opening.receivable`, which is per order (it needs an order_id). Every other kind, and a
 * receivable without an order reference, is `held` with a reason code: no ERP event is invented, nothing is sent for them.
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
export const OPENING_REASONS = ["opening_balances_unbalanced", "opening_balance_conflict", "duplicate_line", "invalid_amount", "invalid_as_of", "equity_side_required", "side_not_allowed", "order_id_only_for_receivable", "accounting_setup_writes_disabled", "erp_event_not_available", "erp_requires_order_reference", "order_not_pre_ledger", "amount_differs_from_order", "erp_not_active", "books_not_started"] as const
export type OpeningReason = (typeof OPENING_REASONS)[number]
const refuse = (code: "conflict" | "invalid_input" | "unprocessable", message: string, reason: OpeningReason, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })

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
}).strict()
export const OpeningSetInput = z.object({ as_of: z.string().max(10), lines: z.array(OpeningLineInput).min(1).max(200), send_receivables: z.boolean().optional() }).strict()
export type OpeningSet = z.infer<typeof OpeningSetInput>

export const openingLineId = (tenantId: string, kind: string, reference: string, asOf: string) =>
  "ob_" + crypto.createHash("sha256").update([tenantId, kind, reference.trim().toLowerCase(), asOf].join("\u0000"), "utf8").digest("hex").slice(0, 32)

export type PreparedLine = { line_id: string; kind: OpeningKind; side: Side; reference: string; as_of: string; amount: string; fils: bigint; order_id: string | null; status: "captured" | "held"; held_reason: OpeningReason | null }
export type Balance = { debits: string; credits: string; difference: string; balanced: boolean; suggested_equity: { side: Side; amount: string } | null }

/** Pure: validates a set and returns its lines with their ERP state, or throws a refusal. No I/O. */
export function prepareOpeningSet(tenantId: string, set: OpeningSet, today: string): { lines: PreparedLine[]; balance: Balance } {
  if (!validDate(set.as_of) || set.as_of > today) throw refuse("invalid_input", "as_of must be a real date, not in the future", "invalid_as_of")
  const seen = new Set<string>()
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
    const line_id = openingLineId(tenantId, l.kind, l.reference, set.as_of)
    if (seen.has(line_id)) throw refuse("invalid_input", `lines[${i}] repeats the kind and reference of an earlier line`, "duplicate_line", { index: i })
    seen.add(line_id)
    if (side === "debit") d += fils
    else c += fils
    const held_reason: OpeningReason | null = l.kind !== "receivable" ? "erp_event_not_available" : l.order_id ? null : "erp_requires_order_reference"
    lines.push({ line_id, kind: l.kind, side, reference: l.reference, as_of: set.as_of, amount: fromFils(fils), fils, order_id: l.order_id ?? null, status: held_reason ? "held" : "captured", held_reason })
  }
  const diff = d - c
  const balance: Balance = { debits: fromFils(d), credits: fromFils(c), difference: fromFils(diff < 0n ? -diff : diff), balanced: diff === 0n, suggested_equity: diff === 0n ? null : { side: diff > 0n ? "credit" : "debit", amount: fromFils(diff < 0n ? -diff : diff) } }
  if (!balance.balanced) throw refuse("unprocessable", "The opening balances do not balance: debits and credits must be equal", "opening_balances_unbalanced", { ...balance })
  return { lines, balance }
}

const svc = (c: any) => c.resolve(ERP_MODULE)
const publicLine = (r: any) => ({ id: r.line_id, kind: r.kind, side: r.side, reference: r.reference, as_of: r.as_of, amount: r.amount, order_id: r.order_id ?? null, status: r.status, held_reason: r.held_reason ?? null })
export type OpeningLineView = ReturnType<typeof publicLine>

/** Every captured line of the business (tenant-scoped query), oldest first. */
export async function listOpeningLines(c: any, tenantId: string): Promise<any[]> {
  return svc(c).listErpOpeningBalances({ tenant_id: tenantId }, { take: 1000, order: { created_at: "ASC", id: "ASC" } })
}

export type OpeningSummary = {
  total: number; captured: number; held: number; sent: number
  state: "not_started" | "captured" | "sent"
  debits: string; credits: string; balanced: boolean
  by_kind: Record<string, number>
  held_reasons: Record<string, number>
}
/** Pure summary of stored rows. */
export function summariseOpening(rows: any[]): OpeningSummary {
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
  return { total: rows.length, ...n, state: rows.length === 0 ? "not_started" : n.captured === 0 && n.held === 0 ? "sent" : "captured", debits: fromFils(d), credits: fromFils(c), balanced: d === c, by_kind, held_reasons }
}

export type CaptureLineResult = OpeningLineView & { result: "created" | "exists" | "would_create" }

/**
 * Captures a balanced set. dry_run validates and reports without writing. A line whose key exists with the same values is
 * `exists`; the same key with another amount, kind side or order reference is 409 opening_balance_conflict and nothing of the set
 * is written. With `send_receivables` the lines that can be sent (a receivable with an order_id of a pre-ledger order, an active
 * ledger and started books) are enqueued as opening.receivable (same event id as the order import, so it is never sent twice).
 */
export async function captureOpeningBalances(c: any, tenantId: string, set: OpeningSet, actor: ErpActor & { id?: string | null }, opts: { dry_run?: boolean } = {}, env: NodeJS.ProcessEnv = process.env) {
  if (!accountingSetupWritesEnabled(env)) throw refuse("conflict", "Capturing opening balances is not enabled", "accounting_setup_writes_disabled")
  const tenant = (await c.resolve(require("../../modules/tenant").TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 }))[0]
  if (!tenant) throw new FouladError("not_found", "Business not found")
  const { lines, balance } = prepareOpeningSet(tenantId, set, localDate(new Date(), tenant.timezone || undefined))
  const existing = new Map<string, any>((await svc(c).listErpOpeningBalances({ tenant_id: tenantId, line_id: lines.map((l) => l.line_id) }, { take: lines.length })).map((r: any) => [r.line_id, r]))
  for (const l of lines) {
    const e = existing.get(l.line_id)
    if (e && (e.amount !== l.amount || e.side !== l.side || (e.order_id ?? null) !== l.order_id)) throw refuse("conflict", "An opening balance with this kind, reference and date already exists with different values", "opening_balance_conflict", { reference: l.reference, kind: l.kind })
  }
  const results: CaptureLineResult[] = []
  const missing = lines.filter((l) => !existing.has(l.line_id))
  const created = new Map<string, any>()
  if (missing.length && !opts.dry_run) {
    // One array call: the service inserts the whole set in one transaction, so a failure writes none of it.
    const input = missing.map((l) => ({ tenant_id: tenantId, line_id: l.line_id, kind: l.kind, side: l.side, reference: l.reference, as_of: l.as_of, amount: l.amount, order_id: l.order_id, status: l.status, held_reason: l.held_reason, created_by: actor.id ?? null }))
    try {
      for (const r of await svc(c).createErpOpeningBalances(input)) created.set(r.line_id, r)
    } catch (err) {
      // A concurrent capture of the same keys won the unique index: read what is there; any difference is still a conflict.
      const again = new Map<string, any>((await svc(c).listErpOpeningBalances({ tenant_id: tenantId, line_id: missing.map((l) => l.line_id) }, { take: missing.length })).map((r: any) => [r.line_id, r]))
      if (again.size !== missing.length) throw err
      for (const l of missing) {
        const e = again.get(l.line_id)
        if (e.amount !== l.amount || e.side !== l.side || (e.order_id ?? null) !== l.order_id) throw refuse("conflict", "An opening balance with this kind, reference and date already exists with different values", "opening_balance_conflict", { reference: l.reference, kind: l.kind })
        existing.set(l.line_id, e)
      }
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
  return { dry_run: !!opts.dry_run, as_of: set.as_of, balance, created: results.filter((r) => r.result === "created").length, existing: results.filter((r) => r.result === "exists").length, would_create: results.filter((r) => r.result === "would_create").length, held: results.filter((r) => r.status === "held").length, lines: results, sent_receivables: sent, beta: true }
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
  const done = (results: R[], blocked: OpeningReason | null = null) => {
    const n = (x: string) => results.filter((r) => r.status === x).length
    return { dry_run: !!opts.dry_run, sent: n("sent"), would_send: n("would_send"), skipped: n("skipped"), results, blocked }
  }
  const lines = (await svc(c).listErpOpeningBalances({ tenant_id: tenantId, kind: "receivable", status: "captured" }, { take: 200, order: { created_at: "ASC", id: "ASC" } })).filter((r: any) => r.order_id)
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
      if (!opts.dry_run) await svc(c).updateErpOpeningBalances({ id: l.id, status: "sent", event_id: x.event_id ?? null })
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
        await svc(c).updateErpOpeningBalances({ id: l.id, status: "sent", event_id: x.event_id ?? null })
        results.push({ id: l.line_id, status: x.status === "exists" ? "exists" : "sent" })
      } else results.push({ id: l.line_id, status: "skipped", reason: "order_not_pre_ledger" })
    }
  }
  return done(results)
}

/** The summary and the lines of the business (read-only; lines are the merchant's own entries). */
export async function openingBalancesOf(c: any, tenantId: string) {
  const rows = await listOpeningLines(c, tenantId)
  return { summary: summariseOpening(rows), lines: rows.map(publicLine), beta: true }
}
