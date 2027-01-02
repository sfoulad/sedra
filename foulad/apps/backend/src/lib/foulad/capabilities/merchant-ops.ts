import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderShipmentWorkflow, markOrderFulfillmentAsDeliveredWorkflow } from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { assertScopedOrder, TenantScope } from "../scope"
import { assertRecordWritable } from "../customer-record-guard"
import { businessCustomer, businessCustomers, customerHistory, updateRelationship } from "../customers"
import { CUSTOMER_CHANGE_REASONS } from "../customer-change-reasons"
import { BusinessProfileInput, CUSTOMER_KINDS, CUSTOMER_SORTS, KIND_FILTERS, createBusinessCustomer, saveClassification, updateBusinessCustomerContact } from "../customer-business"
import { CUSTOMER_LOOKUP, assertAssistantLookup, isPerson, withholdContact } from "../ai-disclosure"
import { applyToMarketplace, setParticipationStatus, submitListing, unpublishListing } from "../participation"
import { isTestBusiness } from "../test-business"
import { entitlementsOf, moduleStates } from "../business-modules"
import { businessRoles, channelsFor, operatorOf } from "../architecture"
import { addDomain, checkDomain, instructionsWithProvider, servingContext, servingFor } from "../website"
import { isApex, normalizeHostname, wwwOf } from "../custom-domain-policy"
import { domainView } from "../domain-status"
import { readOrdersConsistently } from "./intelligence"
import { periodRange } from "./intelligence"
import { decimalsOf } from "../offline-payments"
import { mediaUsage } from "../media-library"
import { checkoutPolicy, guestCheckoutProhibited, setGuestCheckout } from "../checkout-policy"
import { vatRegistrationOf } from "../vat"
import { setOrderMetadataKey } from "../order-metadata"
import { ProfilePatch, assertMayChange, columnsFor, profileView, touched, touchesLegal, touchesPublic, updateProfile } from "../business-profile"
import { usageSnapshot } from "../usage-limits"
import { Sum } from "../currency-totals"

/**
 * Merchant operations shared by the Sedra app and AI assistants: customers (data-minimised for AI), orders
 * shipping and delivery, marketplace participation, promotion performance and business usage.
 */
const mask = (ctx: any, v: any) => {
  if (isPerson(ctx.actor)) return v
  // AI assistants and API clients: minimum-necessary disclosure. They can identify and segment customers by id,
  // spending and activity; names and contact values are withheld (has_email / has_phone say whether one exists).
  return withholdContact(v)
}

/* ---------------------------------------------------------------- customers */

defineCapability({
  name: "customers.get",
  title: "Customer profile",
  description: "A customer of this business: profile, order and reservation history with this business only, spending, notes and communication preferences. Never shows activity with other businesses. For AI assistants names and contact details are withheld (has_email and has_phone say whether they exist).",
  action: "read", scope: "customers:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ customer_id: z.string().min(3).max(64) }).strict(),
  handler: async (ctx, i) => mask(ctx, await businessCustomer(ctx.container, ctx.actor, ctx.tenantId!, i.customer_id)),
})

defineCapability({
  name: "customers.search",
  title: "Search customers",
  description: "Searches this business's customers (name, email, company or CR number; for viewers and operators email and last name match only when entered in full, and phone and VAT number match for owners and managers only; people only, AI assistants cannot search by name, email or phone) with spending and activity, for segmentation (for example repeat buyers or customers who have not ordered for a while). For AI assistants names and contact details are withheld (has_email and has_phone say whether they exist).",
  action: "read", scope: "customers:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({
    q: z.string().max(100).optional(),
    /** all | business (business and both) | retail (retail and both) | business_only | retail_only | both_only. */
    kind: z.enum(KIND_FILTERS).default("all"),
    /**
     * Legacy field, kept exactly as released (free text, 30 characters) so no existing client breaks. A value that is one of
     * activity | name | created | company orders the list; any other value is ignored (activity order), as it always was.
     * New clients use order_by.
     */
    sort: z.string().max(30).optional(),
    /** activity (default) | name | created | company. An unknown value is refused (invalid_sort). Wins over sort. */
    order_by: z.enum(CUSTOMER_SORTS).optional(),
    limit: z.number().int().min(1).max(100).default(25), cursor: z.string().max(200).optional(),
  }).strict(),
  handler: async (ctx, i) => {
    assertAssistantLookup(ctx.actor, i.q, CUSTOMER_LOOKUP)
    const { order_by, ...rest } = i
    const legacy = (CUSTOMER_SORTS as readonly string[]).includes(String(i.sort)) ? i.sort : undefined
    return mask(ctx, await businessCustomers(ctx.container, ctx.actor, ctx.tenantId!, { ...rest, sort: order_by ?? legacy }))
  },
})

