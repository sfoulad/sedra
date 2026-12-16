import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { linkProductsToSalesChannelWorkflow, linkSalesChannelsToStockLocationWorkflow } from "@medusajs/medusa/core-flows"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"
import { TENANT_MODULE } from "../../modules/tenant"
import { BOOKING_MODULE } from "../../modules/booking"
import { DEVICE_MODULE } from "../../modules/device"
import { FouladError } from "./errors"
import { hasRole, vendorScopeIn, type Actor } from "./authz"
import { TenantScope, vendorOfProduct } from "./scope"
import { activeModules, entitlementsOf } from "./business-modules"
import { resolveTenant } from "./pipeline"
import { isTestBusiness } from "./test-business"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { resolveNotificationActions } from "./notification-meta"
import { approvalPresentation } from "./approval-kinds"

/**
 * Marketplace participation: an independent business sells selected products and services in a marketplace
 * without duplicating them. Products join the marketplace's sales channel (same product, same inventory items);
 * the business's stock locations serve that channel, so stock is shared and Medusa reservations prevent
 * overselling across channels. Services book against the business's own staff and resources, so the booking
 * engine's double-booking protection covers both channels. Customers who buy in the marketplace belong to the
 * marketplace; the business sees its order shares, never the marketplace's customer list.
 */
type C = any

/** The marketplace tenant's storefront sales channel (not device channels). */
export async function storefrontChannelOf(c: C, tenantId: string) {
  // The storefront channel is the business's channel that is not a vending machine's own channel.
  const ids = await TenantScope.salesChannelIds(c, tenantId)
  const deviceChannels = new Set((await c.resolve(DEVICE_MODULE).listDevices({ tenant_id: tenantId }, { take: 1000 })).map((d: any) => d.sales_channel_id))
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "sales_channel", fields: ["id", "created_at"], filters: { id: ids.filter((i: string) => !deviceChannels.has(i)) } })
  const sc = (data as any[]).sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at))[0]
  if (!sc) throw new FouladError("conflict", "Marketplace has no storefront sales channel")
  return sc.id as string
}

const isOperator = (actor: Actor, marketplaceTenantId: string) => actor.platformAdmin || (hasRole(actor, marketplaceTenantId, "manager") && !vendorScopeIn(actor, marketplaceTenantId))
const isMerchantOwner = (actor: Actor, merchantTenantId: string) => actor.platformAdmin || (hasRole(actor, merchantTenantId, "owner") && !vendorScopeIn(actor, merchantTenantId))

export async function applyToMarketplace(c: C, actor: Actor, merchantTenantId: string, marketplaceRef: string, note?: string) {
  if (!isMerchantOwner(actor, merchantTenantId)) throw new FouladError("tenant_forbidden", "Only the business owner can apply")
  const mkt = await resolveTenant(c, marketplaceRef)
  if (!mkt || mkt.mode !== "marketplace" || mkt.status !== "active") throw new FouladError("not_found", "Marketplace not found")
  if (mkt.id === merchantTenantId) throw new FouladError("invalid_input", "A marketplace cannot join itself")
  if (mkt.settings?.accepting_vendors === false) throw new FouladError("conflict", "This marketplace is not accepting new businesses")
  // Test and real businesses never mix: a QA business joins only test marketplaces, and the other way round.
  const merchant = await c.resolve(TENANT_MODULE).retrieveTenant(merchantTenantId)
  if (isTestBusiness(merchant) !== isTestBusiness(mkt)) throw new FouladError("conflict", isTestBusiness(merchant) ? "A test business can only join a test marketplace" : "This marketplace is for internal testing only", { reason: "test_business_mismatch" })
  const ent = await entitlementsOf(c, merchantTenantId)
  if (ent.features.marketplace_participation !== true) throw new FouladError("forbidden", "Marketplace participation is not included in this business's plan", { feature: "marketplace_participation" })
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [existing] = await svc.listMarketplaceParticipations({ marketplace_tenant_id: mkt.id, merchant_tenant_id: merchantTenantId }, { take: 1 })
  if (existing && ["pending", "approved", "suspended"].includes(existing.status)) throw new FouladError("conflict", `Already ${existing.status}`, { participation_id: existing.id })
  const row = existing
    ? await svc.updateMarketplaceParticipations({ id: existing.id, status: "pending", note: note ?? null, requested_by: `${actor.type}:${actor.id}`, decided_by: null, decided_at: null })
    : await svc.createMarketplaceParticipations({ marketplace_tenant_id: mkt.id, merchant_tenant_id: merchantTenantId, status: "pending", note: note ?? null, requested_by: `${actor.type}:${actor.id}` })
  // The application also waits in the operator's Approvals list; it never blocks the application itself.
  try {
    await fileParticipationApproval(c, row)
  } catch (e: any) {
    c.resolve("logger")?.warn?.(`marketplace application approval for ${row.id} not filed: ${e?.message ?? e}`)
  }
  return row
}

