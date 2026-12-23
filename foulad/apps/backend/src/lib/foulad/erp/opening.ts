import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { FouladError } from "../errors"
import { erpBusinessOf } from "./business"
import { erpContractViolation, isBhd, localDate, ORDER_FIELDS, WALKIN_KEY, type Built } from "./events"
import { emitCustomerMaster } from "./master"
import { enqueueErpEvent, erpEligible, findByEventId, type ErpActor } from "./outbox"
import { settleDeterministic } from "./enqueue-settle"

/**
 * Historical opening receivables (sedra-erp#51, `opening.receivable`). An order invoiced before the books started is never sent
 * (a `pre_ledger` skipped row). What the customer still owed on it when the books started is its opening receivable: the
 * order total less what was paid (net of refunds) BEFORE the books start. Payments after that point arrive as unallocated
 * deposits, which ERP allocates against this receivable, so nothing is counted twice. An order with nothing owed, a
 * cancelled order or a non-BHD order sends nothing. One event per order (`ord_<order id>:opening`), so a repeat is a no-op.
 *
 * Never automatic: a person (or an approved proposal) imports a business's opening receivables, and `dry_run` lists exactly
 * what would be sent first.
 */
export const openingEventId = (orderId: string) => `ord_${orderId}:opening`
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const svc = (c: any) => c.resolve(ERP_MODULE)

/** What was paid for an order, net of refunds, before `before` (BHD string, 3 decimals). */
export async function paidBefore(c: any, orderId: string, before: Date): Promise<string> {
  const base = `from order_payment_collection opc join payment p on p.payment_collection_id = opc.payment_collection_id`
  const { rows: cap } = await pg(c).raw(`select coalesce(sum(x.amount), 0)::text as n ${base} join capture x on x.payment_id = p.id where opc.order_id = ? and opc.deleted_at is null and x.deleted_at is null and x.created_at < ?`, [orderId, before])
  const { rows: ref } = await pg(c).raw(`select coalesce(sum(x.amount), 0)::text as n ${base} join refund x on x.payment_id = p.id where opc.order_id = ? and opc.deleted_at is null and x.deleted_at is null and x.status <> 'failed' and x.created_at < ?`, [orderId, before])
  return MathBN.sub(cap[0]?.n ?? "0", ref[0]?.n ?? "0").toString()
}

export type OpeningBuilt = Built<{ type: "opening.receivable"; event_id: string; order_id: string; date: string; amount: number; customer_id?: string; walkin_key?: string; customer_name?: string }, { total: string; paid_before: string }>

/** Pure: the opening.receivable of an order, or why it sends nothing (`settled`, `cancelled`, `unsupported_currency`). */
export function buildOpeningEvent(order: any, paidBeforeBooks: string, opts: { timeZone?: string }): OpeningBuilt | { ok: false; reason: "settled" | "cancelled" | "unsupported_currency" | "invalid_amount" } {
  if (order.canceled_at) return { ok: false, reason: "cancelled" }
  if (!isBhd(String(order.currency_code ?? "").toLowerCase())) return { ok: false, reason: "unsupported_currency" }
  const owed = MathBN.sub(order.total ?? 0, paidBeforeBooks)
  if (MathBN.lte(owed, 0)) return { ok: false, reason: "settled" }
  const amount = Number(MathBN.convert(owed).toString())
  if (!Number.isFinite(amount) || Number(amount.toFixed(3)) <= 0) return { ok: false, reason: "invalid_amount" }
  const name = [order.customer?.first_name, order.customer?.last_name].map((s: any) => String(s ?? "").trim()).filter(Boolean).join(" ")
  return {
    ok: true,
    event: {
      type: "opening.receivable", event_id: openingEventId(order.id), order_id: order.id, date: localDate(order.created_at, opts.timeZone), amount: Number(amount.toFixed(3)),
      ...(order.customer_id ? { customer_id: String(order.customer_id) } : { walkin_key: WALKIN_KEY }), ...(name ? { customer_name: name.slice(0, 140) } : {}),
    },
    core: { total: String(order.total ?? "0"), paid_before: paidBeforeBooks },
  }
}

