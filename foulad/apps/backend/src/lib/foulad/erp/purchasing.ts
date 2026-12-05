import crypto from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { FouladError } from "../errors"
import { erpBusinessOf } from "./business"
import { erpGatewayConfig, reconcileEvents, type ErpGatewayConfig, type ErpSendOptions } from "./client"
import { erpContractViolation } from "./events"
import { actorFrom, enqueueErpEvent, erpEligible, findByEventId } from "./outbox"

/**
 * Purchasing and bank clearing writes (finance.purchases.*, finance.bank.*). Core is a thin layer: it validates the input
 * with the mirror of ERP's event contract (events.py, so bad input fails fast with 422 and nothing is enqueued), checks that
 * the business has an active ERP binding (else 409 erp_not_active, nothing enqueued) and puts ONE source event into the
 * existing ERP outbox. ERP applies it and is the system of record: Core keeps no supplier ledger, no bill, no balance and
 * no bank statement. Status is the outbox row itself (pending, applied with the ERP document, or failed with a reason code).
 *
 * Event ids are deterministic from (business, actor, idempotency key): a retry with the same key is the same event and
 * returns the existing outbox row; an approved AI proposal uses the approval id as its key and the approver as actor.
 */
export const PURCHASING_EVENT_TYPES = ["purchase.invoiced", "purchase.paid", "bank.cleared"] as const
export type PurchasingEventType = (typeof PURCHASING_EVENT_TYPES)[number]

const EVENT_PREFIX: Record<PurchasingEventType, { prefix: string; suffix: string }> = {
  "purchase.invoiced": { prefix: "pur", suffix: "invoiced" },
  "purchase.paid": { prefix: "ppay", suffix: "paid" },
  "bank.cleared": { prefix: "bnk", suffix: "cleared" },
}

/** What a bank statement can clear: events whose ERP document is a Payment Entry or a Journal Entry (events.py _bank_docs). */
export const CLEARABLE_TYPES = ["payment.captured", "payment.refunded", "deposit.received", "payout.settled", "chargeback.opened", "expense.recorded", "purchase.paid"]

export type PurchaseLineInput = { sku: string; qty: string | number; price: string | number }
export type InvoiceInput = { date: string; supplier_id: string; supplier_name?: string; bill_no: string; vat?: boolean; lines: PurchaseLineInput[] }
export type PaymentInput = { date: string; purchase_event_id: string; amount: string | number; paid_from?: "bank" | "cash" }
export type ClearInput = { date: string; items: string[] }
type Ctx = { container: any; actor: { type: string; id: string }; tenantId: string | null; requestId: string; idempotencyKey?: string | null }

export const eventIdFor = (type: PurchasingEventType, tenantId: string, actor: { type: string; id: string }, key: string) => {
  const h = crypto.createHash("sha256").update(`${tenantId}|${actor.type}:${actor.id}|${key}`, "utf8").digest("hex").slice(0, 24)
  return `${EVENT_PREFIX[type].prefix}_${h}:${EVENT_PREFIX[type].suffix}`
}

const unprocessable = (violation: string) =>
  new FouladError("unprocessable", `ERP would refuse this record: ${violation}`, { reason: "erp_contract_violation", violation })

/** A decimal string or number with at most 3 places (BHD) as the number ERP's contract takes; anything else is a 422. */
export function decimalOf(v: unknown, field: string): number {
  const s = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : typeof v === "string" ? v.trim() : ""
  if (!/^\d{1,10}(\.\d{1,3})?$/.test(s)) throw unprocessable(`${field}: a positive decimal with at most 3 decimal places`)
  return Number(s)
}

const realDate = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d

/** 409 erp_not_active unless the business has an active ERP binding (flag on, test business, plan or existing ledger). */
export async function requireActiveErp(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env) {
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: gate.reason })
}

function check(event: Record<string, unknown>) {
  if (!realDate(event.date)) throw unprocessable("date: ISO date expected")
  const v = erpContractViolation(event)
  if (v) throw unprocessable(v)
  return event
}