defineCapability({
  name: "customers.notes.update",
  title: "Update customer notes",
  description: "Replaces the business's private notes about a customer (visible to this business's team only). Marketing consent can only be given by the customer and is not changed here.",
  action: "write", scope: "customers:write", minRole: "operator", permission: "customers.notes", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ customer_id: z.string().min(3).max(64), notes: z.string().max(2000).nullable() }).strict(),
  preview: async (ctx, i) => { await assertRecordWritable(ctx.container, ctx.tenantId!, i.customer_id); return { will_set_notes_for: i.customer_id } },
  handler: async (ctx, i) => {
    const out: any = await updateRelationship(ctx.container, ctx.actor, ctx.tenantId!, i.customer_id, { notes: i.notes })
    // The outcome of an approved run is stored on the approval row: keep note text and contact details out of it.
    if (ctx.approvedExecution) { const { notes: _n, ...relationship } = out.relationship; return { customer_id: i.customer_id, relationship } }
    return mask(ctx, out)
  },
})

defineCapability({
  name: "customers.relationship.set",
  title: "Block, unblock or withdraw consent for a customer",
  description: "Blocks or unblocks a customer of this business (status blocked or active), withdraws their marketing consent (marketing_consent false) or sets which channels this business may use (communication_preferences). A reason code is required to block or withdraw consent. Giving marketing consent is only ever the customer's own action and is refused here (consent_customer_only). Blocking is ENFORCED by Core for this business only: the customer can place no new order, booking, checkout or payment with it (403, details.reason customer_blocked), while history, existing orders, refunds, disputes and support continue, other businesses are unaffected and unblocking restores everything. Marketing consent withdrawal and channel settings are only RECORDED: no sender reads them yet. Channels can only be switched off by staff. A customer who asked for erasure cannot be changed (customer_erased). Private to this business; needs the customers.manage permission (default manager). AI assistants can only PROPOSE it; a person approves it in the Sedra app. Audited with field names and the reason code. Supports dry_run.",
  action: "write", scope: "customers:write", minRole: "manager", permission: "customers.manage", humanApproval: true, tenantScoped: true, returnsUntrustedContent: true,
  inputAliases: { reason_code: "reason" },
  input: z.object({
    customer_id: z.string().min(3).max(64),
    status: z.enum(["active", "blocked"]).optional(),
    marketing_consent: z.literal(false).optional(),
    communication_preferences: z.object({ email: z.literal(false).optional(), sms: z.literal(false).optional(), whatsapp: z.literal(false).optional(), push: z.literal(false).optional() }).strict().optional(),
    reason: z.enum(CUSTOMER_CHANGE_REASONS).optional(),
  }).strict().refine((b) => b.status !== undefined || b.marketing_consent !== undefined || b.communication_preferences !== undefined, "Send status, marketing_consent or communication_preferences"),
  preview: async (ctx, i) => { await assertRecordWritable(ctx.container, ctx.tenantId!, i.customer_id); return { will_update_customer: i.customer_id, will_set: ["status", "marketing_consent", "communication_preferences"].filter((k) => (i as any)[k] !== undefined), reason: i.reason ?? null } },
  handler: async (ctx, i) => {
    const { customer_id, ...patch } = i
    const out: any = await updateRelationship(ctx.container, ctx.actor, ctx.tenantId!, customer_id, patch)
    // An approved proposal's outcome is stored on the approval row and read by the assistant that proposed it: keep contact details out of it.
    if (ctx.approvedExecution) return { customer_id, relationship: out.relationship }
    return mask(ctx, out)
  },
})

defineCapability({
  name: "customers.history",
  title: "Customer record history",
  description: "What this business's team changed on one customer's record, newest first: notes, consent withdrawals, blocks and unblocks, classification and contact corrections, with when, who (a person id or an assistant), the field names and the reason code. Never shows note text or contact values. Also returns the current block and consent state and the first and last activity with this business. Order and reservation history is in customers.get. Managers and owners only; the customer must belong to this business (404 otherwise). Paged with before (the next_cursor).",
  action: "read", scope: "customers:read", minRole: "manager", tenantScoped: true,
  input: z.object({ customer_id: z.string().min(3).max(64), limit: z.number().int().min(1).max(100).default(25), before: z.string().max(100).optional() }).strict(),
  handler: async (ctx, i) => customerHistory(ctx.container, ctx.actor, ctx.tenantId!, i.customer_id, { limit: i.limit, before: i.before }),
})

