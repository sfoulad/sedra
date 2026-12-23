import crypto from "node:crypto"
import { alreadyAllocated, allocatedByItem, bankItemsLockKey, milliOfStored as allocMilliOfStored, moneyOf as allocMoneyOf } from "./bank-allocation-state"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { FouladError } from "../errors"
import { erpBusinessOf } from "./business"
import { erpGatewayConfig, reconcileEvents, type ErpGatewayConfig, type ErpSendOptions } from "./client"
import { erpContractViolation } from "./events"
import { HELD_PROCUREMENT_UNCONFIRMED, procurementEnabled, type PurchaseOrderEventType } from "./purchase-order-contract"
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
export const PURCHASING_EVENT_TYPES = ["purchase.invoiced", "purchase.paid", "supplier.upserted", "purchase.returned", "purchase.refunded", "supplier.advance_paid", "supplier.advance_allocated", "purchase_order.create", "purchase_order.opened", "purchase_order.updated", "purchase_order.cancelled", "purchase_order.received", "bank.cleared", "department.upserted", "bank_account.upserted", "bank.statement_imported", "vat.period_closed", "cost_center.upserted", "asset.acquired", "budget.set", "vat.payment_recorded"] as const
export type PurchasingEventType = (typeof PURCHASING_EVENT_TYPES)[number]

const EVENT_PREFIX: Record<PurchasingEventType, { prefix: string; suffix: string }> = {
  "purchase.invoiced": { prefix: "pur", suffix: "invoiced" },
  "purchase.paid": { prefix: "ppay", suffix: "paid" },
  "supplier.upserted": { prefix: "sup", suffix: "upserted" },
  "purchase.returned": { prefix: "pret", suffix: "returned" },
  "purchase.refunded": { prefix: "pref", suffix: "refunded" },
  "supplier.advance_paid": { prefix: "sadv", suffix: "paid" },
  "supplier.advance_allocated": { prefix: "sadva", suffix: "allocated" },
  "purchase_order.create": { prefix: "po", suffix: "create" },
  "purchase_order.opened": { prefix: "poo", suffix: "opened" },
  "purchase_order.updated": { prefix: "pou", suffix: "updated" },
  "purchase_order.cancelled": { prefix: "poc", suffix: "cancelled" },
  "purchase_order.received": { prefix: "por", suffix: "received" },
  "bank.cleared": { prefix: "bnk", suffix: "cleared" },
  "department.upserted": { prefix: "dept", suffix: "upserted" },
  "bank_account.upserted": { prefix: "bacc", suffix: "upserted" },
  "bank.statement_imported": { prefix: "stmt", suffix: "imported" },
  "vat.period_closed": { prefix: "vatc", suffix: "closed" },
  "cost_center.upserted": { prefix: "cc", suffix: "upserted" },
  "asset.acquired": { prefix: "asset", suffix: "acquired" },
  "budget.set": { prefix: "bud", suffix: "set" },
  "vat.payment_recorded": { prefix: "vatp", suffix: "recorded" },
}

/** What a bank statement can clear: events whose ERP document is a Payment Entry or a Journal Entry (events.py _bank_docs). */
export const CLEARABLE_TYPES = ["payment.captured", "payment.refunded", "payment.reversed", "deposit.received", "payout.settled", "chargeback.opened", "expense.recorded", "purchase.paid"]

export type PurchaseLineInput = { sku: string; qty: string | number; price: string | number }
export type InvoiceInput = { date: string; supplier_id: string; supplier_name?: string; bill_no: string; vat?: boolean; purchase_order_event_id?: string; lines: PurchaseLineInput[]; advances?: { advance_event_id: string; amount: string | number }[] }
/** advances: supplier advances (finance.purchases.advance) applied to the bill once ERP posts it; 1 to 20, each advance once. */
export type AdvanceUse = { advance_event_id: string; amount: string | number }
export type AdvanceInput = { date: string; supplier_id: string; supplier_name?: string; amount: string | number; paid_from?: "bank" | "cash"; reference?: string }
export type AllocationInput = { date: string; advance_event_id: string; purchase_event_id: string; amount: string | number }
/** Purchase orders and goods receipts (ERP erp-procurement.md). `po_id` is the event id returned when the order was created. */
export type PurchaseOrderInput = { date: string; required_by?: string; supplier_id: string; supplier_name?: string; lines: PurchaseLineInput[] }
export type PurchaseOrderUpdateInput = { po_id: string; version?: number; date?: string; required_by?: string; supplier_id?: string; supplier_name?: string; lines?: PurchaseLineInput[] }
export type PurchaseOrderRefInput = { po_id: string }
export type PurchaseOrderReceiveInput = { po_id: string; received_at: string; lines: { sku: string; quantity: string | number }[] }
export type PaymentInput = { date: string; purchase_event_id: string; amount: string | number; paid_from?: "bank" | "cash" }
/** A field left out keeps what accounting already holds; null clears it. */
export type SupplierInput = { supplier_id: string; name_en: string; name_ar?: string | null; vat_number?: string | null; commercial_registration?: string | null; email?: string | null; phone?: string | null; billing_address?: { line1: string; line2?: string; city: string; po_box?: string } | null }
const SUPPLIER_KEEPABLE = ["name_ar", "vat_number", "commercial_registration", "email", "phone", "billing_address"] as const
/**
 * Every ERP supplier.upserted replaces the whole master, so an omitted field would blank what is there. Core therefore starts
 * from the newest live master event of the supplier: a field the caller leaves out keeps its value, null clears it.
 */
export function mergeSupplierInput(i: SupplierInput, previous: Record<string, any> | null | undefined): SupplierInput {
  const out: any = { ...i }
  for (const k of SUPPLIER_KEEPABLE) if (out[k] === undefined && previous && previous[k] !== undefined) out[k] = previous[k]
  return out
}
export type ReturnInput = { date: string; purchase_event_id: string; lines: { sku: string; qty: string | number }[]; reason?: string }
export type RefundInput = { date: string; purchase_return_event_id: string; amount: string | number; paid_to?: "bank" | "cash" }
export type ClearInput = { date: string; items: string[] }
type Ctx = { container: any; actor: { type: string; id: string }; tenantId: string | null; requestId: string; idempotencyKey?: string | null }

const isProcurementKind = (t: string): t is PurchaseOrderEventType => t.startsWith("purchase_order.")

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

/** The same value as an exact decimal string with 3 places ("2.500"): money and quantities of purchase orders go on the wire as strings, never as binary floats. */
export function exact3(v: unknown, field: string, allowZero = false): string {
  const n = allowZero ? decimalOfOrZero(v, field) : decimalOf(v, field)
  const [i, f = ""] = (typeof v === "string" ? v.trim() : String(v)).split(".")
  const out = `${i.replace(/^0+(?=\d)/, "")}.${f.padEnd(3, "0")}`
  if (Number(out) !== n) throw unprocessable(`${field}: a positive decimal with at most 3 decimal places`)
  return out
}

/** Like decimalOf, but zero is allowed (a salvage value). */
export function decimalOfOrZero(v: unknown, field: string): number {
  if (Number(v) === 0 && /^0(\.0{1,3})?$/.test(String(v).trim())) return 0
  return decimalOf(v, field)
}

const realDate = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d

