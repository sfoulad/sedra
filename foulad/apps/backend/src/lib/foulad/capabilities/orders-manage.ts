import { assertNoOpenCapture } from "../payment-capture-guard"
import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { cancelOrderWorkflow, createOrderWorkflow, createReservationsWorkflow } from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { TenantScope, assertScopedOrder } from "../scope"
import { FouladError } from "../errors"
import { withOrderCreditLock } from "../order-credit-lock"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { assertCanTransact } from "../onboarding/verification"
import { assertCustomerNotBlocked } from "../customer-block"
import { setOrderMetadataKey } from "../order-metadata"
import { settleCancelRequests } from "../customer-requests"
import { identifyStaffContact, requireStaffActor } from "../staff-identification"
import { assertUsage, withUsageLock } from "../usage-limits"

/**
 * Manual orders and cancellation for merchants (Sedra app Orders tab). A manual order is created pending and
 * NOT PAID: Sedra never marks money as received without a confirmed payment. Cancelling never moves money:
 * an order with a captured payment must be refunded first (orders.refund, approval required).
 */

/** The customer's contact as the staff member enters it (receipt contact). At least a phone or an email is required (checked in the handler). */
const StaffContact = z.object({ name: z.string().max(120).optional(), email: z.email().optional(), phone: z.string().max(40).optional() }).strict()

const Address = z.object({
  first_name: z.string().max(80).optional(), last_name: z.string().max(80).optional(), phone: z.string().max(40).optional(),
  address_1: z.string().max(200).optional(), address_2: z.string().max(200).optional(), city: z.string().max(80).optional(),
  postal_code: z.string().max(20).optional(), country_code: z.string().length(2).default("bh"),
}).strict()

async function websiteChannel(c: any, tenantId: string) {
  const sc = await TenantScope.salesChannelIds(c, tenantId)
  const devices = new Set((await c.resolve(DEVICE_MODULE).listDevices({ tenant_id: tenantId }, { take: 1000 }).catch(() => [])).map((d: any) => d.sales_channel_id))
  return sc.find((id) => !devices.has(id)) ?? null
}