defineCapability({
  name: "customers.kind.set",
  title: "Classify a customer",
  description: "Sets whether a customer of this business is retail, business or both, and optionally the company details this business holds for it (company name, CR number, VAT number, billing address, payment terms). The same customer keeps one identity: enabling a retail customer for business use creates no second profile and moves no personal transactions to the company. Details are private to this business. Owners and managers only. Moving to business or both needs a company name. Supports dry_run.",
  action: "write", scope: "customers:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  inputAliases: { classification_reason: "reason" },
  input: z.object({ customer_id: z.string().min(3).max(64), kind: z.enum(CUSTOMER_KINDS).optional(), business: BusinessProfileInput.partial().optional(), reason: z.string().max(200).optional() }).strict()
    .refine((b) => b.kind !== undefined || b.business !== undefined, "send kind or business"),
  preview: async (ctx, i) => { await assertRecordWritable(ctx.container, ctx.tenantId!, i.customer_id); return { will_set_kind: i.kind ?? "unchanged", customer: i.customer_id, business_fields: Object.keys(i.business ?? {}) } },
  handler: async (ctx, i) => mask(ctx, await saveClassification(ctx.container, ctx.actor, ctx.tenantId!, i.customer_id, { kind: i.kind, profile: i.business, reason: i.reason })),
})

defineCapability({
  name: "customers.contact.update",
  title: "Edit a customer's contact details",
  description: "Corrects the first name, last name, email or phone of a customer record this business created itself (a business customer or contact entered by staff: no sign-in, linked to this business only). A customer who has their own Sedra account is refused with 409 customer_owns_identity: they change their name, email and phone in their account, where their email and phone are verified; no verification is bypassed here. Send only the fields to change; null clears an email (a placeholder is kept) or a phone. 409 contact_in_use (generic message) when another customer of this business already has the email (any letter case) or the phone; it never says whether the contact exists elsewhere. Clearing an email that is already a placeholder changes nothing. Needs the customers.manage permission (default manager). AI assistants can only PROPOSE it; a person approves it in the Sedra app. Audited with the field names only. Supports dry_run.",
  action: "write", scope: "customers:write", minRole: "manager", permission: "customers.manage", humanApproval: true, tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({
    customer_id: z.string().min(3).max(64),
    first_name: z.string().max(80).nullable().optional(), last_name: z.string().max(80).nullable().optional(),
    email: z.string().max(190).nullable().optional(), phone: z.string().max(24).nullable().optional(),
  }).strict().refine((b) => b.first_name !== undefined || b.last_name !== undefined || b.email !== undefined || b.phone !== undefined, "Send at least one of first_name, last_name, email or phone"),
  preview: async (ctx, i) => { await assertRecordWritable(ctx.container, ctx.tenantId!, i.customer_id); return { will_update_customer: i.customer_id, fields: ["first_name", "last_name", "email", "phone"].filter((k) => (i as any)[k] !== undefined) } },
  handler: async (ctx, i) => {
    const { customer_id, ...patch } = i
    const out = await updateBusinessCustomerContact(ctx.container, ctx.actor, ctx.tenantId!, customer_id, patch)
    return { ...out, customer: mask(ctx, await businessCustomer(ctx.container, ctx.actor, ctx.tenantId!, customer_id)) }
  },
})

defineCapability({
  name: "customers.business.create",
  title: "Create a business customer",
  description: "Creates a business customer for this business without an order: company name, CR number, VAT number (15 digits), billing address, payment terms and an optional contact person. Searching by CR or VAT number or by a contact already on this business enables the existing customer instead of creating a duplicate. The record is private to this business and has no sign-in. Owners and managers only. Supports dry_run.",
  action: "write", scope: "customers:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({
    business: BusinessProfileInput, kind: z.enum(["business", "both"]).default("business"),
    contact: z.object({ first_name: z.string().max(80).optional(), last_name: z.string().max(80).optional(), email: z.email().optional(), phone: z.string().max(40).optional() }).strict().optional(),
  }).strict(),
  preview: async (_ctx, i) => ({ will_create_business_customer: i.business.company_name, kind: i.kind, duplicates: "matched by CR number, VAT number or contact on this business" }),
  handler: async (ctx, i) => mask(ctx, await createBusinessCustomer(ctx.container, ctx.actor, ctx.tenantId!, { profile: i.business, kind: i.kind, contact: i.contact })),
})

