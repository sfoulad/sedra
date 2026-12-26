import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TenantScope, vendorOrderShares } from "./scope"
import { TENANT_MODULE } from "../../modules/tenant"
import { DEVICE_MODULE } from "../../modules/device"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { isTestBusiness } from "./test-business"
import { isPerson } from "./ai-disclosure"
import { canSeeContact } from "./customers"
import { identitiesOrNull, requestSummary } from "./customer-requests"
import { preparationEvents, preparationFilterSql, preparationOf, storedPreparation, type PreparationStatus, type PreparationView } from "./order-preparation"

/**
 * Merchant order search (Sedra app Orders tab). Filters run in SQL on the business's own sales channels;
 * payment and fulfillment status are computed by Medusa, so those two filters are applied after loading.
 */
type Ctx = { container: any; tenantId: string | null; vendorId?: string | null; actor?: any }
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
export const SANDBOX = `exists (select 1 from order_payment_collection opc
    left join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null
    left join payment_session ps on ps.payment_collection_id = opc.payment_collection_id and ps.deleted_at is null
   where opc.order_id = o.id and opc.deleted_at is null and (p.provider_id ilike '%sandbox%' or ps.provider_id ilike '%sandbox%'))`

export type OrderFilters = {
  q?: string; status?: string; since?: string; from?: string; to?: string
  channel?: "website" | "marketplace" | "vending" | "manual"; environment?: "production" | "sandbox"
  preparation_status?: PreparationStatus
}

async function deviceChannelIds(c: any, tenantId: string) {
  const d = await c.resolve(DEVICE_MODULE).listDevices({ tenant_id: tenantId }, { take: 1000, select: ["sales_channel_id"] }).catch(() => [])
  return d.map((x: any) => x.sales_channel_id).filter(Boolean) as string[]
}