/**
 * VAT settlement emission (vat.payment_recorded, finance.vat.record_payment) is a VAT behaviour for real merchants and stays OFF until the
 * owner enables it: fail closed, default off, only 1/true/on/yes turns it on. It gates BOTH the preview and the handler and the emit
 * branch itself, so nothing is enqueued and nothing is previewed while it is unset. It does not replace the ERP gates (erp_sync, an
 * active binding), which still apply on top.
 */
export const VAT_PAYMENT_EMITTER_ENV = "SEDRA_ERP_VAT_PAYMENT_EMITTER"
export const vatPaymentEmitterEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[VAT_PAYMENT_EMITTER_ENV] ?? "").trim())
export function requireVatPaymentEmitter(kind: string, env: NodeJS.ProcessEnv = process.env) {
  if (kind === "vat.payment_recorded" && !vatPaymentEmitterEnabled(env)) throw new FouladError("conflict", "Recording VAT payments is not enabled", { reason: "vat_payment_disabled" })
}

/** 409 erp_not_active unless the business has an active ERP binding (flag on, test business, plan or existing ledger). */
export async function requireActiveErp(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env) {
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: gate.reason })
}

function check(event: Record<string, unknown>, dated = true) {
  if (dated && !realDate(event.date)) throw unprocessable("date: ISO date expected")
  const v = erpContractViolation(event)
  if (v) throw unprocessable(v)
  return event
}

export function buildInvoiceEvent(eventId: string, i: InvoiceInput) {
  const lines = (Array.isArray(i.lines) ? i.lines : []).map((l, n) => ({ sku: String(l?.sku ?? ""), qty: decimalOf(l?.qty, `lines[${n}].qty`), price: decimalOf(l?.price, `lines[${n}].price`) }))
  return check({
    type: "purchase.invoiced", event_id: eventId, date: i.date, supplier_id: i.supplier_id, ...(i.supplier_name ? { supplier_name: i.supplier_name } : {}),
    bill_no: i.bill_no, lines, vat: i.vat ?? true,
    ...(i.purchase_order_event_id !== undefined ? { purchase_order_event_id: i.purchase_order_event_id } : {}),
    ...(i.advances !== undefined ? { advances: (Array.isArray(i.advances) ? i.advances : []).map((a, n) => ({ advance_event_id: String(a?.advance_event_id ?? ""), amount: decimalOf(a?.amount, `advances[${n}].amount`) })) } : {}),
  })
}

export function buildPaymentEvent(eventId: string, i: PaymentInput) {
  return check({ type: "purchase.paid", event_id: eventId, date: i.date, purchase_event_id: i.purchase_event_id, amount: decimalOf(i.amount, "amount"), paid_from: i.paid_from ?? "bank" })
}

/** `version` is the supplier's next version (ERP applies a supplier as a full replacement, gated by an increasing version). */
export function buildSupplierEvent(eventId: string, version: number, i: SupplierInput) {
  const a = i.billing_address
  return check({
    type: "supplier.upserted", event_id: eventId, supplier_id: i.supplier_id, version, name_en: i.name_en,
    ...optional({ name_ar: i.name_ar, vat_number: i.vat_number, commercial_registration: i.commercial_registration, email: i.email?.trim().toLowerCase(), phone: i.phone }),
    ...(a ? { billing_address: optional({ line1: a.line1, line2: a.line2, city: a.city, po_box: a.po_box }) } : {}),
  }, false)
}

export function buildReturnEvent(eventId: string, i: ReturnInput) {
  const lines = (Array.isArray(i.lines) ? i.lines : []).map((l, n) => ({ sku: String(l?.sku ?? ""), qty: decimalOf(l?.qty, `lines[${n}].qty`) }))
  return check({ type: "purchase.returned", event_id: eventId, date: i.date, purchase_event_id: i.purchase_event_id, lines, ...optional({ reason: i.reason }) })
}

export function buildRefundEvent(eventId: string, i: RefundInput) {
  return check({ type: "purchase.refunded", event_id: eventId, date: i.date, purchase_return_event_id: i.purchase_return_event_id, amount: decimalOf(i.amount, "amount"), paid_to: i.paid_to ?? "bank" })
}

export function buildAdvanceEvent(eventId: string, i: AdvanceInput) {
  return check({
    type: "supplier.advance_paid", event_id: eventId, date: i.date, supplier_id: i.supplier_id, ...(i.supplier_name ? { supplier_name: i.supplier_name } : {}),
    amount: decimalOf(i.amount, "amount"), paid_from: i.paid_from ?? "bank", ...(i.reference ? { reference: i.reference } : {}),
  })
}

export function buildAllocationEvent(eventId: string, i: AllocationInput) {
  return check({ type: "supplier.advance_allocated", event_id: eventId, date: i.date, advance_event_id: i.advance_event_id, purchase_event_id: i.purchase_event_id, amount: decimalOf(i.amount, "amount") })
}

const poLines = (lines: unknown) => (Array.isArray(lines) ? lines : []).map((l: any, n) => ({ sku: String(l?.sku ?? ""), qty: exact3(l?.qty, `lines[${n}].qty`), price: exact3(l?.price, `lines[${n}].price`, true) }))

export function buildPurchaseOrderEvent(eventId: string, i: PurchaseOrderInput) {
  return check({
    type: "purchase_order.create", event_id: eventId, date: i.date, supplier_id: i.supplier_id, ...(i.supplier_name ? { supplier_name: i.supplier_name } : {}),
    ...(i.required_by ? { required_by: i.required_by } : {}), lines: poLines(i.lines),
  })
}

/** `version` is the order's next update version (ERP ignores a version not above the stored one). */
export function buildPurchaseOrderUpdateEvent(eventId: string, version: number, i: PurchaseOrderUpdateInput) {
  return check({
    type: "purchase_order.updated", event_id: eventId, po_id: i.po_id, version,
    ...(i.date ? { date: i.date } : {}), ...(i.required_by ? { required_by: i.required_by } : {}),
    ...(i.supplier_id ? { supplier_id: i.supplier_id, ...(i.supplier_name ? { supplier_name: i.supplier_name } : {}) } : i.supplier_name ? { supplier_name: i.supplier_name } : {}),
    ...(i.lines !== undefined ? { lines: poLines(i.lines) } : {}),
  }, false)
}

export function buildPurchaseOrderRefEvent(type: "purchase_order.opened" | "purchase_order.cancelled", eventId: string, i: PurchaseOrderRefInput) {
  return check({ type, event_id: eventId, po_id: i.po_id }, false)
}

export function buildPurchaseOrderReceivedEvent(eventId: string, i: PurchaseOrderReceiveInput) {
  const lines = (Array.isArray(i.lines) ? i.lines : []).map((l, n) => ({ sku: String(l?.sku ?? ""), quantity: exact3(l?.quantity, `lines[${n}].quantity`), received_at: i.received_at }))
  return check({ type: "purchase_order.received", event_id: eventId, po_id: i.po_id, lines }, false)
}

export function buildClearEvent(eventId: string, i: ClearInput) {
  return check({ type: "bank.cleared", event_id: eventId, date: i.date, items: i.items })
}