export function buildInvoiceEvent(eventId: string, i: InvoiceInput) {
  const lines = (Array.isArray(i.lines) ? i.lines : []).map((l, n) => ({ sku: String(l?.sku ?? ""), qty: decimalOf(l?.qty, `lines[${n}].qty`), price: decimalOf(l?.price, `lines[${n}].price`) }))
  return check({
    type: "purchase.invoiced", event_id: eventId, date: i.date, supplier_id: i.supplier_id, ...(i.supplier_name ? { supplier_name: i.supplier_name } : {}),
    bill_no: i.bill_no, lines, vat: i.vat ?? true,
  })
}

export function buildPaymentEvent(eventId: string, i: PaymentInput) {
  return check({ type: "purchase.paid", event_id: eventId, date: i.date, purchase_event_id: i.purchase_event_id, amount: decimalOf(i.amount, "amount"), paid_from: i.paid_from ?? "bank" })
}

export function buildClearEvent(eventId: string, i: ClearInput) {
  return check({ type: "bank.cleared", event_id: eventId, date: i.date, items: i.items })
}

const svc = (c: any) => c.resolve(ERP_MODULE)
const actorOf = (ctx: Ctx) => actorFrom(`${ctx.actor.type === "api_client" ? "api_client" : ctx.actor.type}:${ctx.actor.id}`, ctx.requestId)

function keyOf(ctx: Ctx) {
  if (!ctx.idempotencyKey) throw new FouladError("idempotency_key_required", "Write operations require an idempotency_key (8-128 chars)")
  return ctx.idempotencyKey
}

/** The bill a payment is for must be this business's own purchase.invoiced event and not a dead letter. */
async function billOf(c: any, tenantId: string, eventId: unknown) {
  const row = typeof eventId === "string" ? await findByEventId(c, eventId) : null
  if (!row || row.tenant_id !== tenantId || row.type !== "purchase.invoiced") throw new FouladError("not_found", "No supplier bill with this event id in this business", { reason: "bill_not_found" })
  if (row.status === "failed_permanent") throw new FouladError("conflict", "That supplier bill was refused by accounting; fix and re-record it first", { reason: "bill_failed" })
  return row
}

/** Every item must be this business's own payment or journal event (never another business's id). */
async function clearableItems(c: any, tenantId: string, items: unknown) {
  const ids = Array.isArray(items) ? items.filter((x): x is string => typeof x === "string") : []
  if (!ids.length || ids.length > 200) return []
  const rows = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, event_id: ids }, { take: ids.length })
  const byId = new Map<string, any>(rows.map((r: any) => [r.event_id, r]))
  const unknown = ids.filter((id) => !byId.has(id))
  if (unknown.length) throw new FouladError("unprocessable", "Some items are not payments or journals recorded for this business", { reason: "unknown_items", items: unknown.slice(0, 20) })
  const wrong = ids.filter((id) => !CLEARABLE_TYPES.includes(byId.get(id).type))
  if (wrong.length) throw new FouladError("unprocessable", "Only payments, deposits, payouts, refunds, expenses and supplier payments can be cleared", { reason: "not_clearable", items: wrong.slice(0, 20) })
  const failed = ids.filter((id) => byId.get(id).status === "failed_permanent")
  if (failed.length) throw new FouladError("conflict", "Some items were refused by accounting (dead letter); fix or retry them before clearing", { reason: "item_failed", items: failed.slice(0, 20) })
  return ids
}

/** A live (not failed) bill of this business with the same supplier and bill number, other than `exceptEventId`. */
export async function duplicateBillOf(c: any, tenantId: string, supplierId: string, billNo: string, exceptEventId: string, db: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)) {
  const { rows } = await db.raw(
    `select event_id from foulad_erp_outbox where tenant_id = ? and type = 'purchase.invoiced' and deleted_at is null and status <> 'failed_permanent'
        and payload->>'supplier_id' = ? and payload->>'bill_no' = ? and event_id <> ? limit 1`, [tenantId, supplierId, billNo, exceptEventId])
  return (rows[0]?.event_id as string | undefined) ?? null
}
const duplicateBill = (eventId: string) => new FouladError("conflict", "A supplier bill with this supplier and bill number is already recorded", { reason: "duplicate_bill", event_id: eventId })