/* ---------------- Applications in the Approvals list ---------------- */

/** The capability an application's approval request runs (capabilities/marketplace.ts). */
export const PARTICIPATION_APPROVAL_CAPABILITY = "marketplace.participants.approve"
/** An application waits longer than an AI proposal (24 h): operators review new businesses on their own schedule. */
export const PARTICIPATION_APPROVAL_TTL_MS = 30 * 864e5

/** Pending approval requests for this application (normally zero or one). */
export async function openParticipationApprovals(c: C, p: { id: string; marketplace_tenant_id: string }) {
  const rows = await c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ tenant_id: p.marketplace_tenant_id, capability: PARTICIPATION_APPROVAL_CAPABILITY, status: "pending" }, { take: 500 })
  return (rows as any[]).filter((r) => r.input?.participation_id === p.id && new Date(r.expires_at).getTime() > Date.now())
}

/**
 * Files a pending application as an approval request on the marketplace, so it appears in the operator's (and a
 * platform administrator's) Approvals list. Approving it admits the business (decideParticipation, as the approving
 * person); rejecting it rejects the application. Idempotent: an application with an open request gets no second one.
 */
export async function fileParticipationApproval(c: C, p: any) {
  if (p.status !== "pending") return null
  const [open] = await openParticipationApprovals(c, p)
  if (open) return open
  const [merchant] = await c.resolve(TENANT_MODULE).listTenants({ id: p.merchant_tenant_id }, { take: 1 })
  const [type, ...rest] = String(p.requested_by ?? "user:unknown").split(":")
  const apr = await c.resolve(AGENT_GOVERNANCE_MODULE).createApprovalRequests({
    tenant_id: p.marketplace_tenant_id,
    vendor_id: null,
    capability: PARTICIPATION_APPROVAL_CAPABILITY,
    input: { participation_id: p.id },
    preview: { participation_id: p.id, business: merchant ? { id: merchant.id, handle: merchant.handle, name: merchant.name } : null, note: p.note ?? null, commission_rate: p.commission_rate ?? 10, applied_at: p.updated_at ?? p.created_at ?? null },
    reason: `${merchant?.name ?? "A business"} applied to sell in this marketplace`,
    requested_by_type: type || "user",
    requested_by_id: rest.join(":") || "unknown",
    expires_at: new Date(Date.now() + PARTICIPATION_APPROVAL_TTL_MS),
  })
  try {
    await c.resolve(Modules.EVENT_BUS).emit({ name: "foulad.approval.created", data: { id: apr.id, tenant_id: p.marketplace_tenant_id, vendor_id: null, capability: PARTICIPATION_APPROVAL_CAPABILITY, ...approvalPresentation({ capability: PARTICIPATION_APPROVAL_CAPABILITY, tenant_id: p.marketplace_tenant_id, input: apr.input }) } })
  } catch {
    /* notification is best-effort */
  }
  return apr
}

/** Closes open approval requests once the application was decided or withdrawn some other way. */
export async function closeParticipationApprovals(c: C, p: { id: string; marketplace_tenant_id: string }, reason: string) {
  const open = await openParticipationApprovals(c, p)
  if (!open.length) return 0
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
  for (const r of open) await gov.updateApprovalRequests({ id: r.id, status: "expired", result: { closed_reason: reason } })
  try {
    await resolveNotificationActions(c, open.map((r) => `approval:${r.id}`))
  } catch {
    /* best-effort */
  }
  return open.length
}