export type DepartmentInput = { code: string; name_en: string; parent_code?: string }
export type BankAccountInput = { code: string; account_name: string; bank_name: string; iban?: string; account_number?: string; is_default?: boolean }
export type StatementLineInput = { date: string; description?: string; reference?: string; deposit?: string | number; withdrawal?: string | number }
export type StatementInput = { bank_account_code: string; lines: StatementLineInput[] }
export type VatCloseInput = { period_start: string; period_end: string; return_reference: string }
/** A payment of a filed VAT return to the tax authority (`pay`) or a refund received from it (`refund`); the period and reference name the return filed with vat.period_closed. */
export type VatPaymentInput = { date: string; direction: "pay" | "refund"; amount: string | number; period_start: string; period_end: string; return_reference: string; paid_from?: "bank" | "cash"; reference?: string }

export type CostCenterInput = { code: string; name_en: string; parent_code?: string }
export type AssetInput = { date: string; name: string; category: string; cost: string | number; salvage_value?: string | number; useful_life_months: number; paid_from?: "bank" | "cash"; cost_center?: string }
export type BudgetInput = { category: string; year: number; amount: string | number; cost_center?: string }

const optional = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")) as Partial<T>

export function buildDepartmentEvent(eventId: string, i: DepartmentInput) {
  return check({ type: "department.upserted", event_id: eventId, code: i.code, name_en: i.name_en, ...optional({ parent_code: i.parent_code }) }, false)
}
export function buildBankAccountEvent(eventId: string, i: BankAccountInput) {
  return check({ type: "bank_account.upserted", event_id: eventId, code: i.code, account_name: i.account_name, bank_name: i.bank_name, ...optional({ iban: i.iban?.replace(/\s+/g, "").toUpperCase(), account_number: i.account_number, is_default: i.is_default }) }, false)
}
export function buildCostCenterEvent(eventId: string, i: CostCenterInput) {
  return check({ type: "cost_center.upserted", event_id: eventId, code: i.code, name_en: i.name_en, ...optional({ parent_code: i.parent_code }) }, false)
}
export function buildAssetEvent(eventId: string, i: AssetInput) {
  return check({
    type: "asset.acquired", event_id: eventId, date: i.date, name: i.name, category: i.category, cost: decimalOf(i.cost, "cost"),
    ...(i.salvage_value !== undefined && i.salvage_value !== null && i.salvage_value !== "" ? { salvage_value: decimalOfOrZero(i.salvage_value, "salvage_value") } : {}),
    useful_life_months: i.useful_life_months, ...optional({ paid_from: i.paid_from, cost_center: i.cost_center }),
  })
}
export function buildBudgetEvent(eventId: string, i: BudgetInput) {
  return check({ type: "budget.set", event_id: eventId, category: i.category, year: i.year, amount: decimalOf(i.amount, "amount"), ...optional({ cost_center: i.cost_center }) }, false)
}
export function buildStatementEvent(eventId: string, i: StatementInput) {
  const lines = (Array.isArray(i.lines) ? i.lines : []).map((l, n) => ({
    date: l?.date, ...optional({ description: l?.description, reference: l?.reference }),
    ...(l?.deposit !== undefined && l?.deposit !== null && l?.deposit !== "" ? { deposit: decimalOf(l.deposit, `lines[${n}].deposit`) } : {}),
    ...(l?.withdrawal !== undefined && l?.withdrawal !== null && l?.withdrawal !== "" ? { withdrawal: decimalOf(l.withdrawal, `lines[${n}].withdrawal`) } : {}),
  }))
  return check({ type: "bank.statement_imported", event_id: eventId, bank_account_code: i.bank_account_code, lines }, false)
}
export function buildVatCloseEvent(eventId: string, i: VatCloseInput) {
  if (!realDate(i.period_start) || !realDate(i.period_end)) throw unprocessable("period: start and end ISO dates")
  return check({ type: "vat.period_closed", event_id: eventId, period_start: i.period_start, period_end: i.period_end, return_reference: i.return_reference }, false)
}

/** The payment is dated after the end of the period it settles (ERP: 422 vat_payment_date); the return is the one filed with vat.period_closed. */
export function buildVatPaymentEvent(eventId: string, i: VatPaymentInput) {
  if (!realDate(i.period_start) || !realDate(i.period_end)) throw unprocessable("period: start and end ISO dates")
  if (realDate(i.date) && realDate(i.period_end) && i.date <= i.period_end) throw new FouladError("unprocessable", "A VAT payment is dated after the end of the period it settles", { reason: "vat_payment_date" })
  return check({
    type: "vat.payment_recorded", event_id: eventId, date: i.date, direction: i.direction, amount: decimalOf(i.amount, "amount"), period_start: i.period_start, period_end: i.period_end,
    return_reference: i.return_reference, paid_from: i.paid_from ?? "bank", ...optional({ reference: i.reference }),
  })
}

const svc = (c: any) => c.resolve(ERP_MODULE)

/** JSON with sorted object keys, so equal requests hash equal whatever the key order. */
const stableJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))
const actorOf = (ctx: Ctx) => actorFrom(`${ctx.actor.type === "api_client" ? "api_client" : ctx.actor.type}:${ctx.actor.id}`, ctx.requestId)

function keyOf(ctx: Ctx) {
  if (!ctx.idempotencyKey) throw new FouladError("idempotency_key_required", "Write operations require an idempotency_key (8-128 chars)")
  return ctx.idempotencyKey
}

/** The bill a payment is for must be this business's own purchase.invoiced event and not a dead letter. */
async function billOf(c: any, tenantId: string, eventId: unknown) {
  const row = typeof eventId === "string" ? await findByEventId(c, eventId) : null
  // An opening payable (opening.payable, captured with the opening balances) is paid like any supplier bill: ERP takes its event id as purchase_event_id.
  if (!row || row.tenant_id !== tenantId || (row.type !== "purchase.invoiced" && row.type !== "opening.payable")) throw new FouladError("not_found", "No supplier bill with this event id in this business", { reason: "bill_not_found" })
  if (row.status === "failed_permanent") throw new FouladError("conflict", "That supplier bill was refused by accounting; fix and re-record it first", { reason: "bill_failed" })
  return row
}

/** The newest live supplier master event of this business for a supplier id (its version and event id), or null. */
export async function latestSupplierEvent(c: any, tenantId: string, supplierId: string, db: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)) {
  const { rows } = await db.raw(
    `select event_id, payload, (payload->>'version')::int as version from foulad_erp_outbox where tenant_id = ? and type = 'supplier.upserted' and deleted_at is null and status <> 'failed_permanent'
        and payload->>'supplier_id' = ? order by (payload->>'version')::int desc, created_at desc limit 1`, [tenantId, supplierId])
  const row = rows[0] as { event_id: string; version: number; payload: any } | undefined
  return row ? { ...row, payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload } : null
}

/** The newest live event of a purchase order of one kind (`purchase_order.updated` carries a version, `.opened` has none). */
export async function latestOrderEvent(c: any, tenantId: string, poId: string, type: PurchaseOrderEventType, db: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)) {
  const { rows } = await db.raw(
    `select event_id, coalesce((payload->>'version')::int, 0) as version from foulad_erp_outbox where tenant_id = ? and type = ? and deleted_at is null and status <> 'failed_permanent'
        and payload->>'po_id' = ? order by coalesce((payload->>'version')::int, 0) desc, created_at desc limit 1`, [tenantId, type, poId])
  const row = rows[0] as { event_id: string; version: number } | undefined
  return row ?? null
}