defineCapability({
  name: "orders.create",
  title: "Record an assisted or offline order",
  description: "Records an order that business staff take in person or by phone, WhatsApp or at a point of sale. This is the offline path: guest checkout is prohibited online (owner decision 2026-12-04), but the customer does not have to sign in with Google, Apple or a mobile code here. Identify the customer with customer_id (an existing customer of the business) or with contact (phone and/or email for the receipt; at least one is required, otherwise staff_identification_required). When the contact matches a verified contact of a customer this business already has, the order is linked to that customer (identity customer); in every other case, including a Sedra customer of another business, it is recorded with the unverified contact and flagged identity staff_recorded, with an identical response (never merged into an account on an unproven email or number, and no business-customer link is created). contact needs a signed-in staff member (app session, operator role or higher): API credentials, AI connections and devices can only use customer_id (staff_only otherwise), so an online client cannot record an order without identity. guest is the deprecated name of contact. The order is created pending and NOT PAID, with stock reserved. Payment is never recorded by this operation. Supports dry_run.",
  action: "write",
  scope: "orders:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    customer_id: z.string().optional(),
    contact: StaffContact.optional(),
    /** @deprecated use contact (same shape; kept for existing clients). */
    guest: StaffContact.optional(),
    items: z.array(z.object({ variant_id: z.string(), quantity: z.number().int().min(1).max(999) }).strict()).min(1).max(50),
    shipping_address: Address.optional(),
    note: z.string().max(1000).optional(),
    /** Bill the order to the customer's company (customer must be classified business or both with a company name). Default personal. */
    bill_to: z.enum(["personal", "business"]).optional(),
    /** Pay in instalments: 2 to 12 equal instalments, the first due today, then every interval_days (7 to 92). The schedule is sent to the books with the invoice and read back with finance.erp_report payment_plans. */
    installments: z.object({ count: z.number().int().min(2).max(12), interval_days: z.number().int().min(7).max(92) }).strict().optional(),
  }).strict().refine((b) => !(b.contact && b.guest), "send contact or guest, not both"),
  preview: async (ctx, i) => {
    if (i.bill_to === "business" && !i.customer_id) throw new FouladError("invalid_input", "bill_to business needs customer_id", { reason: "business_customer_required" })
    if (i.customer_id) await assertCustomerNotBlocked(ctx.container, ctx.tenantId!, { customerId: i.customer_id })
    if (!i.customer_id) {
      requireStaffActor(ctx.actor)
      const c = i.contact ?? i.guest
      if (!c?.phone && !c?.email) await identifyStaffContact(ctx.container, ctx.tenantId!, c) // throws staff_identification_required
      await assertCustomerNotBlocked(ctx.container, ctx.tenantId!, { email: c?.email, phone: c?.phone })
    }
    return { items: i.items.length, customer: i.customer_id ?? "identified by the contact entered (linked only when it matches a verified contact of an existing customer of this business)", payment: "not paid (record payment separately when it is confirmed)" }
  },
  handler: async (ctx, i) => {
    if (ctx.vendorId) throw new FouladError("forbidden", "Marketplace vendor seats cannot create orders")
    const c = ctx.container
    const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    // Commercial lock: an unverified or expired business cannot take new orders on any channel (app, API, MCP).
    await assertCanTransact(c, tenant, ctx.actor.type === "user" ? "manual_order" : "api")
    const query = c.resolve(ContainerRegistrationKeys.QUERY)
    // Every variant must belong to this business.
    const productIds = new Set(await TenantScope.productIds(c, ctx.tenantId!))
    const { data: variants } = await query.graph({ entity: "product_variant", fields: ["id", "product_id", "manage_inventory", "inventory_items.inventory_item_id", "inventory_items.required_quantity"], filters: { id: i.items.map((x) => x.variant_id) } })
    for (const x of i.items) {
      const v = (variants as any[]).find((v) => v.id === x.variant_id)
      if (!v || !productIds.has(v.product_id)) throw new FouladError("not_found", `Variant ${x.variant_id} not found in this business`)
    }
    // Identity of the customer (ADR 0019 point 6): an existing customer of the business, or the contact entered by signed-in staff.
    const contact = i.contact ?? i.guest
    let email = contact?.email ?? null
    let customerId: string | null = null
    let identity: "customer" | "staff_recorded" = "staff_recorded"
    let matchedBy: "email" | "phone" | "selected" | null = null
    let contactPhone = contact?.phone ?? null
    if (i.customer_id) {
      if (!(await TenantScope.hasCustomer(c, ctx.tenantId!, i.customer_id))) throw new FouladError("not_found", "Customer not found in this business")
      const cu = await c.resolve(Modules.CUSTOMER).retrieveCustomer(i.customer_id)
      email = cu.email && !/\.invalid$/i.test(cu.email) ? cu.email : email
      customerId = i.customer_id; identity = "customer"; matchedBy = "selected"
    } else {
      // Only a signed-in staff member may record an order from a typed contact; never a credential, a connection or a device.
      requireStaffActor(ctx.actor)
      const id = await identifyStaffContact(c, ctx.tenantId!, contact)
      email = id.email; contactPhone = id.phone; identity = id.identity; customerId = id.customer_id; matchedBy = id.matched_by
    }
    // Customer block: no new order for a customer this business blocked, selected or typed (email or phone), on every channel (app, API, MCP).
    await assertCustomerNotBlocked(c, ctx.tenantId!, { customerId, email, phone: contactPhone })
    let billTo: { name: string } | null = null
    if (i.bill_to === "business") {
      const [rel] = await c.resolve(TENANT_MODULE).listCustomerRelationships({ tenant_id: ctx.tenantId!, customer_id: i.customer_id }, { take: 1 })
      if (!rel || rel.customer_kind === "retail" || !rel.company_name) throw new FouladError("conflict", "This customer is not enabled for business use", { reason: "customer_not_business", customer_id: i.customer_id })
      billTo = { name: String(rel.company_name).slice(0, 140) }
    }
    const [region] = await c.resolve(Modules.REGION).listRegions({ currency_code: tenant.default_currency_code }, { take: 1 })
    const sc = await websiteChannel(c, ctx.tenantId!)
    if (!region || !sc) throw new FouladError("conflict", "This business has no storefront region or sales channel")
    const [first, ...rest] = (contact?.name ?? "").trim().split(/\s+/)
    const address = i.shipping_address ?? (contact?.name || contactPhone ? { first_name: first || undefined, last_name: rest.join(" ") || undefined, phone: contactPhone ?? undefined, country_code: "bh" } : undefined)
    // limits.monthly_orders (no checkout overflow for orders recorded by the business): checked and created under one lock.
    const { result: order } = await withUsageLock(c, ctx.tenantId!, "monthly_orders", async () => { await assertUsage(c, ctx.tenantId!, "monthly_orders"); return createOrderWorkflow(c).run({
      input: {
        region_id: region.id, sales_channel_id: sc, currency_code: tenant.default_currency_code, status: "pending",
        ...(customerId ? { customer_id: customerId } : {}), ...(email ? { email } : {}),
        items: i.items.map((x) => ({ variant_id: x.variant_id, quantity: x.quantity })),
        ...(address ? { shipping_address: address } : {}),
        metadata: {
          channel: "manual", note: i.note ?? null, ...(billTo ? { bill_to: "business", bill_to_name: billTo.name } : {}), ...(i.installments ? { installments: i.installments } : {}), created_by: `${ctx.actor.type}:${ctx.actor.id}`,
          // Offline identification (ADR 0019 point 6): "staff_recorded" = the contact below was typed by staff and is NOT verified.
          identity, identity_verified: identity === "customer" && matchedBy !== "selected", identity_matched_by: matchedBy,
          ...(identity === "staff_recorded" ? { staff_contact: { name: contact?.name ?? null, phone: contactPhone, email } } : {}),
        },
      } as any,
    }) })
    // createOrderWorkflow does not reserve stock; reserve it so fulfilment works and stock is held.
    const [location] = await TenantScope.stockLocationIds(c, ctx.tenantId!)
    const { data: full } = await query.graph({ entity: "order", fields: ["id", "display_id", "items.id", "items.variant_id", "items.quantity"], filters: { id: (order as any).id } })
    const reservations: any[] = []
    for (const li of (full[0] as any)?.items ?? []) {
      const v = (variants as any[]).find((v) => v.id === li.variant_id)
      if (!v?.manage_inventory || !location) continue
      for (const ii of v.inventory_items ?? []) reservations.push({ line_item_id: li.id, inventory_item_id: ii.inventory_item_id, location_id: location, quantity: Number(li.quantity) * Number(ii.required_quantity ?? 1), allow_backorder: false })
    }
    if (reservations.length) await createReservationsWorkflow(c).run({ input: { reservations } })
    return { order_id: (order as any).id, display_id: (full[0] as any)?.display_id, status: "pending", payment_status: "not_paid", channel: "manual", identity, customer_linked: !!customerId, reserved_items: reservations.length }
  },
})