export async function decideParticipation(c: C, actor: Actor, participationId: string, d: { approve: boolean; commission_rate?: number; note?: string }) {
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [p] = await svc.listMarketplaceParticipations({ id: participationId }, { take: 1 })
  if (!p) throw new FouladError("not_found", "Participation not found")
  if (!isOperator(actor, p.marketplace_tenant_id)) throw new FouladError("tenant_forbidden", "Only the marketplace operator can decide")
  if (p.status !== "pending") throw new FouladError("conflict", `Participation is ${p.status}`)
  const decided = { decided_by: `${actor.type}:${actor.id}`, decided_at: new Date(), note: d.note ?? p.note }
  if (!d.approve) {
    const rejected = await svc.updateMarketplaceParticipations({ id: p.id, status: "rejected", ...decided })
    await closeParticipationApprovals(c, p, "participation_rejected")
    return rejected
  }
  const merchant = await c.resolve(TENANT_MODULE).retrieveTenant(p.merchant_tenant_id)
  // Checked again at approval: either side may have been marked a test business since the application.
  const marketplace = await c.resolve(TENANT_MODULE).retrieveTenant(p.marketplace_tenant_id)
  if (isTestBusiness(merchant) !== isTestBusiness(marketplace)) throw new FouladError("conflict", isTestBusiness(merchant) ? "A test business can only join a test marketplace" : "This marketplace is for internal testing only", { reason: "test_business_mismatch" })
  const rate = d.commission_rate ?? 10
  let vendorId = p.vendor_id
  if (!vendorId) {
    const [taken] = await svc.listVendors({ tenant_id: p.marketplace_tenant_id, handle: merchant.handle }, { take: 1 })
    const vendor = taken ?? (await svc.createVendors({ tenant_id: p.marketplace_tenant_id, handle: merchant.handle, name: merchant.name, commission_rate: rate, status: "active", metadata: { merchant_tenant_id: merchant.id, kind: "independent_business" } }))
    if (taken && taken.metadata?.merchant_tenant_id !== merchant.id) throw new FouladError("conflict", "A vendor with this handle already exists in the marketplace")
    vendorId = vendor.id
  } else {
    await svc.updateVendors({ id: vendorId, status: "active", commission_rate: rate })
  }
  // Serve the marketplace channel from the business's own stock locations (shared inventory, no duplicates).
  const channel = await storefrontChannelOf(c, p.marketplace_tenant_id)
  for (const loc of await TenantScope.stockLocationIds(c, merchant.id)) {
    await linkSalesChannelsToStockLocationWorkflow(c).run({ input: { id: loc, add: [channel] } })
  }
  const approved = await svc.updateMarketplaceParticipations({ id: p.id, status: "approved", vendor_id: vendorId, commission_rate: rate, ...decided })
  await closeParticipationApprovals(c, p, "participation_approved")
  // Approval lists the business's published products on its own; a failure here never undoes the approval
  // (the product subscriber and the next product change pick up whatever was missed).
  try {
    await autoListMerchantProducts(c, approved)
  } catch (e: any) {
    c.resolve("logger")?.warn?.(`marketplace auto-listing after approval failed for ${p.id}: ${e?.message ?? e}`)
  }
  return approved
}

export async function setParticipationStatus(c: C, actor: Actor, participationId: string, status: "withdrawn" | "suspended") {
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [p] = await svc.listMarketplaceParticipations({ id: participationId }, { take: 1 })
  if (!p) throw new FouladError("not_found", "Participation not found")
  if (status === "withdrawn" && !isMerchantOwner(actor, p.merchant_tenant_id)) throw new FouladError("tenant_forbidden", "Only the business owner can withdraw")
  if (status === "suspended" && !isOperator(actor, p.marketplace_tenant_id)) throw new FouladError("tenant_forbidden", "Only the marketplace operator can suspend")
  // The status changes first, so automatic listing (product events fired by the unpublishing below) never sees an
  // approved participation while its listings are being taken down.
  const updated = await svc.updateMarketplaceParticipations({ id: p.id, status, decided_by: `${actor.type}:${actor.id}`, decided_at: new Date() })
  if (p.status === "pending") await closeParticipationApprovals(c, p, `participation_${status}`)
  // Unpublish everything; records (listings, past order shares) stay.
  const listings = await svc.listMarketplaceListings({ participation_id: p.id, status: "published" }, { take: 5000 })
  for (const l of listings) await unpublishEffects(c, l)
  // Marked as a side effect of the participation ending, so approving again relists them (an operator's own unpublish stays).
  if (listings.length) await svc.updateMarketplaceListings(listings.map((l: any) => ({ id: l.id, status: "unpublished", note: `participation_${status}`, decided_by: SYSTEM_PARTICIPATION, decided_at: new Date() })))
  if (p.vendor_id) await svc.updateVendors({ id: p.vendor_id, status: "suspended" })
  return updated
}