/* ---------------------------------------------------------------- orders: shipping, delivery, notes */

async function fulfillmentOf(ctx: any, orderId: string, fulfillmentId: string) {
  await assertScopedOrder(ctx, orderId)
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["id", "fulfillments.id", "fulfillments.shipped_at", "fulfillments.delivered_at", "fulfillments.canceled_at", "fulfillments.items.line_item_id", "fulfillments.items.quantity"], filters: { id: orderId } })
  const f = ((data[0] as any)?.fulfillments ?? []).find((x: any) => x.id === fulfillmentId)
  if (!f) throw new FouladError("not_found", "Fulfillment not found on this order")
  if (f.canceled_at) throw new FouladError("conflict", "This fulfillment was cancelled")
  return f
}

defineCapability({
  name: "orders.shipment.create",
  vendorAware: false,
  title: "Mark a fulfillment as shipped",
  description: "Marks an order's fulfillment as shipped (out for delivery), optionally with a tracking number and link. Supports dry_run.",
  action: "write", scope: "orders:write", minRole: "operator", tenantScoped: true,
  input: z.object({ order_id: z.string(), fulfillment_id: z.string(), tracking_number: z.string().max(80).optional(), tracking_url: z.string().url().max(500).refine((u) => u.startsWith("https://")).optional() }).strict(),
  preview: async (ctx, i) => ({ will_ship: (await fulfillmentOf(ctx, i.order_id, i.fulfillment_id)).id }),
  handler: async (ctx, i) => {
    const f = await fulfillmentOf(ctx, i.order_id, i.fulfillment_id)
    if (f.shipped_at) return { order_id: i.order_id, fulfillment_id: f.id, shipped_at: f.shipped_at, already: true }
    await createOrderShipmentWorkflow(ctx.container).run({ input: {
      order_id: i.order_id, fulfillment_id: f.id, created_by: ctx.actor.id, no_notification: true,
      items: (f.items ?? []).map((x: any) => ({ id: x.line_item_id, quantity: Number(x.quantity) })),
      ...(i.tracking_number || i.tracking_url ? { labels: [{ tracking_number: i.tracking_number ?? "", tracking_url: i.tracking_url ?? "", label_url: "" }] } : {}),
    } as any })
    return { order_id: i.order_id, fulfillment_id: f.id, status: "shipped" }
  },
})

defineCapability({
  name: "orders.delivery.mark_delivered",
  title: "Mark a fulfillment as delivered",
  description: "Marks an order's fulfillment as delivered to the customer (or collected at pickup). Payment status is separate: record cash on delivery with payments.record. Supports dry_run.",
  action: "write", scope: "orders:write", minRole: "operator", tenantScoped: true,
  input: z.object({ order_id: z.string(), fulfillment_id: z.string() }).strict(),
  preview: async (ctx, i) => ({ will_mark_delivered: (await fulfillmentOf(ctx, i.order_id, i.fulfillment_id)).id }),
  handler: async (ctx, i) => {
    const f = await fulfillmentOf(ctx, i.order_id, i.fulfillment_id)
    if (f.delivered_at) return { order_id: i.order_id, fulfillment_id: f.id, delivered_at: f.delivered_at, already: true }
    await markOrderFulfillmentAsDeliveredWorkflow(ctx.container).run({ input: { orderId: i.order_id, fulfillmentId: f.id } })
    return { order_id: i.order_id, fulfillment_id: f.id, status: "delivered" }
  },
})

defineCapability({
  name: "orders.note.update",
  title: "Update the internal order note",
  description: "Sets the team's internal note on an order (for example delivery instructions agreed by phone). Not shown to the customer.",
  action: "write", scope: "orders:write", minRole: "operator", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ order_id: z.string(), note: z.string().max(1000).nullable() }).strict(),
  handler: async (ctx, i) => {
    await assertScopedOrder(ctx, i.order_id)
    // Sets only metadata.note (one jsonb_set UPDATE), so it can never wipe another key such as sedra_preparation.
    await setOrderMetadataKey(ctx.container, i.order_id, "note", i.note)
    return { order_id: i.order_id, note: i.note }
  },
})

