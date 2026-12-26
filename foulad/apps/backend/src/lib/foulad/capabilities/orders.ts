import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderFulfillmentWorkflow, getOrdersListWorkflow, refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { OFFLINE_PROVIDER_ID, balanceOf, balanceView, orderPaymentSummaries, recordsView } from "../offline-payments"
import { defineCapability } from "../registry"
import { TenantScope, assertScopedOrder, vendorOrderShares } from "../scope"
import { FouladError } from "../errors"
import { maskEmail, maskPhone } from "../redact"
import { findOrderIds, orderHistory, orderMeta } from "../order-queries"
import { hasRole } from "../authz"
import { CUSTOMER_LOOKUP, ORDER_LOOKUP, assertAssistantLookup, assistantShipTo, isPerson, withholdContact } from "../ai-disclosure"
import { PREPARATION_STATUSES } from "../order-preparation"
import { orderRefundKey, refundLockKey, sumAmounts } from "../refund-lock"
import { withOrderCreditLock } from "../order-credit-lock"
import { assertCurrencyPrecision, moneyInput, refundFitsRemaining } from "../money-precision"
import { kindCondition } from "../customer-business"

const ORDER_FIELDS = [
  "id", "display_id", "status", "payment_status", "fulfillment_status", "created_at", "currency_code", "email",
  "total", "subtotal", "shipping_total", "tax_total", "discount_total", "sales_channel_id", "customer_id",
  "items.id", "items.title", "items.variant_id", "items.variant_sku", "items.quantity", "items.unit_price",
  "shipping_address.city", "shipping_address.country_code",
]

export function orderView(o: any) {
  return {
    id: o.id, display_id: o.display_id, status: o.status, payment_status: o.payment_status, fulfillment_status: o.fulfillment_status,
    created_at: o.created_at, currency_code: o.currency_code, customer_email: maskEmail(o.email), customer_id: o.customer_id,
    total: Number(o.total ?? 0), subtotal: Number(o.subtotal ?? 0), shipping_total: Number(o.shipping_total ?? 0), discount_total: Number(o.discount_total ?? 0),
    ...(o.vendor_share ? { vendor_share: o.vendor_share } : {}),
    items: (o.items ?? []).map((i: any) => ({ id: i.id, title: i.title, variant_id: i.variant_id, sku: i.variant_sku, quantity: Number(i.quantity), unit_price: Number(i.unit_price) })),
    ship_to: o.shipping_address ? { city: o.shipping_address.city, country_code: o.shipping_address.country_code } : null,
  }
}

export async function listTenantOrders(ctx: any, filters: Record<string, any>, take = 50, skip = 0, fields = ORDER_FIELDS) {
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId)
  if (!scIds.length) return { rows: [], count: 0 }
  // Marketplace vendors only see orders containing their products, and only their own lines and amounts.
  const shares = await vendorOrderShares(ctx)
  const f: Record<string, any> = { ...filters, sales_channel_id: scIds, is_draft_order: false }
  if (shares) {
    const mine = [...shares.keys()]
    const wanted = filters.id ? [].concat(filters.id).filter((id: string) => shares.has(id)) : mine
    if (!wanted.length) return { rows: [], count: 0 }
    f.id = wanted
  }
  const { result } = await getOrdersListWorkflow(ctx.container).run({
    input: { fields, variables: { filters: f, skip, take, order: { created_at: "DESC", id: "DESC" } } },
  })
  const r = result as any
  let rows = r.rows ?? r
  if (shares) {
    rows = rows.map((o: any) => {
      const share = shares.get(o.id)
      const ids = new Set<string>((share?.item_ids ?? []) as string[])
      const items = (o.items ?? []).filter((i: any) => ids.has(i.id))
      // Tax lines are the vendor's own too: the tax on its own items; the order's shipping (and so its shipping tax and
      // shipping discounts) belongs to the business, not to a vendor share.
      const ownItemTax = items.reduce((s: number, i: any) => s + Number(i.tax_total ?? 0), 0)
      return { ...o, items, shipping_methods: [], item_tax_total: ownItemTax, shipping_tax_total: 0, total: Number(share?.subtotal ?? 0), subtotal: Number(share?.subtotal ?? 0), shipping_total: 0, discount_total: 0, tax_total: 0, item_subtotal: Number(share?.subtotal ?? 0), shipping_subtotal: 0, discount_subtotal: 0, vendor_share: { vendor_id: share?.vendor_id, subtotal: Number(share?.subtotal ?? 0), commission: Number(share?.commission ?? 0), payout: Number(share?.payout ?? 0), status: share?.status }, payment_collections: undefined, email: null }
    })
  }
  return { rows, count: r.metadata?.count ?? rows.length }
}