async function assertOwnedItem(c: C, merchantTenantId: string, kind: "product" | "service", itemId: string) {
  if (kind === "product") {
    if (!(await TenantScope.productIds(c, merchantTenantId)).includes(itemId)) throw new FouladError("not_found", "Product not found")
    if (!(await activeModules(c, merchantTenantId)).has("commerce.physical")) throw new FouladError("forbidden", "The Physical products module is not active", { module: "commerce.physical" })
  } else {
    const [s] = await c.resolve(BOOKING_MODULE).listBookingServices({ id: itemId, tenant_id: merchantTenantId }, { take: 1 })
    if (!s) throw new FouladError("not_found", "Service not found")
    if (!(await activeModules(c, merchantTenantId)).has("reservations")) throw new FouladError("forbidden", "The reservations module is not active", { module: "reservations" })
  }
}

export async function submitListing(c: C, actor: Actor, merchantTenantId: string, participationId: string, kind: "product" | "service", itemId: string) {
  if (!actor.platformAdmin && !(hasRole(actor, merchantTenantId, "manager") && !vendorScopeIn(actor, merchantTenantId))) throw new FouladError("tenant_forbidden", "Managers or owners only")
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [p] = await svc.listMarketplaceParticipations({ id: participationId, merchant_tenant_id: merchantTenantId }, { take: 1 })
  if (!p || p.status !== "approved") throw new FouladError("conflict", "The business is not an approved participant of this marketplace")
  await assertOwnedItem(c, merchantTenantId, kind, itemId)
  const [existing] = await svc.listMarketplaceListings({ participation_id: p.id, kind, item_id: itemId }, { take: 1 })
  if (existing && ["pending_review", "published"].includes(existing.status)) return existing
  return existing
    ? svc.updateMarketplaceListings({ id: existing.id, status: "pending_review", note: null, decided_by: null, decided_at: null })
    : svc.createMarketplaceListings({ participation_id: p.id, marketplace_tenant_id: p.marketplace_tenant_id, merchant_tenant_id: merchantTenantId, kind, item_id: itemId, status: "pending_review" })
}

async function assignVendor(c: C, productId: string, vendorId: string) {
  const current = await vendorOfProduct(c, productId)
  if (current && current !== vendorId) throw new FouladError("conflict", "Product already belongs to another marketplace vendor")
  if (!current) await c.resolve(ContainerRegistrationKeys.LINK).create({ [MARKETPLACE_MODULE]: { foulad_vendor_id: vendorId }, [Modules.PRODUCT]: { product_id: productId } })
}

async function publishEffects(c: C, l: any, vendorId: string) {
  if (l.kind === "product") {
    await assignVendor(c, l.item_id, vendorId)
    await linkProductsToSalesChannelWorkflow(c).run({ input: { id: await storefrontChannelOf(c, l.marketplace_tenant_id), add: [l.item_id] } })
  }
  // Services: discovery reads published listings; availability stays the business's own (no copy).
}

async function unpublishEffects(c: C, l: any) {
  if (l.kind === "product") {
    await linkProductsToSalesChannelWorkflow(c).run({ input: { id: await storefrontChannelOf(c, l.marketplace_tenant_id), remove: [l.item_id] } })
  }
}