/* ---------------------------------------------------------------- marketplace participation */

defineCapability({
  name: "participation.marketplaces.list",
  title: "Marketplaces you can join",
  description: "Marketplaces on Sedra that accept independent businesses, with their description.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: false,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const rows = await ctx.container.resolve(TENANT_MODULE).listTenants({ mode: "marketplace", status: "active" }, { take: 100, order: { name: "ASC" } })
    return { marketplaces: rows.filter((t: any) => t.settings?.accepting_vendors !== false && !isTestBusiness(t)).map((t: any) => ({ handle: t.handle, name: t.name, description: t.content?.seo_description ?? null })) }
  },
})

defineCapability({
  name: "participation.list",
  returnsUntrustedContent: true,
  title: "Marketplace participation status",
  description: "This business's marketplace applications and memberships with status and commission rate.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => ({ participations: await ctx.container.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ merchant_tenant_id: ctx.tenantId }, { take: 100, order: { created_at: "DESC" } }) }),
})

defineCapability({
  name: "participation.apply",
  title: "Apply to join a marketplace",
  description: "Applies for this business to sell in a marketplace. The marketplace operator reviews it and sets the commission. Owners only; people only.",
  action: "write", scope: "platform:write", minRole: "owner", tenantScoped: true, humanOnly: true, mcpExempt: "Joining a marketplace is a commercial commitment made by the owner in the Sedra app.",
  input: z.object({ marketplace: z.string().min(1).max(80), note: z.string().max(1000).optional() }).strict(),
  handler: async (ctx, i) => ({ participation: await applyToMarketplace(ctx.container, ctx.actor, ctx.tenantId!, i.marketplace, i.note) }),
})

defineCapability({
  name: "participation.leave",
  title: "Leave a marketplace",
  description: "Withdraws this business from a marketplace; its listings there are unpublished. Owners only; people only.",
  action: "write", scope: "platform:write", minRole: "owner", tenantScoped: true, humanOnly: true, mcpExempt: "Leaving a marketplace ends a commercial relationship; done by the owner in the Sedra app.",
  input: z.object({ participation_id: z.string() }).strict(),
  handler: async (ctx, i) => {
    const [p] = await ctx.container.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ id: i.participation_id, merchant_tenant_id: ctx.tenantId }, { take: 1 })
    if (!p) throw new FouladError("not_found", "Participation not found")
    return { participation: await setParticipationStatus(ctx.container, ctx.actor, p.id, "withdrawn") }
  },
})

defineCapability({
  name: "participation.listings.list",
  returnsUntrustedContent: true,
  title: "Marketplace listings",
  description: "This business's products and services listed in marketplaces, with moderation status.",
  action: "read", scope: "catalog:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ status: z.string().max(30).optional() }).strict(),
  handler: async (ctx, i) => ({ listings: await ctx.container.resolve(MARKETPLACE_MODULE).listMarketplaceListings({ merchant_tenant_id: ctx.tenantId, ...(i.status ? { status: i.status } : {}) }, { take: 1000, order: { created_at: "DESC" } }) }),
})

defineCapability({
  name: "participation.listings.submit",
  title: "List a product or service in a marketplace",
  description: "Submits one of this business's products or services to a marketplace it participates in. The same product and stock are shared; the operator may moderate it. Supports dry_run.",
  action: "write", scope: "catalog:write", minRole: "manager", tenantScoped: true,
  input: z.object({ participation_id: z.string(), kind: z.enum(["product", "service"]), item_id: z.string() }).strict(),
  preview: async (_ctx, i) => ({ will_submit: i }),
  handler: async (ctx, i) => ({ listing: await submitListing(ctx.container, ctx.actor, ctx.tenantId!, i.participation_id, i.kind, i.item_id) }),
})

defineCapability({
  name: "participation.listings.unpublish",
  title: "Remove a marketplace listing",
  description: "Removes one of this business's listings from a marketplace (the product itself is not changed). Supports dry_run.",
  action: "write", scope: "catalog:write", minRole: "manager", tenantScoped: true,
  input: z.object({ listing_id: z.string() }).strict(),
  preview: async (_ctx, i) => ({ will_unpublish: i.listing_id }),
  handler: async (ctx, i) => {
    const [l] = await ctx.container.resolve(MARKETPLACE_MODULE).listMarketplaceListings({ id: i.listing_id, merchant_tenant_id: ctx.tenantId }, { take: 1 })
    if (!l) throw new FouladError("not_found", "Listing not found")
    return { listing: await unpublishListing(ctx.container, ctx.actor, l.id) }
  },
})