/** A return must name this business's own live bill; a refund this business's own live return. */
async function ownEvent(c: any, tenantId: string, eventId: unknown, type: string, notFound: string, failed: string, what: string) {
  const row = typeof eventId === "string" ? await findByEventId(c, eventId) : null
  if (!row || row.tenant_id !== tenantId || row.type !== type) throw new FouladError("not_found", `No ${what} with this event id in this business`, { reason: notFound })
  if (row.status === "failed_permanent") throw new FouladError("conflict", `That ${what} was refused by accounting; fix and re-record it first`, { reason: failed })
  return row
}

const advanceMismatch = (advance: string, bill: string) => new FouladError("conflict", "That advance was paid to a different supplier than the bill", { reason: "advance_supplier_mismatch", advance_event_id: advance, purchase_event_id: bill })
/** An advance is applied to a bill of the same supplier (ERP refuses advance_supplier_mismatch); checked from the two source events when both carry their supplier. */
const sameSupplier = (advance: any, bill: any) => advance.payload?.supplier_id && bill.payload?.supplier_id && advance.payload.supplier_id !== bill.payload.supplier_id

/** Every item must be this business's own payment or journal event (never another business's id). */
async function checkClearable(c: any, tenantId: string, items: unknown, exceptEventId: string) {
  const ids = Array.isArray(items) ? items.filter((x): x is string => typeof x === "string") : []
  if (!ids.length || ids.length > 200) return []
  const rows = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, event_id: ids }, { take: ids.length })
  const byId = new Map<string, any>(rows.map((r: any) => [r.event_id, r]))
  const unknown = ids.filter((id) => !byId.has(id))
  if (unknown.length) throw new FouladError("unprocessable", "Some items are not payments or journals recorded for this business", { reason: "unknown_items", items: unknown.slice(0, 20) })
  const wrong = ids.filter((id) => !CLEARABLE_TYPES.includes(byId.get(id).type))
  if (wrong.length) throw new FouladError("unprocessable", "Only payments, deposits, payouts, refunds, reversals, expenses and supplier payments can be cleared", { reason: "not_clearable", items: wrong.slice(0, 20) })
  const failed = ids.filter((id) => byId.get(id).status === "failed_permanent")
  if (failed.length) throw new FouladError("conflict", "Some items were refused by accounting (dead letter); fix or retry them before clearing", { reason: "item_failed", items: failed.slice(0, 20) })
  const cleared = await alreadyCleared(c, tenantId, ids, exceptEventId)
  if (cleared.length) throw alreadyClearedError(cleared)
  const allocated = await alreadyAllocated(c.resolve(ContainerRegistrationKeys.PG_CONNECTION), tenantId, ids)
  if (allocated.length) throw alreadyAllocatedError(allocated)
  return ids
}

/** An item held by a live bank allocation cannot also be cleared (bank allocation and bank.cleared exclude each other, under one lock). */
const alreadyAllocatedError = (items: string[]) => new FouladError("conflict", "Some items are allocated to a bank statement line; reverse the allocation before clearing them", { reason: "already_allocated", items: items.slice(0, 20) })

const alreadyClearedError = (items: string[]) => new FouladError("conflict", "Some items are already cleared by an earlier bank clearance", { reason: "already_cleared", items: items.slice(0, 20) })

/** Subset of `ids` that a live (pending, sent or applied) bank.cleared of THIS business other than `exceptEventId` already lists. */
export async function alreadyCleared(c: any, tenantId: string, ids: string[], exceptEventId: string, db: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)): Promise<string[]> {
  const { rows } = await db.raw(
    `select distinct i.item from foulad_erp_outbox b cross join lateral jsonb_array_elements_text(b.payload->'items') as i(item)
      where b.tenant_id = ? and b.type = 'bank.cleared' and b.deleted_at is null and b.status in ('pending', 'sent', 'applied') and b.event_id <> ?
        and jsonb_typeof(b.payload->'items') = 'array' and i.item in (select jsonb_array_elements_text(?::jsonb))`, [tenantId, exceptEventId, JSON.stringify(ids)])
  const hit = new Set<string>(rows.map((r: any) => r.item))
  return ids.filter((id) => hit.has(id))
}

/** A live (not failed) bill of this business with the same supplier and bill number, other than `exceptEventId`. */
export async function duplicateBillOf(c: any, tenantId: string, supplierId: string, billNo: string, exceptEventId: string, db: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)) {
  const { rows } = await db.raw(
    `select event_id from foulad_erp_outbox where tenant_id = ? and type = 'purchase.invoiced' and deleted_at is null and status <> 'failed_permanent'
        and payload->>'supplier_id' = ? and payload->>'bill_no' = ? and event_id <> ? limit 1`, [tenantId, supplierId, billNo, exceptEventId])
  return (rows[0]?.event_id as string | undefined) ?? null
}
const duplicateBill = (eventId: string) => new FouladError("conflict", "A supplier bill with this supplier and bill number is already recorded", { reason: "duplicate_bill", event_id: eventId })

/** A live (not failed) event of this business of `type` whose payload has `payload->>field = value`, other than `exceptEventId`. */
async function liveEvent(c: any, tenantId: string, type: string, field: string, value: string, exceptEventId = "") {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select event_id from foulad_erp_outbox where tenant_id = ? and type = ? and deleted_at is null and status <> 'failed_permanent' and payload->>? = ? and event_id <> ? limit 1`, [tenantId, type, field, value, exceptEventId])
  return (rows[0]?.event_id as string | undefined) ?? null
}

/** Statements already imported for this account with the very same lines (a re-import under a new key would post every line twice). */
async function duplicateStatement(c: any, tenantId: string, ev: any, exceptEventId: string) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select event_id from foulad_erp_outbox where tenant_id = ? and type = 'bank.statement_imported' and deleted_at is null and status <> 'failed_permanent'
        and payload->>'bank_account_code' = ? and payload->'lines' = ?::jsonb and event_id <> ? limit 1`, [tenantId, ev.bank_account_code, JSON.stringify(ev.lines), exceptEventId])
  return (rows[0]?.event_id as string | undefined) ?? null
}

/** A filed (live) VAT period of this business overlapping [start, end], other than `exceptEventId`. */
export async function closedPeriodOverlapping(c: any, tenantId: string, start: string, end: string, exceptEventId = "") {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select event_id, payload->>'period_start' as period_start, payload->>'period_end' as period_end from foulad_erp_outbox
      where tenant_id = ? and type = 'vat.period_closed' and deleted_at is null and status <> 'failed_permanent' and event_id <> ?
        and payload->>'period_start' <= ? and payload->>'period_end' >= ? limit 1`, [tenantId, exceptEventId, end, start])
  return (rows[0] as { event_id: string; period_start: string; period_end: string } | undefined) ?? null
}

/** The live (not failed) vat.period_closed of this business for exactly these dates and this return reference, or null. */
export async function filedReturnEvent(c: any, tenantId: string, start: string, end: string, reference: string) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select event_id from foulad_erp_outbox where tenant_id = ? and type = 'vat.period_closed' and deleted_at is null and status <> 'failed_permanent'
        and payload->>'period_start' = ? and payload->>'period_end' = ? and payload->>'return_reference' = ? order by created_at asc limit 1`, [tenantId, start, end, reference])
  return (rows[0]?.event_id as string | undefined) ?? null
}

/** `poDeps`: the dependencies that are purchase-order events (an order's create and open): the ones that must be released before this row. */
type Shaped = { type: PurchasingEventType; event: Record<string, unknown>; dependsOn: string[]; poDeps?: string[] }