export type OpeningResult = { order_id: string; status: "sent" | "would_send" | "exists" | "skipped"; reason?: string; amount?: string; event_id?: string }

/** Skipped pre-ledger invoices of the business (the orders whose opening receivable is not yet sent), oldest first. */
async function candidates(c: any, tenantId: string, orderIds: string[] | undefined, limit: number): Promise<string[]> {
  const { rows } = await pg(c).raw(
    `select source_id from foulad_erp_outbox where tenant_id = ? and type = 'order.invoiced' and status = 'skipped' and last_error_reason = 'pre_ledger' and deleted_at is null
        ${orderIds?.length ? "and source_id = any(?)" : ""} order by created_at asc, id asc limit ?`, orderIds?.length ? [tenantId, orderIds, limit] : [tenantId, limit])
  return rows.map((r: any) => String(r.source_id))
}

/**
 * Sends (or, with dry_run, lists) the opening receivables of a business's pre-ledger orders. Returns one result per order and the
 * totals. 409 erp_not_active without an active ERP binding; nothing is enqueued then.
 */
export async function importOpeningReceivables(c: any, tenantId: string, actor: ErpActor, opts: { dry_run?: boolean; order_ids?: string[]; limit?: number } = {}, env: NodeJS.ProcessEnv = process.env) {
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) throw new FouladError("conflict", "Accounting (ERP) is not active for this business, so nothing was recorded", { reason: "erp_not_active", why: gate.reason })
  const biz = await erpBusinessOf(c, tenantId)
  if (!biz?.books_start_at) throw new FouladError("conflict", "The books of this business have not started yet", { reason: "books_not_started" })
  const books = new Date(biz.books_start_at)
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200)
  const ids = await candidates(c, tenantId, opts.order_ids, limit)
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const results: OpeningResult[] = []
  let total = MathBN.convert(0)
  for (const orderId of ids) {
    const eventId = openingEventId(orderId)
    if (await findByEventId(c, eventId)) { results.push({ order_id: orderId, status: "exists", event_id: eventId }); continue }
    const { data: [order] } = await query.graph({ entity: "order", fields: ORDER_FIELDS, filters: { id: orderId } })
    if (!order) { results.push({ order_id: orderId, status: "skipped", reason: "order_not_found" }); continue }
    const built = buildOpeningEvent(order, await paidBefore(c, orderId, books), { timeZone: gate.tenant.timezone })
    if (!built.ok) { results.push({ order_id: orderId, status: "skipped", reason: built.reason }); continue }
    const violation = erpContractViolation(built.event)
    if (violation) { results.push({ order_id: orderId, status: "skipped", reason: `contract: ${violation}` }); continue }
    total = MathBN.add(total, built.event.amount)
    if (opts.dry_run) { results.push({ order_id: orderId, status: "would_send", amount: built.event.amount.toFixed(3), event_id: eventId }); continue }
    const deps: string[] = []
    if (order.customer_id) {
      const m = await emitCustomerMaster(c, String(order.customer_id), { env, tenantId, requireLedger: false })
      if ("row" in m && m.row?.status !== "failed_permanent") deps.push(m.row.event_id)
    }
    const r = settleDeterministic(c, await enqueueErpEvent(c, { tenantId, type: "opening.receivable", eventId, sourceId: orderId, event: built.event, actor, dependsOn: deps, meta: { core: built.core } }, env), "opening receivable")
    results.push(r.status === "skipped" ? { order_id: orderId, status: "skipped", reason: r.reason } : { order_id: orderId, status: r.status === "exists" ? "exists" : "sent", amount: built.event.amount.toFixed(3), event_id: eventId })
  }
  const count = (s: OpeningResult["status"]) => results.filter((r) => r.status === s).length
  return {
    dry_run: !!opts.dry_run, books_start_at: books.toISOString(), considered: ids.length, would_send: count("would_send"), sent: count("sent"), already_sent: count("exists"), skipped: count("skipped"),
    total_amount: total.toString(), currency: "BHD", has_more: ids.length === limit, results, beta: true,
  }
}