/* ---------------------------------------------------------------- promotions performance */

defineCapability({
  name: "promotions.performance",
  returnsUntrustedContent: true,
  title: "Promotion performance",
  description: "How each discount code performed in a period: orders that used it and the discount given, per currency, from real orders.",
  action: "read", scope: "promotions:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ period: z.enum(["today", "this_week", "this_month", "last_7_days", "last_30_days", "last_month", "this_year"]).optional(), from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() }).strict(),
  handler: async (ctx, i) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const r = periodRange(i.period, t.timezone ?? "Asia/Bahrain", i.from, i.to)
    const { ids, data: by } = await readOrdersConsistently(ctx, { from: r.from.toISOString(), to: r.to.toISOString(), environment: "production" }, async (ids) => {
      const by = new Map<string, any>()
      const q = ctx.container.resolve(ContainerRegistrationKeys.QUERY)
      for (let k = 0; k < ids.length; k += 200) {
        const { data } = await q.graph({ entity: "order", fields: ["id", "status", "currency_code", "items.adjustments.code", "items.adjustments.amount", "shipping_methods.adjustments.code", "shipping_methods.adjustments.amount"], filters: { id: ids.slice(k, k + 200) } })
        for (const o of data as any[]) {
          if (o.status === "canceled") continue
          const adj = [...(o.items ?? []).flatMap((x: any) => x.adjustments ?? []), ...(o.shipping_methods ?? []).flatMap((x: any) => x.adjustments ?? [])]
          const seen = new Set<string>()
          for (const a of adj) {
            const key = `${a.code ?? "automatic"}:${o.currency_code}`
            const row = by.get(key) ?? { code: a.code ?? null, currency_code: o.currency_code, orders: 0, discount_total: new Sum() }
            row.discount_total.add(a.amount)
            if (!seen.has(key)) { row.orders++; seen.add(key) }
            by.set(key, row)
          }
        }
      }
      return by
    })
    const rows = [...by.values()].map((x) => ({ ...x, discount_total: x.discount_total.format(x.currency_code), ...(x.discount_total.invalid ? { invalid_amounts: x.discount_total.invalid } : {}) }))
    const period = { label: r.label, from: r.from, to: r.to }
    // An unreadable amount: no discount total is given as final.
    if (rows.some((x: any) => x.invalid_amounts)) {
      return { period, promotions: [], partial_promotions: rows.map(({ discount_total, ...x }: any) => ({ ...x, partial_discount_total: discount_total })), orders_considered: ids.length, completeness: "incomplete", completeness_reason: "invalid_amounts", truncated: true }
    }
    return { period, promotions: rows, orders_considered: ids.length, completeness: "complete" }
  },
})

/* ---------------------------------------------------------------- business */

defineCapability({
  name: "business.usage",
  title: "Plan, features and usage",
  description: "The business's plan, enabled features, limits and current usage (products, team, media storage). allowances: usage against limits.products, limits.monthly_orders and limits.monthly_reservations (used, limit, percent; null limit = unlimited) and the billing period they count in.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const c = ctx.container
    const ent = await entitlementsOf(c, ctx.tenantId!)
    const products: string[] = await TenantScope.productIds(c, ctx.tenantId!)
    const members = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: ctx.tenantId, actor_type: "user" }, { take: 500 })
    // Additive: usage against the package allowances (products, monthly orders and reservations) and the billing period.
    const allowances = await usageSnapshot(c, ctx.tenantId!)
    return { plan: ent.plan, modules: ent.modules, features: ent.features, limits: ent.limits, usage: { products: products.length, team_members: members.length, media: await mediaUsage(c, ctx.tenantId!) }, allowances }
  },
})