/** Ordered candidate ids (newest first) and the total that match the SQL filters. */
export async function findOrderIds(ctx: Ctx, f: OrderFilters, limit: number, offset: number) {
  const c = ctx.container
  const scIds = await TenantScope.salesChannelIds(c, ctx.tenantId!)
  if (!scIds.length) return { ids: [] as string[], count: 0 }
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
  const testBiz = isTestBusiness(t)
  const where: string[] = ["o.deleted_at is null", "o.is_draft_order = false", "o.sales_channel_id = any(?)"]
  const b: any[] = [scIds]
  const shares = await vendorOrderShares(ctx)
  if (shares) {
    where.push("o.id = any(?)")
    b.push([...shares.keys()])
  }
  if (f.status) { where.push("o.status = ?"); b.push(f.status) }
  const from = f.from ?? f.since
  if (from) { where.push("o.created_at >= ?"); b.push(new Date(from)) }
  if (f.to) { where.push("o.created_at < ?"); b.push(new Date(f.to)) }
  if (f.q && !isPerson(ctx.actor)) {
    // AI assistants and API clients: exact order number or order id only, never a pattern match on customer
    // emails or names (minimum-necessary disclosure; see ai-disclosure.ts).
    const q = f.q.trim().replace(/^#/, "")
    where.push(`(o.display_id::text = ? or o.id = ?)`)
    b.push(q, q)
  } else if (f.q) {
    const q = f.q.trim().replace(/^#/, "")
    const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`
    if (ctx.actor && canSeeContact(ctx.actor, ctx.tenantId!)) {
      where.push(`(o.display_id::text = ? or o.email ilike ? or concat_ws(' ', sa.first_name, sa.last_name) ilike ? or concat_ws(' ', cu.first_name, cu.last_name) ilike ?)`)
      b.push(q, like, like, like)
    } else {
      // Same rule as the customer list (customers.ts): what this role does not see in full matches only on the whole
      // value. The account first name is shown to every role, so it alone still matches in part.
      const whole = like.slice(1, -1)
      where.push(`(o.display_id::text = ? or o.email ilike ? or concat_ws(' ', sa.first_name, sa.last_name) ilike ? or sa.first_name ilike ? or sa.last_name ilike ?
        or concat_ws(' ', cu.first_name, cu.last_name) ilike ? or cu.first_name ilike ? or cu.last_name ilike ?)`)
      b.push(q, whole, whole, whole, whole, whole, like, whole)
    }
  }
  if (f.channel) {
    const devices = await deviceChannelIds(c, ctx.tenantId!)
    const manual = `coalesce(o.metadata->>'channel', '') = 'manual'`
    if (f.channel === "manual") where.push(manual)
    else if (f.channel === "vending") { where.push("o.sales_channel_id = any(?)"); b.push(devices.length ? devices : ["-"]) }
    else if (f.channel === "marketplace") where.push(t.mode === "marketplace" ? `not ${manual}` : "false")
    else { where.push(`not ${manual}`); if (devices.length) { where.push("not (o.sales_channel_id = any(?))"); b.push(devices) } if (t.mode === "marketplace") where.push("false") }
  }
  if (f.environment) {
    if (testBiz) { if (f.environment === "production") where.push("false") }
    else where.push(f.environment === "sandbox" ? SANDBOX : `not ${SANDBOX}`)
  }
  if (f.preparation_status) {
    const p = preparationFilterSql(f.preparation_status, ctx.vendorId)
    where.push(p.sql)
    b.push(...p.bindings)
  }
  b.push(limit, offset)
  const { rows } = await pg(c).raw(
    `select o.id, count(*) over() as total from "order" o
       left join order_address sa on sa.id = o.shipping_address_id
       left join customer cu on cu.id = o.customer_id
      where ${where.join(" and ")}
      order by o.created_at desc limit ? offset ?`, b)
  return { ids: rows.map((r: any) => r.id as string), count: Number(rows[0]?.total ?? 0) }
}

/**
 * Per order: channel, sales channel {id, name, kind}, is_sandbox, the preparation status (additive, D8b), and the
 * customer requests summary (additive: customer_requests[] and open_customer_requests; customer-requests.ts).
 * One query for all the orders, plus one specialist-identity read when any order has a request.
 */
export async function orderMeta(ctx: Ctx, ids: string[]) {
  const out = new Map<string, { channel: string; sales_channel: { id: string; name: string | null; kind: string } | null; is_sandbox: boolean; preparation_status: PreparationStatus; preparation: PreparationView & { vendors?: any[] } } & ReturnType<typeof requestSummary>>()
  if (!ids.length) return out
  const c = ctx.container
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
  const devices = new Set(await deviceChannelIds(c, ctx.tenantId!))
  const prep = await preparationOf(ctx, ids)
  const { rows } = await pg(c).raw(
    `select o.id, o.sales_channel_id, sc.name as sc_name, coalesce(o.metadata->>'channel', '') as meta_channel, ${SANDBOX} as sandbox,
            o.metadata->'customer_requests' as creqs, o.metadata->'sedra_customer_requests' as creq_staff
       from "order" o left join sales_channel sc on sc.id = o.sales_channel_id where o.id = any(?)`, [ids])
  const people = rows.some((r: any) => Array.isArray(r.creqs) && r.creqs.length) ? await identitiesOrNull(c, ctx.tenantId!) : null
  for (const r of rows) {
    const channel = r.meta_channel === "manual" ? "manual" : devices.has(r.sales_channel_id) ? "vending" : t.mode === "marketplace" ? "marketplace" : "website"
    out.set(r.id, {
      channel,
      sales_channel: r.sales_channel_id ? { id: r.sales_channel_id, name: r.sc_name ?? null, kind: devices.has(r.sales_channel_id) ? "vending" : t.mode === "marketplace" ? "marketplace" : "website" } : null,
      is_sandbox: !!r.sandbox || isTestBusiness(t),
      preparation_status: prep.get(r.id)?.status ?? "placed",
      preparation: prep.get(r.id) ?? { status: "placed", ready_for: null, accepted_at: null, preparing_at: null, ready_at: null, implied_by_fulfillment: false },
      ...requestSummary({ customer_requests: r.creqs, sedra_customer_requests: r.creq_staff }, people),
    })
  }
  return out
}

/** Timeline of an order: placed, preparation steps, payments, refunds, fulfillments, cancellation, plus who did it (from the Sedra audit log). */
export async function orderHistory(ctx: Ctx, o: any) {
  const ev: { type: string; at: string; actor: string | null; amount?: number; note?: string | null; id?: string }[] = []
  const at = (d: any) => (d ? new Date(d).toISOString() : null)
  ev.push({ type: "placed", at: at(o.created_at)!, actor: o.customer_id ? "customer" : null })
  for (const pc of o.payment_collections ?? []) {
    for (const p of pc.payments ?? []) {
      // Offline payments: the customer's choice is not a payment; recorded money comes from the payment ledger.
      if (p.provider_id === "pp_offline_sedra") {
        if (!p.data?.recorded) ev.push({ type: "offline_payment_selected", at: at(p.created_at)!, actor: "customer", amount: Number(p.amount), note: p.data?.method ?? null, id: p.id })
        continue
      }
      ev.push({ type: "payment_authorized", at: at(p.created_at)!, actor: null, amount: Number(p.amount), id: p.id })
      if (p.captured_at) ev.push({ type: "payment_captured", at: at(p.captured_at)!, actor: null, amount: Number(p.amount), id: p.id })
      if (p.canceled_at) ev.push({ type: "payment_canceled", at: at(p.canceled_at)!, actor: null, id: p.id })
      for (const r of p.refunds ?? []) ev.push({ type: "refunded", at: at(r.created_at)!, actor: r.created_by ?? null, amount: Number(r.amount), note: r.note ?? null, id: r.id })
    }
  }
  for (const f of o.fulfillments ?? []) {
    ev.push({ type: "fulfilled", at: at(f.created_at)!, actor: f.created_by ?? null, id: f.id })
    if (f.shipped_at) ev.push({ type: "shipped", at: at(f.shipped_at)!, actor: null, id: f.id })
    if (f.delivered_at) ev.push({ type: "delivered", at: at(f.delivered_at)!, actor: null, id: f.id })
    if (f.canceled_at) ev.push({ type: "fulfillment_canceled", at: at(f.canceled_at)!, actor: null, id: f.id })
  }
  if (o.canceled_at) ev.push({ type: "canceled", at: at(o.canceled_at)!, actor: null })
  // Preparation steps recorded by the business (accepted, preparing, ready; note = ready_for). Who did each step
  // comes from the audit log below (metadata holds no identities: shoppers can read it).
  ev.push(...preparationEvents(storedPreparation(o.metadata?.sedra_preparation)))
  // Attribute actions taken through Sedra (app, AI, integrations) to their actor.
  try {
    const logs = await ctx.container.resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ tenant_id: ctx.tenantId, status: "success", capability: ["orders.fulfillment.create", "orders.refund", "orders.cancel", "orders.create", "orders.accept", "orders.prepare", "orders.ready"] }, { take: 200, order: { created_at: "DESC" } })
    const mine = logs.filter((l: any) => (l.input_redacted as any)?.order_id === o.id || (l.result_summary as any)?.order_id === o.id)
      // A repeated preparation step (already=true) changed nothing; a vendor seat's step is its own share, not the order's.
      .filter((l: any) => !(l.result_summary as any)?.already && !(l.result_summary as any)?.vendor_id)
    const map: Record<string, string> = { "orders.fulfillment.create": "fulfilled", "orders.refund": "refunded", "orders.cancel": "canceled", "orders.create": "placed", "orders.accept": "accepted", "orders.prepare": "preparing", "orders.ready": "ready" }
    for (const l of mine) {
      const type = map[l.capability]
      const target = ev.filter((e) => e.type === type && !e.actor).sort((a, b) => Math.abs(+new Date(a.at) - +new Date(l.created_at)) - Math.abs(+new Date(b.at) - +new Date(l.created_at)))[0]
      if (target) target.actor = `${l.actor_type}:${l.actor_id}`
    }
  } catch {}
  return ev.filter((e) => e.at).sort((a, b) => a.at.localeCompare(b.at))
}