export async function moderateListing(c: C, actor: Actor, listingId: string, d: { approve: boolean; note?: string }) {
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [l] = await svc.listMarketplaceListings({ id: listingId }, { take: 1 })
  if (!l) throw new FouladError("not_found", "Listing not found")
  if (!isOperator(actor, l.marketplace_tenant_id)) throw new FouladError("tenant_forbidden", "Only the marketplace operator can moderate")
  if (l.status !== "pending_review") throw new FouladError("conflict", `Listing is ${l.status}`)
  const [p] = await svc.listMarketplaceParticipations({ id: l.participation_id }, { take: 1 })
  if (p?.status !== "approved") throw new FouladError("conflict", "Participation is not approved")
  if (d.approve) await publishEffects(c, l, p.vendor_id)
  return svc.updateMarketplaceListings({ id: l.id, status: d.approve ? "published" : "rejected", note: d.note ?? null, decided_by: `${actor.type}:${actor.id}`, decided_at: new Date() })
}

export async function unpublishListing(c: C, actor: Actor, listingId: string) {
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [l] = await svc.listMarketplaceListings({ id: listingId }, { take: 1 })
  if (!l) throw new FouladError("not_found", "Listing not found")
  if (!isOperator(actor, l.marketplace_tenant_id) && !(actor.platformAdmin || (hasRole(actor, l.merchant_tenant_id, "manager") && !vendorScopeIn(actor, l.merchant_tenant_id)))) throw new FouladError("tenant_forbidden", "Not allowed")
  if (l.status === "published") await unpublishEffects(c, l)
  // Recorded so automatic listing can tell an operator's or merchant's decision from a side effect.
  return svc.updateMarketplaceListings({ id: l.id, status: "unpublished", decided_by: `${actor.type}:${actor.id}`, decided_at: new Date() })
}

/* ---------------- Automatic listing of an approved merchant's published products ---------------- */

const AUTO_LISTING = "system:auto_listing"
const SYSTEM_PARTICIPATION = "system:participation"

/**
 * An unpublished listing may be relisted automatically only when the system unpublished it (the product stopped being
 * published, or the participation ended). Rejections and unpublishes decided by a person always win.
 */
function relistable(l: any) {
  if (!l) return true
  if (l.status === "published") return false
  if (l.status === "pending_review") return true
  return l.status === "unpublished" && (l.decided_by === AUTO_LISTING || l.decided_by === SYSTEM_PARTICIPATION)
}

async function autoListProducts(c: C, p: any, productIds: string[]) {
  if (!productIds.length || p.status !== "approved" || !p.vendor_id) return { listed: [] as string[], skipped: [] as string[] }
  if (!(await activeModules(c, p.merchant_tenant_id)).has("commerce.physical")) return { listed: [], skipped: productIds }
  const svc = c.resolve(MARKETPLACE_MODULE)
  const existing = new Map<string, any>()
  for (let i = 0; i < productIds.length; i += 500) {
    for (const l of await svc.listMarketplaceListings({ participation_id: p.id, kind: "product", item_id: productIds.slice(i, i + 500) }, { take: 500 })) existing.set(l.item_id, l)
  }
  const todo = productIds.filter((id) => relistable(existing.get(id)))
  const listed: string[] = []
  for (const id of todo) {
    try {
      await assignVendor(c, id, p.vendor_id)
      listed.push(id)
    } catch (e: any) {
      c.resolve("logger")?.warn?.(`marketplace auto-listing skipped ${id}: ${e?.message ?? e}`)
    }
  }
  if (listed.length) {
    await linkProductsToSalesChannelWorkflow(c).run({ input: { id: await storefrontChannelOf(c, p.marketplace_tenant_id), add: listed } })
    const decided = { status: "published", note: null, decided_by: AUTO_LISTING, decided_at: new Date() }
    const updates = listed.filter((id) => existing.has(id)).map((id) => ({ id: existing.get(id).id, ...decided }))
    const creates = listed.filter((id) => !existing.has(id)).map((id) => ({ participation_id: p.id, marketplace_tenant_id: p.marketplace_tenant_id, merchant_tenant_id: p.merchant_tenant_id, kind: "product", item_id: id, ...decided }))
    if (updates.length) await svc.updateMarketplaceListings(updates)
    if (creates.length) await svc.createMarketplaceListings(creates)
  }
  return { listed, skipped: productIds.filter((id) => !listed.includes(id)) }
}