type Shaped = { type: PurchasingEventType; event: Record<string, unknown>; dependsOn: string[] }

async function shape(ctx: Ctx, kind: PurchasingEventType, input: any, eventId: string): Promise<Shaped> {
  if (kind === "purchase.invoiced") return { type: kind, event: buildInvoiceEvent(eventId, input), dependsOn: [] }
  if (kind === "purchase.paid") {
    const ev = buildPaymentEvent(eventId, input)
    const bill = await billOf(ctx.container, ctx.tenantId!, input.purchase_event_id)
    return { type: kind, event: ev, dependsOn: [bill.event_id] }
  }
  const ev = buildClearEvent(eventId, input)
  return { type: kind, event: ev, dependsOn: await clearableItems(ctx.container, ctx.tenantId!, input.items) }
}

/** Side-effect-free: the validated event that would be enqueued (dry run and approval preview). */
export async function previewPurchasing(ctx: Ctx, kind: PurchasingEventType, input: any, env: NodeJS.ProcessEnv = process.env) {
  await requireActiveErp(ctx.container, ctx.tenantId!, env)
  const previewId = eventIdFor(kind, ctx.tenantId!, ctx.actor, ctx.idempotencyKey ?? "preview")
  const s = await shape(ctx, kind, input, previewId)
  if (kind === "purchase.invoiced") {
    const dup = await duplicateBillOf(ctx.container, ctx.tenantId!, String(s.event.supplier_id), String(s.event.bill_no), previewId)
    if (dup) throw duplicateBill(dup)
  }
  return { would_enqueue: { type: s.type, event: { ...s.event, event_id: undefined }, waits_for: s.dependsOn }, beta: true }
}