defineCapability({
  name: "business.profile.get",
  title: "Business profile",
  description: "The business's central profile, the single source of its public identity used by the website, legal pages, receipts and the Sedra app: trading name, legal name, legal entity type, commercial registration (number and branch), registered address, public contact (phone, WhatsApp, email, address), opening hours, logo, favicon and social links. Each field carries value, status (verified: from a completed business verification; unverified: entered by the business; lapsed: the verification is no longer current; missing) and source (business_verification, merchant, assistant_proposal, website: the website's own value used as a fallback, business_name). completeness.missing lists empty fields; an incomplete profile never blocks selling.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => profileView(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "business.profile.update",
  title: "Update business profile",
  description: "Changes the business profile (business.profile.get); only the fields given change and null clears one. Public identity (trading_name, contact {phone, whatsapp, email, address}, opening_hours, logo and favicon as media library asset ids, social links): managers and owners. Legal identity (legal_name, legal_entity_type, cr_number, cr_branch, registered_address) and industry: owners only. Values entered here are always unverified; legal identity is verified only by completing business verification in the Sedra app. Profile values appear on the live website at once (they take precedence over the website's own contact details, logo, favicon and social links), so an assistant's change to public or legal fields needs approval: it is only a proposal that a person approves in the Sedra app (legal identity: the owner). Supports dry_run.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: ProfilePatch,
  apiClientApproval: { reason: "changing the business's public contact details, brand, name or legal identity", when: (_ctx, i) => touchesLegal(i) || touchesPublic(i) },
  preview: async (ctx, i) => {
    await assertMayChange(ctx.container, ctx.tenantId!, { actor: ctx.actor, channel: ctx.channel, approvalId: ctx.approvedExecution?.approvalId ?? null }, i).catch((e) => {
      // A proposal is checked again when it runs; a person's dry run reports the refusal now.
      if (ctx.actor.type === "user") throw e
    })
    await columnsFor(ctx.container, ctx.tenantId!, i)
    return { will_change: touched(i), legal_identity: touchesLegal(i), requires_owner: touchesLegal(i) || i.industry !== undefined, values_are_verified: false }
  },
  handler: async (ctx, i) => {
    const profile = await updateProfile(ctx.container, ctx.tenantId!, { actor: ctx.actor, channel: ctx.channel, approvalId: ctx.approvedExecution?.approvalId ?? null }, i)
    // `industry` at the top level stays for existing callers.
    return { industry: profile.industry, changed: touched(i), profile }
  },
})

void Modules

/* ---------------------------------------------------------------- sales channels and domains */

defineCapability({
  name: "business.sales_channels",
  returnsUntrustedContent: true,
  title: "Sales channels",
  description: "Every channel the business sells through (own website, marketplaces, vending machines, …) with status, and whether it operates a marketplace.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const { modules } = await moduleStates(ctx.container, t.id)
    const sales_channels = await channelsFor(ctx.container, t, modules)
    return { sales_channels, active_channels: sales_channels.filter((c: any) => c.active).map((c: any) => c.id), business_roles: await businessRoles(ctx.container, t, modules), marketplace_operator: await operatorOf(ctx.container, t, modules) }
  },
})

defineCapability({
  name: "domains.add",
  title: "Add a website domain",
  description: "Adds a custom domain the business owns on top of its free address sedra.one/<address> and returns the DNS instructions (EN and AR, tailored to the DNS provider when it can be detected). The default is www.<domain> (a CNAME to sites.sedra.one plus an ownership TXT record); a root domain is connected as www unless connect_apex is true, and the instructions say how to redirect the root to www at the provider. Verification, SSL and activation then run automatically (every 10 to 15 minutes); domains.check forces a re-check. The response carries step: dns_required, verifying, ssl_pending, active or error, with step_message and readable errors (en, ar). Additive: serving and serving_blockers say whether the website is really served through the domain (a verified domain on an unpublished or offline website is not). replaces_domain_id replaces an existing custom domain once the new one is live. Needs the custom_domains plan feature. name.sedra.one subdomains are no longer offered. Refuses at Sedra's included custom domain capacity (owner approval needed). Owners only. Supports dry_run.",
  action: "write", scope: "storefront:write", minRole: "owner", tenantScoped: true,
  input: z.object({ hostname: z.string().min(4).max(253), connect_apex: z.boolean().optional().describe("true connects a root domain directly (best effort, needs ALIAS or CNAME flattening); default connects www.<domain>"), replaces_domain_id: z.string().optional().describe("id of a custom domain of this business to replace: when the new domain is live it becomes primary and the old one is released") }).strict(),
  preview: async (_ctx, i) => ({ will_add: (isApex(normalizeHostname(i.hostname)) && !i.connect_apex ? wwwOf(normalizeHostname(i.hostname)) : normalizeHostname(i.hostname)) }),
  handler: async (ctx, i) => {
    const d = await addDomain(ctx.container, ctx.tenantId!, i.hostname, { connect_apex: i.connect_apex, replaces_domain_id: i.replaces_domain_id })
    const v = domainView(d)
    return { domain: { ...servingFor(d, await servingContext(ctx.container, ctx.tenantId!)), id: d.id, hostname: d.hostname, kind: d.kind, status: d.status, step: v.step, step_message: v.step_message, errors: v.errors, ...(d.normalized_to_www ? { requested_hostname: d.requested_hostname, normalized_to_www: true } : {}) }, instructions: await instructionsWithProvider(d) }
  },
})