/** A cancelled order accepts nothing more (ERP would answer 422 and the row would be a permanent dead letter): refused here, 409. */
async function refuseCancelled(ctx: Ctx, orderId: string) {
  const cancelled = await latestOrderEvent(ctx.container, ctx.tenantId!, orderId, "purchase_order.cancelled")
  if (cancelled) throw new FouladError("conflict", "This purchase order is cancelled", { reason: "purchase_order_cancelled", po_id: orderId, cancelled_by: cancelled.event_id })
}

/** A procurement row is a purchase_order.* event, or a supplier bill that names an order (it waits for the order's open). */
const isProcurementRow = (kind: string, event: Record<string, unknown>) => isProcurementKind(kind) || (kind === "purchase.invoiced" && !!event.purchase_order_event_id)

/**
 * With SEDRA_ERP_PROCUREMENT on, a new procurement row may only wait for rows that can still be delivered. A dependency that is held
 * (an older create or open nobody released yet) or dead-lettered would leave the new row pending for ever (delivery waits for every
 * dependency to be applied), so it is refused: 409 purchase_order_dependency_held. While the flag is off the new row is held itself
 * and is released with its dependencies, in order, by accounting.release_held.
 */
async function requireDeliverableDeps(ctx: Ctx, ids: string[]) {
  for (const id of ids) {
    const dep = await findByEventId(ctx.container, id)
    if (!dep || dep.tenant_id !== ctx.tenantId) throw new FouladError("not_found", "A purchase order record this one waits for is missing", { reason: "purchase_order_not_found", event_id: id })
    if (dep.status === "held") throw new FouladError("conflict", "A purchase order record this one waits for is still held: release it first (accounting.release_held), then record this again", { reason: "purchase_order_dependency_held", event_id: id, held_reason: dep.last_error_reason ?? null })
    if (!["pending", "sent", "applied"].includes(dep.status)) throw new FouladError("conflict", "A purchase order record this one waits for was refused or skipped", { reason: "purchase_order_failed", event_id: id })
  }
}

async function shape(ctx: Ctx, kind: PurchasingEventType, input: any, eventId: string): Promise<Shaped> {
  if (kind === "purchase.invoiced") {
    const ev: any = buildInvoiceEvent(eventId, input)
    const dep: string[] = []
    const poDeps: string[] = []
    if (ev.purchase_order_event_id) {
      const order = await ownEvent(ctx.container, ctx.tenantId!, String(ev.purchase_order_event_id), "purchase_order.create", "purchase_order_not_found", "purchase_order_failed", "purchase order")
      // ERP needs the order submitted before it is billed against: wait for the latest open, and never for a cancelled order.
      await refuseCancelled(ctx, order.event_id)
      const opened = await latestOrderEvent(ctx.container, ctx.tenantId!, order.event_id, "purchase_order.opened")
      if (!opened) throw new FouladError("conflict", "Open the purchase order before billing against it", { reason: "purchase_order_not_open", po_id: order.event_id })
      dep.push(order.event_id, opened.event_id)
      poDeps.push(order.event_id, opened.event_id)
    }
    for (const a of ev.advances ?? []) {
      const adv = await ownEvent(ctx.container, ctx.tenantId!, a.advance_event_id, "supplier.advance_paid", "advance_not_found", "advance_failed", "supplier advance")
      if (adv.payload?.supplier_id && adv.payload.supplier_id !== ev.supplier_id) throw advanceMismatch(adv.event_id, eventId)
      dep.push(adv.event_id)
    }
    return { type: kind, event: ev, dependsOn: dep, poDeps }
  }
  if (kind === "purchase_order.create") return { type: kind, event: buildPurchaseOrderEvent(eventId, input), dependsOn: [] }
  if (kind === "purchase_order.updated") {
    const order = await ownEvent(ctx.container, ctx.tenantId!, input.po_id, "purchase_order.create", "purchase_order_not_found", "purchase_order_failed", "purchase order")
    await refuseCancelled(ctx, order.event_id)
    const last = await latestOrderEvent(ctx.container, ctx.tenantId!, order.event_id, "purchase_order.updated")
    const dep = [order.event_id, ...(last ? [last.event_id] : [])]
    return { type: kind, event: buildPurchaseOrderUpdateEvent(eventId, (last?.version ?? 0) + 1, input), dependsOn: dep, poDeps: dep }
  }
  if (kind === "purchase_order.opened" || kind === "purchase_order.cancelled" || kind === "purchase_order.received") {
    const order = await ownEvent(ctx.container, ctx.tenantId!, input.po_id, "purchase_order.create", "purchase_order_not_found", "purchase_order_failed", "purchase order")
    await refuseCancelled(ctx, order.event_id)
    const dep = [order.event_id]
    // An order is opened before goods are received against it, and a receipt waits for the open (ERP refuses a receipt for a draft).
    if (kind === "purchase_order.received") {
      const opened = await latestOrderEvent(ctx.container, ctx.tenantId!, order.event_id, "purchase_order.opened")
      if (!opened) throw new FouladError("conflict", "Open the purchase order before receiving goods against it", { reason: "purchase_order_not_open", po_id: order.event_id })
      dep.push(opened.event_id)
    }
    const ev = kind === "purchase_order.received" ? buildPurchaseOrderReceivedEvent(eventId, input) : buildPurchaseOrderRefEvent(kind, eventId, input)
    return { type: kind, event: ev, dependsOn: dep, poDeps: dep }
  }
  if (kind === "supplier.advance_paid") return { type: kind, event: buildAdvanceEvent(eventId, input), dependsOn: [] }
  if (kind === "supplier.advance_allocated") {
    const ev = buildAllocationEvent(eventId, input)
    const adv = await ownEvent(ctx.container, ctx.tenantId!, input.advance_event_id, "supplier.advance_paid", "advance_not_found", "advance_failed", "supplier advance")
    const bill = await ownEvent(ctx.container, ctx.tenantId!, input.purchase_event_id, "purchase.invoiced", "bill_not_found", "bill_failed", "supplier bill")
    if (sameSupplier(adv, bill)) throw advanceMismatch(adv.event_id, bill.event_id)
    return { type: kind, event: ev, dependsOn: [adv.event_id, bill.event_id] }
  }
  if (kind === "purchase.paid") {
    const ev = buildPaymentEvent(eventId, input)
    const bill = await billOf(ctx.container, ctx.tenantId!, input.purchase_event_id)
    return { type: kind, event: ev, dependsOn: [bill.event_id] }
  }
  if (kind === "supplier.upserted") {
    const last = await latestSupplierEvent(ctx.container, ctx.tenantId!, String(input.supplier_id ?? ""))
    return { type: kind, event: buildSupplierEvent(eventId, (last?.version ?? 0) + 1, mergeSupplierInput(input, last?.payload)), dependsOn: last ? [last.event_id] : [] }
  }
  if (kind === "purchase.returned") {
    const ev = buildReturnEvent(eventId, input)
    const bill = await ownEvent(ctx.container, ctx.tenantId!, input.purchase_event_id, "purchase.invoiced", "bill_not_found", "bill_failed", "supplier bill")
    return { type: kind, event: ev, dependsOn: [bill.event_id] }
  }
  if (kind === "purchase.refunded") {
    const ev = buildRefundEvent(eventId, input)
    const ret = await ownEvent(ctx.container, ctx.tenantId!, input.purchase_return_event_id, "purchase.returned", "return_not_found", "return_failed", "supplier return")
    return { type: kind, event: ev, dependsOn: [ret.event_id] }
  }
  if (kind === "department.upserted") {
    const ev = buildDepartmentEvent(eventId, input)
    const dep: string[] = []
    if (ev.parent_code) {
      const parent = await liveEvent(ctx.container, ctx.tenantId!, "department.upserted", "code", String(ev.parent_code), eventId)
      if (!parent) throw new FouladError("not_found", "The parent department is not recorded for this business", { reason: "parent_not_found" })
      dep.push(parent)
    }
    return { type: kind, event: ev, dependsOn: dep }
  }
  if (kind === "cost_center.upserted" || kind === "asset.acquired" || kind === "budget.set") {
    const ev: any = kind === "cost_center.upserted" ? buildCostCenterEvent(eventId, input) : kind === "asset.acquired" ? buildAssetEvent(eventId, input) : buildBudgetEvent(eventId, input)
    const ref = kind === "cost_center.upserted" ? ev.parent_code : ev.cost_center
    const dep: string[] = []
    if (ref) {
      const found = await liveEvent(ctx.container, ctx.tenantId!, "cost_center.upserted", "code", String(ref), eventId)
      if (!found) throw new FouladError("not_found", "No cost center with this code is recorded for this business", { reason: "cost_center_not_found" })
      dep.push(found)
    }
    return { type: kind, event: ev, dependsOn: dep }
  }
  if (kind === "vat.payment_recorded") {
    const ev = buildVatPaymentEvent(eventId, input)
    const filed = await filedReturnEvent(ctx.container, ctx.tenantId!, String(ev.period_start), String(ev.period_end), String(ev.return_reference))
    if (!filed) throw new FouladError("unprocessable", "No VAT return filed for exactly this period and reference: close the period first (finance.vat.close_period)", { reason: "vat_period_not_filed" })
    return { type: kind, event: ev, dependsOn: [filed] }
  }
  if (kind === "bank_account.upserted") return { type: kind, event: buildBankAccountEvent(eventId, input), dependsOn: [] }
  if (kind === "bank.statement_imported") {
    const ev = buildStatementEvent(eventId, input)
    const account = await liveEvent(ctx.container, ctx.tenantId!, "bank_account.upserted", "code", String(ev.bank_account_code), eventId)
    if (!account) throw new FouladError("not_found", "No bank account with this code is recorded for this business", { reason: "bank_account_not_found" })
    const dup = await duplicateStatement(ctx.container, ctx.tenantId!, ev, eventId)
    if (dup) throw new FouladError("conflict", "A statement with exactly these lines is already imported for this bank account", { reason: "duplicate_statement", event_id: dup })
    return { type: kind, event: ev, dependsOn: [account] }
  }
  if (kind === "vat.period_closed") {
    const ev = buildVatCloseEvent(eventId, input)
    const overlap = await closedPeriodOverlapping(ctx.container, ctx.tenantId!, String(ev.period_start), String(ev.period_end), eventId)
    if (overlap) throw new FouladError("conflict", "This period overlaps a period already marked as filed", { reason: "period_overlap", event_id: overlap.event_id, period_start: overlap.period_start, period_end: overlap.period_end })
    return { type: kind, event: ev, dependsOn: [] }
  }
  const ev = buildClearEvent(eventId, input)
  return { type: kind, event: ev, dependsOn: await checkClearable(ctx.container, ctx.tenantId!, input.items, eventId) }
}