/** Validates, then enqueues exactly one event. Nothing is enqueued when the business is not active or the input is refused. */
export async function recordPurchasing(ctx: Ctx, kind: PurchasingEventType, input: any, env: NodeJS.ProcessEnv = process.env) {
  const tenantId = ctx.tenantId!
  await requireActiveErp(ctx.container, tenantId, env)
  const eventId = eventIdFor(kind, tenantId, ctx.actor, keyOf(ctx))
  const s = await shape(ctx, kind, input, eventId)
  const enqueue = () => enqueueErpEvent(ctx.container, { tenantId, type: kind as any, eventId, sourceId: eventId, event: s.event, actor: actorOf(ctx), dependsOn: s.dependsOn }, env)
  let r: Awaited<ReturnType<typeof enqueue>>
  if (kind === "purchase.invoiced") {
    // One bill per supplier and bill number: the check and the enqueue run under a transaction-scoped advisory lock, so two
    // requests with different keys cannot both pass. The same key (same event id) is a replay and never a duplicate.
    const supplier = String(s.event.supplier_id), billNo = String(s.event.bill_no)
    r = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:purchase-bill:${tenantId}:${supplier}:${billNo}`])
      if (!(await findByEventId(ctx.container, eventId))) {
        const dup = await duplicateBillOf(ctx.container, tenantId, supplier, billNo, eventId, trx)
        if (dup) throw duplicateBill(dup)
      }
      return enqueue()
    })
  } else r = await enqueue()
  if (r.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: r.reason })
  if (r.row.status === "failed_permanent") throw new FouladError("unprocessable", "ERP would refuse this record", { reason: "erp_contract_violation", violation: r.row.last_error_reason ?? null })
  return { ...shapeRow(r.row), duplicate: r.status === "exists", beta: true }
}

/* ------------------------------------------------------------------ status */

const moneyStr = (n: unknown) => (typeof n === "number" ? n.toFixed(3) : null)

function summaryOf(row: any) {
  const p = row.payload ?? {}
  if (row.type === "purchase.invoiced") return { date: p.date ?? null, supplier_id: p.supplier_id ?? null, bill_no: p.bill_no ?? null, lines: Array.isArray(p.lines) ? p.lines.length : 0, vat: p.vat ?? null }
  if (row.type === "purchase.paid") return { date: p.date ?? null, purchase_event_id: p.purchase_event_id ?? null, amount: moneyStr(p.amount), paid_from: p.paid_from ?? null }
  return { date: p.date ?? null, items: Array.isArray(p.items) ? p.items.length : 0 }
}

/** pending (waiting, retrying or in flight), applied (ERP document stored) or failed (dead letter with a reason code). */
export const stateOf = (row: any): "pending" | "applied" | "failed" => (row.status === "applied" ? "applied" : row.status === "failed_permanent" ? "failed" : "pending")

export function shapeRow(row: any) {
  return {
    event_id: row.event_id, type: row.type, state: stateOf(row), erp_document: row.erp_document ?? null,
    failure_reason: stateOf(row) === "failed" ? row.last_error_reason ?? "unspecified" : null,
    retry_reason: stateOf(row) === "pending" ? row.last_error_reason ?? null : null,
    attempts: row.attempts ?? 0, waits_for: Array.isArray(row.depends_on) ? row.depends_on : [],
    created_at: row.created_at ?? null, applied_at: row.applied_at ?? null, ...summaryOf(row),
  }
}

export type StatusInput = { event_id?: string; type?: PurchasingEventType; state?: "pending" | "applied" | "failed"; limit?: number; verify?: boolean }

/**
 * Status of what was sent. Without an active binding it is an explicit empty state (never an error, never a number).
 * `verify` asks ERP's read-only reconcile whether each event has its document; an unreachable ERP only marks that check unavailable.
 */
export async function purchasingStatus(c: any, tenantId: string, i: StatusInput, opts: { env?: NodeJS.ProcessEnv; cfg?: ErpGatewayConfig | null; send?: ErpSendOptions } = {}) {
  const env = opts.env ?? process.env
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { available: false, reason: "erp_not_active", why: gate.reason, beta: true, events: [], count: 0 }
  const limit = Math.min(Math.max(i.limit ?? 25, 1), i.verify ? 100 : 200)
  const statusFilter = i.state === "applied" ? "applied" : i.state === "failed" ? "failed_permanent" : i.state === "pending" ? ["pending", "sent"] : undefined
  const rows = await svc(c).listErpOutboxEvents(
    { tenant_id: tenantId, type: i.type ? [i.type] : [...PURCHASING_EVENT_TYPES], ...(i.event_id ? { event_id: i.event_id } : {}), ...(statusFilter ? { status: statusFilter } : {}) },
    { take: limit, order: { created_at: "DESC" } })
  const events: any[] = rows.map(shapeRow)
  let erp_check: Record<string, unknown> | undefined
  if (i.verify && events.length) {
    const cfg = opts.cfg === undefined ? erpGatewayConfig(env) : opts.cfg
    const biz = await erpBusinessOf(c, tenantId)
    if (!cfg || !biz) erp_check = { state: "unavailable", reason: !cfg ? "gateway_not_configured" : "no_ledger" }
    else {
      const r = await reconcileEvents(cfg, biz.erp_business_id, events.map((e) => e.event_id), opts.send)
      if (r.kind !== "ok") erp_check = { state: "unavailable", reason: r.reason }
      else {
        erp_check = { state: "checked" }
        for (const e of events) {
          const f: any = (r.found as any)[e.event_id]
          e.erp = f ? { found: true, document: f.document ?? null, doctype: f.doctype ?? null, docstatus: f.docstatus ?? null, outstanding: f.outstanding == null ? null : Number(f.outstanding).toFixed(3) } : { found: false }
        }
      }
    }
  }
  return { available: true, beta: true, count: events.length, events, ...(erp_check ? { erp_check } : {}) }
}