defineCapability({
  name: "orders.list",
  vendorAware: true,
  title: "Review orders",
  description: "Lists the selected business's orders, newest first, with payment, fulfillment and preparation status (preparation_status: placed, accepted, preparing, ready or canceled; an order with a fulfilment reads as ready). Customer emails are masked; for AI assistants they are withheld (has_customer_email).",
  action: "read",
  scope: "orders:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    status: z.enum(["pending", "completed", "draft", "archived", "canceled", "requires_action"]).optional(),
    since: z.iso.datetime().optional(),
    q: z.string().max(100).optional().describe("Order number (#1042), customer name or email. AI assistants: order number or order id only"),
    payment_status: z.enum(["not_paid", "awaiting", "authorized", "partially_authorized", "captured", "partially_captured", "partially_refunded", "refunded", "canceled", "requires_action"]).optional(),
    fulfillment_status: z.enum(["not_fulfilled", "partially_fulfilled", "fulfilled", "partially_shipped", "shipped", "partially_delivered", "delivered", "canceled"]).optional(),
    channel: z.enum(["website", "marketplace", "vending", "manual"]).optional(),
    preparation_status: z.enum(PREPARATION_STATUSES).optional().describe("placed, accepted, preparing, ready (includes orders with a fulfilment) or canceled. Vendor seats filter on their own step"),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    environment: z.enum(["production", "sandbox"]).optional().describe("Omit for all orders"),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  }).strict(),
  handler: async (ctx, input) => {
    assertAssistantLookup(ctx.actor, input.q, ORDER_LOOKUP)
    const computed = input.payment_status || input.fulfillment_status
    const page = computed ? { limit: 500, offset: 0 } : { limit: input.limit, offset: input.offset }
    const { ids, count } = await findOrderIds(ctx, input, page.limit, page.offset)
    if (!ids.length) return { orders: [], count: 0 }
    let rows: any[] = []
    for (let i = 0; i < ids.length; i += 100) rows.push(...(await listTenantOrders(ctx, { id: ids.slice(i, i + 100) }, 100, 0)).rows)
    const pos = new Map<string, number>(ids.map((id, i) => [id, i]))
    rows.sort((a, b) => pos.get(a.id)! - pos.get(b.id)!)
    let total = count
    if (computed) {
      rows = rows.filter((o) => (!input.payment_status || o.payment_status === input.payment_status) && (!input.fulfillment_status || o.fulfillment_status === input.fulfillment_status))
      total = rows.length
      rows = rows.slice(input.offset, input.offset + input.limit)
    }
    const meta = await orderMeta(ctx, rows.map((o) => o.id))
    // payment_summary as orders.get returns it, for the whole page in one batch. Not for vendor seats (orders.get
    // never shows them the order's payments either).
    const sums = ctx.vendorId ? null : await orderPaymentSummaries(ctx, rows.map((o) => o.id))
    const orders = rows.map((o) => ({ ...orderView(o), ...meta.get(o.id), ...(sums ? { payment_summary: sums.get(o.id) ?? null } : {}) }))
    return { orders: isPerson(ctx.actor) ? orders : withholdContact(orders), count: total }
  },
})