defineCapability({
  name: "domains.check",
  title: "Check a website domain",
  description: "Re-checks a domain now: the DNS ownership record and Cloudflare's hostname and SSL status (this also runs automatically every 10 to 15 minutes). Reports status (pending_verification, verified, provisioning, active, failed) and the merchant step (dns_required, verifying, ssl_pending, active, error) with step_message and readable errors (en, ar).",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({ domain_id: z.string() }).strict(),
  handler: async (ctx, i) => {
    const r = await checkDomain(ctx.container, ctx.tenantId!, i.domain_id)
    const v = domainView(r.domain)
    return { domain: { ...servingFor(r.domain, await servingContext(ctx.container, ctx.tenantId!)), id: r.domain.id, hostname: r.domain.hostname, status: r.domain.status, ssl_status: r.domain.ssl_status, step: v.step, step_message: v.step_message, errors: v.errors }, instructions: r.instructions, provisioning: r.provisioning, note: r.note }
  },
})

/* ---------------------------------------------------------------- checkout sign-in policy */

defineCapability({
  name: "checkout.settings.get",
  returnsUntrustedContent: true,
  title: "Checkout settings",
  description: "How customers check out at this business. Guest checkout is prohibited on all of Sedra (owner decision 2026-12-04): every online order needs a signed-in customer with a verified contact, enforced by the server on payment, cart completion and online bookings, and no business or assistant can change that. guest_checkout is always false once customer authentication v2 is on, policy reports sign_in_required, and source is platform; a stored guest_checkout=true from before is ignored (stored_guest_setting_ignored). Until v2 is switched on (policy guest_allowed_until_v2) the previous stored choice still applies. Also reports which customer sign-in methods are live (mobile number, Apple, Google; email code and password are retired for customers under v2). A required sign-in needs a verified contact; when no eligible method is available to shoppers, checkout is closed (checkout_blocked_reason sign_in_unavailable) and the persistent warning (warning, warning_user_message) says so. Browsing and carts never need an account. Assisted and offline sales are recorded by staff with orders.create (customer identified by phone or email, no online login). vat {registered, number} is the business's VAT registration: VAT is added at checkout only when registered is true (the default is not registered; the owner records it in the Sedra app).",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    return { ...checkoutPolicy(t), vat: vatRegistrationOf(t) }
  },
})

defineCapability({
  name: "checkout.settings.set",
  title: "Checkout sign-in setting (guest checkout is prohibited)",
  description: "Guest checkout is prohibited on all of Sedra (owner decision 2026-12-04), so this can no longer allow it: guest_checkout=true is refused with reason guest_checkout_prohibited (for people, assistants and API clients alike). guest_checkout=false (customers sign in before ordering; the only possible policy, accepted for compatibility) and null (clears an old stored value) are accepted; omitting guest_checkout changes nothing and returns the current policy. Sedra enforces sign-in on every online order, not only on the website. With customer authentication v2 on the stored value is ignored by the server either way. Until v2 is switched on, requiring sign-in is refused (no_eligible_sign_in_method) while no eligible method is available to shoppers. Managers and owners; an assistant's change waits for approval in the Sedra app.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, humanApproval: true,
  // guest_checkout is optional (additive): a client that omits it gets the current policy back. true is always refused (guest_checkout_prohibited).
  input: z.object({ guest_checkout: z.boolean().nullable().optional() }).strict(),
  preview: async (ctx, i) => {
    // Refused at proposal time too, so an assistant cannot even queue an approval for it.
    if (i.guest_checkout === true) throw guestCheckoutProhibited()
    return { current: checkoutPolicy(await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)), will_set_guest_checkout: i.guest_checkout ?? null }
  },
  handler: async (ctx, i) => {
    if (i.guest_checkout === true) throw guestCheckoutProhibited()
    if (i.guest_checkout === undefined) return checkoutPolicy(await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!))
    return setGuestCheckout(ctx.container, ctx.tenantId!, i.guest_checkout)
  },
})