/** Lists every published product of an approved participant in the marketplace (idempotent; services stay manual). */
export async function autoListMerchantProducts(c: C, participation: any) {
  const ids = await TenantScope.productIds(c, participation.merchant_tenant_id)
  const published: string[] = []
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await query.graph({ entity: "product", fields: ["id"], filters: { id: ids.slice(i, i + 500), status: "published" } })
    published.push(...(data as any[]).map((r) => r.id))
  }
  return autoListProducts(c, participation, published)
}

/**
 * Keeps the marketplace in step with one product: a published product of an approved participant is listed; a product
 * that is no longer published (or was deleted) is unpublished from the marketplace. Cheap when the business takes no part.
 */
export async function reconcileProductListing(c: C, productId: string, tenantHint?: string | null) {
  const svc = c.resolve(MARKETPLACE_MODULE)
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: "product", fields: ["id", "status"], filters: { id: productId } })
  const product = (data as any[])[0]
  if (!product || product.status !== "published") {
    const live = await svc.listMarketplaceListings({ kind: "product", item_id: productId, status: "published" }, { take: 50 })
    for (const l of live) {
      try {
        await unpublishEffects(c, l)
      } catch (e: any) {
        if (product) throw e // a deleted product may no longer be in the channel
      }
    }
    if (live.length) await svc.updateMarketplaceListings(live.map((l: any) => ({ id: l.id, status: "unpublished", note: "product_not_published", decided_by: AUTO_LISTING, decided_at: new Date() })))
    return
  }
  const tenantId = tenantHint ?? (await TenantScope.tenantOfProduct(c, productId))
  if (!tenantId) return
  const participations = await svc.listMarketplaceParticipations({ merchant_tenant_id: tenantId, status: "approved" }, { take: 50 })
  for (const p of participations) await autoListProducts(c, p, [productId])
}

/** Services published to a marketplace (for the marketplace's public booking endpoints). */
export async function publishedServices(c: C, marketplaceTenantId: string) {
  const rows = await c.resolve(MARKETPLACE_MODULE).listMarketplaceListings({ marketplace_tenant_id: marketplaceTenantId, kind: "service", status: "published" }, { take: 5000 })
  return rows.map((l: any) => ({ service_id: l.item_id, merchant_tenant_id: l.merchant_tenant_id }))
}

/** Merchant view: sales by channel (own website and devices vs marketplace shares vs bookings). Decimal strings. */
export async function salesByChannel(c: C, merchantTenantId: string, from: Date, to: Date) {
  const knex = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const own = (await knex.raw(
    `select sc.id as sales_channel_id, sc.name, o.currency_code, count(*)::int as orders,
            sum(coalesce((s.totals->'raw_current_order_total'->>'value')::numeric, 0))::text as gross
       from "order" o
       join (select distinct on (order_id) order_id, totals from order_summary where deleted_at is null order by order_id, version desc) s on s.order_id = o.id
       join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null and l.foulad_tenant_id = ?
       join sales_channel sc on sc.id = o.sales_channel_id
      where o.deleted_at is null and o.is_draft_order = false and o.status <> 'canceled' and o.created_at >= ? and o.created_at < ?
      group by 1, 2, 3`, [merchantTenantId, from, to])).rows
  const marketplace = (await knex.raw(
    `select p.marketplace_tenant_id, t.name as marketplace, v.currency_code, count(*)::int as order_shares,
            sum((v.raw_subtotal->>'value')::numeric)::text as sales, sum((v.raw_commission->>'value')::numeric)::text as commission,
            sum((v.raw_payout->>'value')::numeric)::text as payable_to_you
       from foulad_vendor_order v
       join foulad_marketplace_participation p on p.vendor_id = v.vendor_id and p.merchant_tenant_id = ? and p.deleted_at is null
       join foulad_tenant t on t.id = p.marketplace_tenant_id
      where v.deleted_at is null and v.status <> 'canceled' and v.created_at >= ? and v.created_at < ?
      group by 1, 2, 3`, [merchantTenantId, from, to])).rows
  const bookings = (await knex.raw(
    `select channel, currency_code, count(*)::int as bookings, coalesce(sum(price) filter (where status = 'completed'), 0)::text as completed_value
       from foulad_booking where tenant_id = ? and deleted_at is null and status not in ('expired','rescheduled') and starts_at >= ? and starts_at < ?
      group by 1, 2`, [merchantTenantId, from, to])).rows
  return { period: { from: from.toISOString(), to: to.toISOString() }, own_channels: own, marketplaces: marketplace, bookings_by_channel: bookings, note: "Marketplace payouts are reported, not transferred." }
}