defineCapability({
  name: "orders.get",
  vendorAware: true,
  title: "Get an order",
  description: "Returns one order of the selected business including items, totals, payments, fulfillments and the preparation status with its timestamps. For AI assistants names and contact details are withheld (has_* booleans) and ship_to keeps city, province and country only.",
  action: "read",
  scope: "orders:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ id: z.string() }).strict(),
  handler: async (ctx, input) => {
    await assertScopedOrder(ctx, input.id)
    const { rows } = await listTenantOrders(ctx, { id: input.id }, 1, 0, [
      ...ORDER_FIELDS, "canceled_at", "metadata", "item_subtotal", "shipping_subtotal", "discount_subtotal", "item_tax_total", "shipping_tax_total", "refunded_total", "paid_total", "summary.*",
      "items.tax_total", "items.subtotal", "items.total", "items.thumbnail", "items.variant_title", "items.adjustments.code", "items.adjustments.amount",
      "items.detail.fulfilled_quantity", "items.detail.shipped_quantity",
      "shipping_methods.name", "shipping_methods.amount", "shipping_methods.adjustments.code", "shipping_methods.adjustments.amount",
      "shipping_address.first_name", "shipping_address.last_name", "shipping_address.address_1", "shipping_address.address_2", "shipping_address.postal_code", "shipping_address.province", "shipping_address.phone", "shipping_address.company",
      "fulfillments.id", "fulfillments.created_at", "fulfillments.shipped_at", "fulfillments.delivered_at", "fulfillments.canceled_at", "fulfillments.created_by",
      "payment_collections.status", "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.provider_id", "payment_collections.payments.created_at",
      "payment_collections.payments.captured_at", "payment_collections.payments.canceled_at", "payment_collections.payments.data", "payment_collections.payments.captures.amount",
      "payment_collections.payments.refunds.id", "payment_collections.payments.refunds.amount", "payment_collections.payments.refunds.note", "payment_collections.payments.refunds.created_at", "payment_collections.payments.refunds.created_by",
    ])
    const o = rows[0]
    const meta = (await orderMeta(ctx, [o.id])).get(o.id)
    const pays = (o.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? [])
    // Delivery details: operators and above (they fulfil orders); viewers and vendor seats see the city only.
    const canDeliver = !ctx.vendorId && hasRole(ctx.actor, ctx.tenantId!, "operator")
    const a = o.shipping_address
    const discounts = new Map<string, number>()
    for (const adj of [...(o.items ?? []).flatMap((i: any) => i.adjustments ?? []), ...(o.shipping_methods ?? []).flatMap((m: any) => m.adjustments ?? [])]) {
      const k = adj.code ?? "discount"
      discounts.set(k, (discounts.get(k) ?? 0) + Number(adj.amount ?? 0))
    }
    const out = {
      ...orderView(o),
      ...meta,
      tax_total: Number(o.tax_total ?? 0),
      // Additive (Build 15): Medusa's own computed order totals, before tax and before discounts: items
      // (quantity x unit price), shipping methods, and the discounts' amount before tax. Medusa's identity:
      // total = item_subtotal + shipping_subtotal + tax_total - discount_subtotal (- credit lines).
      item_subtotal: Number(o.item_subtotal ?? 0),
      shipping_subtotal: Number(o.shipping_subtotal ?? 0),
      discount_subtotal: Number(o.discount_subtotal ?? 0),
      taxes: { items: Number(o.item_tax_total ?? 0), shipping: Number(o.shipping_tax_total ?? 0) },
      discounts: [...discounts].map(([code, amount]) => ({ code, amount })),
      // From Medusa's order summary (the top-level fields are not populated by the query engine).
      // Whole-order payment figures: omitted for marketplace vendor seats (payments are the business's; a vendor sees
      // only its share of items and amounts, and the order's payments, refunds and payment_summary are withheld).
      ...(ctx.vendorId ? {} : {
        refunded_total: Number(o.summary?.refunded_total ?? o.refunded_total ?? 0),
        paid_total: Number(o.summary?.paid_total ?? o.paid_total ?? 0),
      }),
      note: ctx.vendorId ? null : o.metadata?.note ?? null,
      items_detail: (o.items ?? []).map((i: any) => ({ id: i.id, title: i.title, variant_title: i.variant_title ?? null, thumbnail: i.thumbnail ?? null, quantity: Number(i.quantity), unit_price: Number(i.unit_price), subtotal: Number(i.subtotal ?? 0), tax_total: Number(i.tax_total ?? 0), total: Number(i.total ?? 0), fulfilled_quantity: Number(i.detail?.fulfilled_quantity ?? 0), shipped_quantity: Number(i.detail?.shipped_quantity ?? 0) })),
      shipping_methods: ctx.vendorId ? [] : (o.shipping_methods ?? []).map((m: any) => ({ name: m.name, amount: Number(m.amount ?? 0) })),
      ship_to: a ? (canDeliver
        ? { name: [a.first_name, a.last_name].filter(Boolean).join(" ") || null, company: a.company ?? null, address_1: a.address_1 ?? null, address_2: a.address_2 ?? null, city: a.city ?? null, province: a.province ?? null, postal_code: a.postal_code ?? null, country_code: a.country_code ?? null, phone: a.phone ?? null }
        : { city: a.city ?? null, country_code: a.country_code ?? null }) : null,
      fulfillments: (o.fulfillments ?? []).map((f: any) => ({ id: f.id, created_at: f.created_at, shipped_at: f.shipped_at, delivered_at: f.delivered_at ?? null, canceled_at: f.canceled_at ?? null })),
      payments: ctx.vendorId ? [] : pays.map((p: any) => {
        const refunded = (p.refunds ?? []).reduce((s: number, r: any) => s + Number(r.amount ?? 0), 0)
        const status = p.canceled_at ? "canceled" : refunded > 0 ? (refunded >= Number(p.amount) ? "refunded" : "partially_refunded") : p.captured_at ? "captured" : "authorized"
        const offline = p.provider_id === OFFLINE_PROVIDER_ID, sandbox = /sandbox/i.test(p.provider_id ?? "")
        const captured = (p.captures ?? []).reduce((s: number, x: any) => s + Number(x.amount ?? 0), 0)
        const st = offline ? (p.canceled_at ? "canceled" : captured <= 0 ? "awaiting_payment" : captured + 0.0005 < Number(p.amount) ? "partially_recorded" : "recorded") : status
        return {
          id: p.id, amount: Number(p.amount), provider_id: p.provider_id, is_sandbox: sandbox, captured_at: p.captured_at, canceled_at: p.canceled_at ?? null, refunded_amount: refunded, status: st,
          // Additive: how the money was confirmed. Offline payments are recorded by staff, never verified by a provider.
          source: offline ? "offline" : sandbox ? "sandbox" : "gateway", verification: offline ? "manually_recorded" : sandbox ? "test" : "provider_verified",
          method: offline ? p.data?.method ?? null : null, captured_amount: captured,
        }
      }),
      refunds: ctx.vendorId ? [] : pays.flatMap((p: any) => (p.refunds ?? []).map((r: any) => ({ id: r.id, payment_id: p.id, amount: Number(r.amount), note: r.note ?? null, at: r.created_at }))),
      ...(ctx.vendorId ? {} : await offlineDetail(ctx, o, await orderHistory(ctx, o))),
    }
    if (isPerson(ctx.actor)) return out
    // AI assistants and API clients: minimum-necessary disclosure (docs/address-intelligence.md). Contact values
    // and names are withheld (has_* booleans instead) and ship_to keeps city/province/country only.
    return { ...withholdContact(out), ship_to: a ? (canDeliver ? assistantShipTo(a) : { city: a.city ?? null, country_code: a.country_code ?? null }) : null }
  },
})