defineCapability({
  name: "orders.cancel",
  title: "Cancel an order",
  description: "Cancels an order that has no active fulfilments, releasing reserved stock and voiding uncaptured payments. A reason is required. Orders with a captured payment must be refunded first (orders.refund needs approval); this operation never moves money. Supports dry_run.",
  action: "write",
  scope: "orders:write",
  minRole: "manager",
  tenantScoped: true,
  // AI assistants may only request a cancellation; a person approves it in the Sedra app.
  humanApproval: true,
  inputAliases: { cancellation_reason: "reason" },
  input: z.object({ order_id: z.string(), reason: z.string().min(3).max(500) }).strict(),
  preview: async (ctx, i) => {
    await assertScopedOrder(ctx, i.order_id)
    return { order_id: i.order_id, reason: i.reason, money_movement: "none" }
  },
  handler: async (ctx, i) => {
    if (ctx.vendorId) throw new FouladError("forbidden", "Marketplace vendor seats cannot cancel orders")
    await assertScopedOrder(ctx, i.order_id)
    const c = ctx.container
    // The cancellation credits captured money (Medusa refunds what is captured): it is one of the order credit paths (order-credit-lock.ts),
    // so the captured-versus-refunded check and the cancel run under the order lock.
    await withOrderCreditLock(c, ctx.tenantId!, i.order_id, async () => {
      const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["id", "status", "metadata", "payment_collections.payments.amount", "payment_collections.payments.captured_at", "payment_collections.payments.refunds.amount"], filters: { id: i.order_id } })
      const o: any = data[0]
      if (o.status === "canceled") throw new FouladError("conflict", "This order is already canceled")
      await assertNoOpenCapture(c, { orderId: i.order_id })
      const unrefunded = (o.payment_collections ?? []).flatMap((pc: any) => pc.payments ?? []).some((p: any) => p.captured_at && (p.refunds ?? []).reduce((s: number, r: any) => s + Number(r.amount ?? 0), 0) < Number(p.amount))
      if (unrefunded) throw new FouladError("conflict", "This order has a captured payment. Refund it first (orders.refund, approval required), then cancel.", { reason: "captured_payment" })
      try {
        await cancelOrderWorkflow(c).run({ input: { order_id: i.order_id, canceled_by: `${ctx.actor.type}:${ctx.actor.id}` } as any })
      } catch (e: any) {
        throw new FouladError("conflict", /fulfillment/i.test(e?.message ?? "") ? "Cancel the order's fulfilments first" : e?.message ?? "This order cannot be canceled", { reason: "not_cancelable" })
      }
    })
    await setOrderMetadataKey(c, i.order_id, "cancel_reason", i.reason)
    // A customer's open cancellation request is now settled: accepted and resolved by whoever canceled the order.
    const resolvedRequests = await settleCancelRequests(c, ctx.tenantId!, ctx.actor, i.order_id, i.reason).catch((e: any) => {
      c.resolve("logger")?.warn?.(`[sedra] settling customer requests failed for ${i.order_id}: ${e?.message ?? e}`)
      return [] as string[]
    })
    return { order_id: i.order_id, status: "canceled", reason: i.reason, ...(resolvedRequests.length ? { resolved_customer_requests: resolvedRequests } : {}) }
  },
})