/** Side-effect-free: the validated event that would be enqueued (dry run and approval preview). */
export async function previewPurchasing(ctx: Ctx, kind: PurchasingEventType, input: any, env: NodeJS.ProcessEnv = process.env) {
  requireVatPaymentEmitter(kind, env)
  await requireActiveErp(ctx.container, ctx.tenantId!, env)
  const previewId = eventIdFor(kind, ctx.tenantId!, ctx.actor, ctx.idempotencyKey ?? "preview")
  const s = await shape(ctx, kind, input, previewId)
  if (procurementEnabled(env) && isProcurementRow(kind, s.event)) await requireDeliverableDeps(ctx, s.poDeps ?? [])
  if (kind === "purchase.invoiced") {
    const dup = await duplicateBillOf(ctx.container, ctx.tenantId!, String(s.event.supplier_id), String(s.event.bill_no), previewId)
    if (dup) throw duplicateBill(dup)
  }
  return { would_enqueue: { type: s.type, event: { ...s.event, event_id: undefined }, waits_for: s.dependsOn, ...(isProcurementRow(kind, s.event) && !procurementEnabled(env) ? { held: HELD_PROCUREMENT_UNCONFIRMED } : {}) }, beta: true }
}

/** Validates, then enqueues exactly one event. Nothing is enqueued when the business is not active or the input is refused. */
export async function recordPurchasing(ctx: Ctx, kind: PurchasingEventType, input: any, env: NodeJS.ProcessEnv = process.env) {
  const tenantId = ctx.tenantId!
  requireVatPaymentEmitter(kind, env)
  await requireActiveErp(ctx.container, tenantId, env)
  const eventId = eventIdFor(kind, tenantId, ctx.actor, keyOf(ctx))
  // The event id comes from the idempotency key; the hash of the request lets a reused key with different content be told apart from a replay.
  const requestHash = crypto.createHash("sha256").update(stableJson({ kind, input }), "utf8").digest("hex")
  let s = await shape(ctx, kind, input, eventId)
  // Procurement is held (stored, never delivered) until ERP confirms the wire on issue 39 and SEDRA_ERP_PROCUREMENT is turned on.
  // A supplier bill that names an order is part of the same chain: held with the order, released with it. The payload is built once here
  // and never rewritten (a replay of the key returns the stored row; releasing only changes status, never the payload).
  const enqueue = async () => {
    const procurement = isProcurementRow(kind, s.event)
    const enabled = procurementEnabled(env)
    if (procurement && enabled && !(await findByEventId(ctx.container, eventId))) await requireDeliverableDeps(ctx, s.poDeps ?? [])
    const hold = procurement && !enabled ? { hold: HELD_PROCUREMENT_UNCONFIRMED } : {}
    return enqueueErpEvent(ctx.container, { tenantId, type: kind as any, eventId, sourceId: eventId, event: s.event, actor: actorOf(ctx), dependsOn: s.dependsOn, meta: { request_hash: requestHash, ...(procurement ? { procurement: { kind } } : {}) }, ...hold }, env)
  }
  let r: Awaited<ReturnType<typeof enqueueErpEvent>>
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
  } else if (kind === "bank.cleared") {
    // Two clearances with different keys cannot both take the same item: the re-check and the enqueue run under a per-business lock.
    r = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [bankItemsLockKey(tenantId)])
      if (!(await findByEventId(ctx.container, eventId))) {
        const dup = await alreadyCleared(ctx.container, tenantId, s.dependsOn, eventId, trx)
        if (dup.length) throw alreadyClearedError(dup)
        const taken = await alreadyAllocated(trx, tenantId, s.dependsOn)
        if (taken.length) throw alreadyAllocatedError(taken)
      }
      return enqueue()
    })
  } else if (kind === "purchase_order.updated" || kind === "purchase_order.received" || kind === "purchase_order.opened" || kind === "purchase_order.cancelled") {
    // Updates take the next version and every follow-up reads the order's current events under one per-order lock, so two requests with different keys cannot interleave.
    const po = String(input.po_id)
    r = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:purchase-order:${tenantId}:${po}`])
      if (!(await findByEventId(ctx.container, eventId))) s = await shape(ctx, kind, input, eventId)
      return enqueue()
    })
  } else if (kind === "supplier.upserted") {
    // The next version is read under a per-supplier lock, so two edits with different keys get versions in order and each waits for the previous one.
    const supplier = String(s.event.supplier_id)
    r = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:supplier:${tenantId}:${supplier}`])
      if (!(await findByEventId(ctx.container, eventId))) {
        const last = await latestSupplierEvent(ctx.container, tenantId, supplier, trx)
        s = { type: kind, event: buildSupplierEvent(eventId, (last?.version ?? 0) + 1, mergeSupplierInput(input, last?.payload)), dependsOn: last ? [last.event_id] : [] }
      }
      return enqueue()
    })
  } else if (kind === "bank.statement_imported" || kind === "vat.period_closed") {
    // Same-content statements and overlapping filed periods are refused under a per-business lock, so two requests with different keys cannot both pass.
    r = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:${kind}:${tenantId}`])
      if (!(await findByEventId(ctx.container, eventId))) await shape(ctx, kind, input, eventId)
      return enqueue()
    })
  } else r = await enqueue()
  if (r.status === "skipped") throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: r.reason })
  // The same key (same event id) with different content: the stored row is never rewritten (enqueue refuses a held, sent or applied row whose event differs).
  if (r.status === "refused") throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
  // The same key (same event id) with different content: the stored row is never rewritten (enqueue refuses a held, sent or applied row whose event differs).
  if (r.status === "refused") throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
  if (r.status === "exists" && r.row.meta?.request_hash && r.row.meta.request_hash !== requestHash) {
    throw new FouladError("idempotency_conflict", "idempotency_key was already used with a different request")
  }
  if (r.row.status === "failed_permanent") throw new FouladError("unprocessable", "ERP would refuse this record", { reason: "erp_contract_violation", violation: r.row.last_error_reason ?? null })
  return { ...shapeRow(r.row), duplicate: r.status === "exists", beta: true }
}

/* ------------------------------------------------------------------ status */

const moneyStr = (n: unknown) => (typeof n === "number" ? n.toFixed(3) : typeof n === "string" && /^\d{1,9}\.\d{3}$/.test(n) ? n : null)   // payment.reversed carries an exact decimal string

function summaryOf(row: any) {
  const p = row.payload ?? {}
  if (row.type === "purchase.invoiced") return { date: p.date ?? null, supplier_id: p.supplier_id ?? null, bill_no: p.bill_no ?? null, lines: Array.isArray(p.lines) ? p.lines.length : 0, vat: p.vat ?? null, ...(Array.isArray(p.advances) ? { advances: p.advances.length } : {}) }
  if (row.type === "supplier.upserted") return { supplier_id: p.supplier_id ?? null, version: p.version ?? null, name_en: p.name_en ?? null }
  if (row.type === "purchase.returned") return { date: p.date ?? null, purchase_event_id: p.purchase_event_id ?? null, lines: Array.isArray(p.lines) ? p.lines.length : 0, reason: p.reason ?? null }
  if (row.type === "purchase.refunded") return { date: p.date ?? null, purchase_return_event_id: p.purchase_return_event_id ?? null, amount: moneyStr(p.amount), paid_to: p.paid_to ?? null }
  if (row.type === "purchase_order.create") return { date: p.date ?? null, required_by: p.required_by ?? null, supplier_id: p.supplier_id ?? null, lines: Array.isArray(p.lines) ? p.lines.length : 0 }
  if (row.type === "purchase_order.updated") return { po_id: p.po_id ?? null, version: p.version ?? null, lines: Array.isArray(p.lines) ? p.lines.length : null }
  if (row.type === "purchase_order.opened" || row.type === "purchase_order.cancelled") return { po_id: p.po_id ?? null }
  if (row.type === "purchase_order.received") return { po_id: p.po_id ?? null, received_at: p.lines?.[0]?.received_at ?? null, lines: Array.isArray(p.lines) ? p.lines.length : 0 }
  if (row.type === "supplier.advance_paid") return { date: p.date ?? null, supplier_id: p.supplier_id ?? null, amount: moneyStr(p.amount), paid_from: p.paid_from ?? null }
  if (row.type === "supplier.advance_allocated") return { date: p.date ?? null, advance_event_id: p.advance_event_id ?? null, purchase_event_id: p.purchase_event_id ?? null, amount: moneyStr(p.amount) }
  if (row.type === "purchase.paid") return { date: p.date ?? null, purchase_event_id: p.purchase_event_id ?? null, amount: moneyStr(p.amount), paid_from: p.paid_from ?? null }
  if (row.type === "department.upserted") return { code: p.code ?? null, name_en: p.name_en ?? null, parent_code: p.parent_code ?? null }
  if (row.type === "cost_center.upserted") return { code: p.code ?? null, name_en: p.name_en ?? null, parent_code: p.parent_code ?? null }
  if (row.type === "asset.acquired") return { date: p.date ?? null, name: p.name ?? null, category: p.category ?? null, cost: moneyStr(p.cost), useful_life_months: p.useful_life_months ?? null, cost_center: p.cost_center ?? null }
  if (row.type === "budget.set") return { category: p.category ?? null, year: p.year ?? null, amount: moneyStr(p.amount), cost_center: p.cost_center ?? null }
  if (row.type === "bank_account.upserted") return { code: p.code ?? null, account_name: p.account_name ?? null, bank_name: p.bank_name ?? null, is_default: p.is_default ?? null }
  if (row.type === "bank.statement_imported") return { bank_account_code: p.bank_account_code ?? null, lines: Array.isArray(p.lines) ? p.lines.length : 0 }
  if (row.type === "vat.payment_recorded") return { date: p.date ?? null, direction: p.direction ?? null, amount: moneyStr(p.amount), period_start: p.period_start ?? null, period_end: p.period_end ?? null, return_reference: p.return_reference ?? null, paid_from: p.paid_from ?? null }
  if (row.type === "vat.period_closed") return { period_start: p.period_start ?? null, period_end: p.period_end ?? null, return_reference: p.return_reference ?? null }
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

/* ------------------------------------------------------------------ clearable items */

export type ClearableInput = { cleared?: boolean; from?: string; to?: string; limit?: number; cursor?: string }
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}[ T][\d:.]+([+-]\d{2}(:?\d{2})?|Z)?$/

/** Opaque keyset cursor over (created_at, id), newest first. The timestamp is Postgres's own text, so no precision is lost. */
export const encodeClearableCursor = (at: string, id: string) => Buffer.from(`${at}|${id}`, "utf8").toString("base64url")
export function decodeClearableCursor(cursor: string): { at: string; id: string } {
  const [at, id, extra] = Buffer.from(String(cursor), "base64url").toString("utf8").split("|")
  if (!at || !id || extra !== undefined || !CURSOR_AT.test(at) || !/^[A-Za-z0-9_]{1,64}$/.test(id)) throw new FouladError("invalid_input", "cursor is not valid", { field: "cursor" })
  return { at, id }
}

const partyOf = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 140) : null)

/** One item for the app: amount as a decimal string (the ERP ledger is BHD), accounting state, cleared flags and why it cannot be cleared. */
export function shapeClearable(row: any, allocatedMilli = 0) {
  const p = row.payload ?? {}
  const state = stateOf(row)
  const cleared = !!row.cleared_by_event_id
  const reason = cleared ? "already_cleared" : state === "failed" ? "item_failed" : allocatedMilli > 0 ? "allocated" : null
  const total = allocMilliOfStored(p.amount)
  return {
    event_id: row.event_id, type: row.type, amount: moneyStr(p.amount), currency: "BHD", date: typeof p.date === "string" ? p.date : null,
    // What bank allocation holds of this item and what is left to allocate (the lesser-of amount rule needs the item's remaining).
    allocated: allocMoneyOf(Math.min(allocatedMilli, Math.max(total, 0))), remaining: allocMoneyOf(Math.max(total - allocatedMilli, 0)),
    party: partyOf(p.customer_name) ?? partyOf(p.supplier_name) ?? partyOf(row.supplier), state,
    cleared, cleared_on: cleared ? row.cleared_on ?? null : null, cleared_by_event_id: cleared ? row.cleared_by_event_id : null,
    clearable: !reason, reason,
  }
}

/**
 * The business's bank items a statement could clear, newest first, from the ERP outbox. Cleared = listed by a live bank.cleared of the SAME
 * business (pending, sent or applied; a dead-lettered clearance does not count). Every table access is filtered by tenant_id. Without an
 * active binding it is an explicit empty state, never an error.
 */
export async function listClearableItems(c: any, tenantId: string, i: ClearableInput, opts: { env?: NodeJS.ProcessEnv; gate?: { ok: boolean; reason?: string } } = {}) {
  const gate = opts.gate ?? (await erpEligible(c, tenantId, opts.env ?? process.env))
  if (!gate.ok) return { available: false, reason: "erp_not_active", why: (gate as any).reason, beta: true, items: [], count: 0, next_cursor: null }
  for (const f of ["from", "to"] as const) if (i[f] !== undefined && !realDate(i[f])) throw new FouladError("invalid_input", `${f} must be a real date (YYYY-MM-DD)`, { field: f })
  const limit = Math.min(Math.max(i.limit ?? 50, 1), 200)
  const cursor = i.cursor ? decodeClearableCursor(i.cursor) : null
  const where: string[] = []
  const params: any[] = [tenantId, tenantId, tenantId]
  if (i.from) { where.push("o.payload->>'date' >= ?"); params.push(i.from) }
  if (i.to) { where.push("o.payload->>'date' <= ?"); params.push(i.to) }
  where.push(i.cleared ? "k.event_id is not null" : "k.event_id is null")
  if (cursor) { where.push("(o.created_at, o.id) < (?::timestamptz, ?)"); params.push(cursor.at, cursor.id) }
  params.push(limit + 1)
  const db = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await db.raw(
    `select o.id, o.event_id, o.type, o.status, o.payload, o.created_at::text as created_at_txt, k.event_id as cleared_by_event_id, k.payload->>'date' as cleared_on,
            bl.payload->>'supplier_name' as supplier
       from foulad_erp_outbox o
       left join lateral (select b.event_id, b.payload from foulad_erp_outbox b
                           where b.tenant_id = ? and b.tenant_id = o.tenant_id and b.type = 'bank.cleared' and b.deleted_at is null and b.status in ('pending', 'sent', 'applied')
                             and jsonb_typeof(b.payload->'items') = 'array' and b.payload->'items' @> to_jsonb(o.event_id)
                           order by b.created_at asc, b.id asc limit 1) k on true
       left join foulad_erp_outbox bl on bl.tenant_id = ? and bl.tenant_id = o.tenant_id and bl.type = 'purchase.invoiced' and bl.deleted_at is null
                                      and o.type = 'purchase.paid' and bl.event_id = o.payload->>'purchase_event_id'
      where o.tenant_id = ? and o.deleted_at is null and o.type in (${CLEARABLE_TYPES.map((t) => `'${t}'`).join(", ")}) and ${where.join(" and ")}
      order by o.created_at desc, o.id desc limit ?`, params)
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  const held = await allocatedByItem(db, tenantId)
  const items = page.map((r: any) => shapeClearable(r, held.get(r.event_id) ?? 0))
  return { available: true, beta: true, count: items.length, items, next_cursor: rows.length > limit && last ? encodeClearableCursor(last.created_at_txt, last.id) : null }
}

/**
 * This business's suppliers, as accounting knows them: one row per supplier_id used on a supplier bill
 * (finance.purchases.invoice) that is not a dead letter. ERP creates the supplier from the first bill, so this is the
 * list of ids that `finance.erp_report` `supplier_statement` accepts as `party_id`. Read from Core's own outbox (no ERP
 * call). The name is the one sent with the earliest bill that carried a name (ERP's name for it); null when none did.
 */
export async function listSuppliers(c: any, tenantId: string, i: { q?: string; limit?: number }, db: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)) {
  const limit = Math.min(Math.max(i.limit ?? 100, 1), 500)
  const q = i.q?.trim().toLowerCase()
  const like = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null
  // A supplier is known from its bills and/or its master record (finance.purchases.suppliers.upsert, newest version wins).
  const { rows } = await db.raw(
    `with bills as (
       select payload->>'supplier_id' as supplier_id,
              (array_agg(payload->>'supplier_name' order by created_at asc) filter (where coalesce(payload->>'supplier_name', '') <> ''))[1] as name,
              count(*)::int as bills, max(payload->>'date') as last_bill_date
         from foulad_erp_outbox where tenant_id = ? and type = 'purchase.invoiced' and deleted_at is null and status <> 'failed_permanent' group by 1),
     masters as (
       select distinct on (payload->>'supplier_id') payload->>'supplier_id' as supplier_id, payload as master
         from foulad_erp_outbox where tenant_id = ? and type = 'supplier.upserted' and deleted_at is null and status <> 'failed_permanent'
        order by payload->>'supplier_id', (payload->>'version')::int desc, created_at desc)
     select supplier_id, name, bills, last_bill_date, master from (
       select coalesce(b.supplier_id, m.supplier_id) as supplier_id, coalesce(m.master->>'name_en', b.name) as name, coalesce(b.bills, 0) as bills, b.last_bill_date, m.master
         from bills b full outer join masters m on m.supplier_id = b.supplier_id) s
      where supplier_id is not null${q ? ` and (lower(supplier_id) like ? or lower(coalesce(name, '')) like ?)` : ""}
      order by last_bill_date desc nulls last, supplier_id
      limit ?`,
    [tenantId, tenantId, ...(like ? [like, like] : []), limit]
  )
  return {
    suppliers: (rows as any[]).map((r) => ({
      supplier_id: r.supplier_id, party_id: r.supplier_id, name: r.name ?? null, bills: Number(r.bills), last_bill_date: r.last_bill_date ?? null,
      // Additive: the master record, null for a supplier known only from its bills.
      name_ar: r.master?.name_ar ?? null, vat_number: r.master?.vat_number ?? null, commercial_registration: r.master?.commercial_registration ?? null,
      email: r.master?.email ?? null, phone: r.master?.phone ?? null, billing_address: r.master?.billing_address ?? null, master_version: r.master?.version ?? null,
    })),
    count: rows.length,
    beta: true,
  }
}