defineCapability({
  name: "orders.fulfillment.create",
  vendorAware: true,
  title: "Fulfill order items",
  description: "Creates a fulfillment for all (or the listed) unfulfilled items of an order in the selected business, from one of its stock locations. Supports dry_run.",
  action: "write",
  scope: "orders:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    order_id: z.string(),
    items: z.array(z.object({ id: z.string(), quantity: z.number().int().min(1) })).optional(),
    location_id: z.string().optional(),
  }).strict(),
  preview: async (ctx, input) => {
    await assertScopedOrder(ctx, input.order_id)
    return { order_id: input.order_id, items: input.items ?? "all unfulfilled items", location_id: input.location_id ?? "first business location" }
  },
  handler: async (ctx, input) => {
    const c = ctx.container
    await assertScopedOrder(ctx, input.order_id)
    const shares = await vendorOrderShares(ctx)
    const allowed = shares ? new Set<string>((shares.get(input.order_id)?.item_ids ?? []) as string[]) : null
    if (allowed && input.items?.some((i) => !allowed.has(i.id))) throw new FouladError("forbidden", "You can only fulfill your own items")
    const locs = await TenantScope.stockLocationIds(c, ctx.tenantId!)
    const location_id = input.location_id ?? locs[0]
    if (!locs.includes(location_id)) throw new FouladError("not_found", "Stock location not found in this business")
    let items = input.items
    if (!items) {
      const query = c.resolve(ContainerRegistrationKeys.QUERY)
      const { data } = await query.graph({ entity: "order", fields: ["items.id", "items.quantity", "items.detail.fulfilled_quantity"], filters: { id: input.order_id } })
      items = (data[0]?.items ?? []).filter((i: any) => !allowed || allowed.has(i.id)).map((i: any) => ({ id: i.id, quantity: Number(i.quantity) - Number(i.detail?.fulfilled_quantity ?? 0) })).filter((i: any) => i.quantity > 0)
    }
    if (!items!.length) throw new FouladError("conflict", "Nothing left to fulfill")
    const { result } = await createOrderFulfillmentWorkflow(c).run({ input: { order_id: input.order_id, items: items!, location_id, created_by: `${ctx.actor.type}:${ctx.actor.id}` } })
    return { fulfillment_id: (result as any).id, order_id: input.order_id, items }
  },
})