/**
 * Test and real businesses never share a marketplace. Before a business is marked a test business, every open
 * participation (pending, approved, suspended) with a real counterparty must be ended first, so its products and
 * orders never stay listed in a real marketplace (and real vendors never stay in a test one).
 */
export async function assertNoRealParticipations(c: C, tenantId: string) {
  const svc = c.resolve(MARKETPLACE_MODULE)
  const open = ["pending", "approved", "suspended"]
  const rows = [
    ...(await svc.listMarketplaceParticipations({ merchant_tenant_id: tenantId, status: open }, { take: 1000 })),
    ...(await svc.listMarketplaceParticipations({ marketplace_tenant_id: tenantId, status: open }, { take: 1000 })),
  ]
  const others = [...new Set(rows.map((p: any) => (p.merchant_tenant_id === tenantId ? p.marketplace_tenant_id : p.merchant_tenant_id)))]
  if (!others.length) return
  const tenants = await c.resolve(TENANT_MODULE).listTenants({ id: others }, { take: others.length })
  const real = tenants.filter((t: any) => !isTestBusiness(t))
  if (real.length) throw new FouladError("conflict", "End this business's marketplace participations with real businesses before marking it a test business", { reason: "test_business_mismatch", real_counterparties: real.map((t: any) => t.handle) })
}

/**
 * READ-ONLY audit: open participations (pending, approved, suspended) that mix test and real businesses, i.e. a test
 * business (qa- handle or test_business flag) in a real marketplace, or a real business in a test marketplace.
 * These existed if a business was marked test after joining, before the checks above. Changes nothing; reports
 * ids, handles and statuses only.
 */
export async function mixedParticipations(c: C) {
  const rows = await c.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ status: ["pending", "approved", "suspended"] }, { take: 10000 })
  const ids = [...new Set(rows.flatMap((p: any) => [p.marketplace_tenant_id, p.merchant_tenant_id]))]
  const tenants = ids.length ? await c.resolve(TENANT_MODULE).listTenants({ id: ids }, { take: ids.length }) : []
  const byId = new Map<string, any>(tenants.map((t: any) => [t.id, t]))
  const mixed = rows
    .filter((p: any) => byId.has(p.merchant_tenant_id) && byId.has(p.marketplace_tenant_id) && isTestBusiness(byId.get(p.merchant_tenant_id)) !== isTestBusiness(byId.get(p.marketplace_tenant_id)))
    .map((p: any) => ({
      participation_id: p.id, status: p.status,
      merchant: byId.get(p.merchant_tenant_id).handle, merchant_is_test: isTestBusiness(byId.get(p.merchant_tenant_id)),
      marketplace: byId.get(p.marketplace_tenant_id).handle, marketplace_is_test: isTestBusiness(byId.get(p.marketplace_tenant_id)),
    }))
  return { checked: rows.length, mixed }
}

/**
 * Business-context check for routes that take a participation or listing id under /businesses/{tenant}: the object
 * must belong to that business (as marketplace or merchant), otherwise 404. A person who manages two businesses can
 * never act on one business's object through the other's URL (tenant isolation, P0 2026-12-05).
 */
export async function assertParticipationIn(c: C, participationId: string, tenantId: string, side: "marketplace" | "merchant") {
  const [p] = await c.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ id: participationId, [side === "marketplace" ? "marketplace_tenant_id" : "merchant_tenant_id"]: tenantId }, { take: 1 })
  if (!p) throw new FouladError("not_found", "Participation not found")
  return p
}

export async function assertListingIn(c: C, listingId: string, tenantId: string, side?: "marketplace" | "merchant") {
  const [l] = await c.resolve(MARKETPLACE_MODULE).listMarketplaceListings({ id: listingId }, { take: 1 })
  const ok = l && ((side !== "merchant" && l.marketplace_tenant_id === tenantId) || (side !== "marketplace" && l.merchant_tenant_id === tenantId))
  if (!ok) throw new FouladError("not_found", "Listing not found")
  return l
}