defineCapability({
  name: "orders.refund",
  title: "Refund an order payment (approval required)",
  description: "Refunds all or part of an order's captured payment. Sensitive: creates an approval request; nothing is refunded until a human manager approves.",
  action: "sensitive",
  scope: "payments:sensitive",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ order_id: z.string(), amount: z.union([z.number().positive(), z.string().trim().min(1).max(40)]).optional().describe("Amount in major units: a JSON number or an exact decimal string such as \"12.345\" (at most the currency's decimals)"), note: z.string().max(500).optional() }).strict(),
  preview: async (ctx, input) => {
    await TenantScope.assertOrder(ctx.container, ctx.tenantId!, input.order_id)
    const { rows } = await listTenantOrders(ctx, { id: input.order_id }, 1, 0, ["id", "display_id", "total", "currency_code", "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.captured_at"])
    const o = rows[0]
    const amount = moneyInput(input.amount, o.currency_code, "amount")
    const pay = (o.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).find((p: any) => p.captured_at)
    return { order: o.display_id, order_total: Number(o.total), currency_code: o.currency_code, payment_id: pay?.id ?? null, refund_amount: amount ?? (pay ? Number(pay.amount) : null) }
  },
  // Without an amount the refund is the whole captured payment: bind which payment and how much the approver saw.
  approvalBinding: async (ctx, input) => {
    await TenantScope.assertOrder(ctx.container, ctx.tenantId!, input.order_id)
    const { rows } = await listTenantOrders(ctx, { id: input.order_id }, 1, 0, ["id", "currency_code", "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.captured_at"])
    const pay = (rows[0]?.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).find((p: any) => p.captured_at)
    return { payment_id: pay?.id ?? null, amount: input.amount ?? (pay ? Number(pay.amount) : null), currency_code: rows[0]?.currency_code ?? null }
  },
  handler: async (ctx, input) => {
    await TenantScope.assertOrder(ctx.container, ctx.tenantId!, input.order_id)
    const { rows } = await listTenantOrders(ctx, { id: input.order_id }, 1, 0, ["id", "currency_code", "payment_collections.payments.id", "payment_collections.payments.amount", "payment_collections.payments.captured_at"])
    const amount = moneyInput(input.amount, rows[0].currency_code, "amount")
    const pay = (rows[0].payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).find((p: any) => p.captured_at)
    if (!pay) throw new FouladError("conflict", "Order has no captured payment to refund")
    // Serialise refunds of one payment: the exact check below reads captured and refunded totals before Medusa takes its own
    // per-payment row lock inside the refund workflow, so two approvals racing for the last 0.001 BHD could both pass it.
    // The shared bounded advisory locks (order-credit-lock.ts: the order's credit lock, then the payment's refund lock) span re-read, check
    // and refund and are released after the refund commits.
    const key = orderRefundKey(ctx, pay.id)
    const result = await withOrderCreditLock(ctx.container, ctx.tenantId!, input.order_id, async () => {
      const fresh = await listTenantOrders(ctx, { id: input.order_id }, 1, 0, ["id", "payment_collections.payments.id", "payment_collections.payments.captures.amount", "payment_collections.payments.refunds.amount", "payment_collections.payments.refunds.idempotency_key"])
      const current = (fresh.rows[0]?.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).find((p: any) => p.id === pay.id)
      // Exact check against what the payment has captured and already refunded: Medusa's own guard lets a refund above the
      // captured amount through when the excess is below its rounding precision (0.001 BHD).
      // A refund already made under this approval's key (a retry after a lost response) is left out of the total: Medusa replays it
      // without sending anything again, so counting it twice would refuse the replay. A full refund (no amount) checks the payment amount.
      const captured = sumAmounts(current?.captures), refunded = sumAmounts(current?.refunds, key)
      if (!refundFitsRemaining(amount ?? Number(pay.amount), captured, refunded, rows[0].currency_code)) {
        throw new FouladError("conflict", "The refund is more than what is left of the captured payment", { reason: "refund_exceeds_remaining" })
      }
      // Server-derived idempotency key, forwarded by Medusa to the provider: a retry of this approval cannot refund twice.
      const { result } = await refundPaymentWorkflow(ctx.container).run({ input: { payment_id: pay.id, amount, note: input.note, created_by: `${ctx.actor.type}:${ctx.actor.id}`, idempotency_key: key } as any })
      return result
    }, { extraKeys: [refundLockKey(pay.id)] })
    return { payment_id: pay.id, refunded: amount ?? "full", status: (result as any)?.id ? "refunded" : "submitted" }
  },
})

defineCapability({
  name: "customers.list",
  title: "Review customers",
  description: "Lists customers of the selected business. Emails and phone numbers are masked; addresses and payment data are never returned. For AI assistants names and contact details are withheld (has_email, has_phone).",
  action: "read",
  scope: "customers:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ q: z.string().max(100).optional(), kind: z.enum(["all", "business", "retail", "business_only", "retail_only", "both_only"]).default("all"), limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().min(0).default(0) }).strict(),
  handler: async (ctx, input) => {
    assertAssistantLookup(ctx.actor, input.q, CUSTOMER_LOOKUP)
    let ids = await TenantScope.customerIds(ctx.container, ctx.tenantId!)
    if (input.kind && input.kind !== "all" && ids.length) {
      // One left join: a customer with no relationship row reads as retail (coalesce in the condition), so no second lookup is needed.
      const { rows } = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
        `select c.id from jsonb_array_elements_text(?::jsonb) as c(id)
           left join foulad_customer_relationship r on r.customer_id = c.id and r.tenant_id = ? and r.deleted_at is null
          where ${kindCondition(input.kind)!}`, [JSON.stringify(ids), ctx.tenantId])
      const keep = new Set(rows.map((x: any) => x.id))
      ids = ids.filter((id) => keep.has(id))
    }
    if (!ids.length) return { customers: [], count: 0 }
    const [rows, count] = await ctx.container.resolve(Modules.CUSTOMER).listAndCountCustomers({ id: ids, ...(input.q ? { q: input.q } : {}) } as any, { take: input.limit, skip: input.offset, order: { created_at: "DESC" } })
    return {
      customers: ((list: any[]) => (isPerson(ctx.actor) ? list : withholdContact(list)))(rows.map((cu: any) => ({ id: cu.id, first_name: cu.first_name, last_name: cu.last_name ? `${cu.last_name[0]}.` : null, email: maskEmail(cu.email), phone: maskPhone(cu.phone), has_account: cu.has_account, created_at: cu.created_at }))),
      count,
    }
  },
})

/** Offline payment ledger, money summary (independent of order and fulfillment status) and ledger events in the history. */
async function offlineDetail(ctx: any, o: any, history: any[]) {
  const target = { type: "order" as const, id: o.id }
  const b = await balanceOf(ctx, target)
  const records = recordsView(b.records)
  const ev = [...history]
  for (const r of records) {
    const type = r.kind === "payment" ? "payment_recorded" : r.kind === "refund" ? "refund_recorded" : "payment_record_reversed"
    ev.push({ type, at: new Date(r.recorded_at).toISOString(), actor: `user:${r.recorded_by.id}`, actor_name: r.recorded_by.name, amount: r.amount, method: r.method, reference: r.reference, note: r.note, id: r.id, ...(r.reverses_id ? { reverses_id: r.reverses_id } : {}) })
  }
  return { payment_summary: balanceView(b), payment_records: records, history: ev.sort((a, b) => String(a.at).localeCompare(String(b.at))) }
}
