import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { deleteProductCategoriesWorkflow, deleteProductsWorkflow, deletePromotionsWorkflow } from "@medusajs/medusa/core-flows"
import { TENANT_MODULE } from "../../modules/tenant"
import { DEVICE_MODULE } from "../../modules/device"
import { BOOKING_MODULE } from "../../modules/booking"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"
import { WEBSITE_MODULE } from "../../modules/website"
import { APP_ACCESS_MODULE } from "../../modules/app-access"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { BUSINESS_MODULE } from "../../modules/business"
import { TenantScope, tenantCategoryIds } from "./scope"
import TenantCustomerLink from "../../links/tenant-customer"
import { invalidateModuleGate } from "./business-modules"

/**
 * Removes demonstration and test data from ONE business so it can become a real merchant. Keeps the business
 * itself, its sales channel, stock locations, publishable key and region. Products, categories, promotions and
 * orders are soft-deleted (recoverable); customers are soft-deleted only when no other business uses them.
 * Memberships and API-client grants are removed so nobody keeps access by accident. dry_run reports counts.
 */
type C = any

/**
 * Refusals that protect a real business from the destructive conversion (run before even a dry run, so a mistaken call on a live
 * merchant is stopped, not previewed): the business must still be demonstration data, and must have no accounting ledger.
 * Returns the refusal reason or null. Pure.
 */
export function conversionRefusal(tenant: { settings?: any }, erpBusiness: unknown): "already_a_merchant" | "has_accounting_ledger" | null {
  if (tenant?.settings?.demo_data === false) return "already_a_merchant"
  if (erpBusiness) return "has_accounting_ledger"
  return null
}

const BOOKING_MODELS = ["BookingAllocations", "BookingEvents", "Bookings", "BookingExceptions", "BookingRules", "BookingServices", "BookingResources", "BookingStaffs", "BookingLocations"] as const

export async function purgeDemoData(c: C, tenantId: string, o: { dryRun: boolean }) {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const tenants = c.resolve(TENANT_MODULE)
  const [productIds, categoryIds, promotionIds, customerIds, scIds] = await Promise.all([
    TenantScope.productIds(c, tenantId),
    tenantCategoryIds(c, tenantId),
    TenantScope.promotionIds(c, tenantId),
    TenantScope.customerIds(c, tenantId),
    TenantScope.salesChannelIds(c, tenantId),
  ])
  const { data: orders } = scIds.length ? await query.graph({ entity: "order", fields: ["id"], filters: { sales_channel_id: scIds } }) : { data: [] }
  const orderIds = orders.map((x: any) => x.id)
  // Customers shared with another business are only unlinked, never deleted.
  const { data: custLinks } = customerIds.length ? await query.graph({ entity: (TenantCustomerLink as any).entryPoint, fields: ["customer_id", "foulad_tenant_id"], filters: { customer_id: customerIds } }) : { data: [] }
  const shared = new Set(custLinks.filter((l: any) => l.foulad_tenant_id !== tenantId).map((l: any) => l.customer_id))
  const ownCustomers = customerIds.filter((id) => !shared.has(id))

  const devices = await c.resolve(DEVICE_MODULE).listDevices({ tenant_id: tenantId }, { take: 1000 })
  const booking = c.resolve(BOOKING_MODULE)
  const bookingCounts: Record<string, number> = {}
  for (const m of BOOKING_MODELS) bookingCounts[m] = (await booking[`list${m}`]({ tenant_id: tenantId }, { take: 100000, select: ["id"] })).length
  const mk = c.resolve(MARKETPLACE_MODULE)
  const participations = await mk.listMarketplaceParticipations({ merchant_tenant_id: tenantId, status: { $in: ["pending", "approved", "suspended"] } }, { take: 1000 })
  const listings = await mk.listMarketplaceListings({ merchant_tenant_id: tenantId, status: { $in: ["pending_review", "published"] } }, { take: 10000 })
  const members = await tenants.listTenantMembers({ tenant_id: tenantId }, { take: 10000 })
  const invitations = await c.resolve(APP_ACCESS_MODULE).listInvitations({ tenant_id: tenantId, status: "pending" }, { take: 1000 })
  const accounts = await c.resolve(MERCHANT_PAYMENTS_MODULE).listMerchantPaymentAccounts({ tenant_id: tenantId, status: { $ne: "removed" } }, { take: 100 })
  const sites = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenantId }, { take: 1 })
  const domains = await c.resolve(WEBSITE_MODULE).listDomains({ tenant_id: tenantId, status: { $ne: "removed" } }, { take: 100 })

  const plan = {
    products: productIds.length, categories: categoryIds.length, promotions: promotionIds.length, orders: orderIds.length,
    customers_deleted: ownCustomers.length, customers_unlinked_only: customerIds.length - ownCustomers.length,
    devices: devices.length, bookings: bookingCounts, marketplace_participations: participations.length, marketplace_listings: listings.length,
    memberships: members.length, pending_invitations: invitations.length, payment_accounts: accounts.length, website: sites.length, domains: domains.length,
  }
  if (o.dryRun) return { dry_run: true, will_remove: plan }

  const link = c.resolve(ContainerRegistrationKeys.LINK)
  if (productIds.length) {
    // Reservations held by the (test) orders being removed would block product deletion: release them first.
    const { data: vars } = await query.graph({ entity: "variant", fields: ["inventory_items.inventory_item_id"], filters: { product_id: productIds } })
    const itemIds = vars.flatMap((v: any) => (v.inventory_items ?? []).map((i: any) => i.inventory_item_id)).filter(Boolean)
    if (itemIds.length) {
      const inventory = c.resolve(Modules.INVENTORY)
      const res = await inventory.listReservationItems({ inventory_item_id: itemIds }, { take: 100000, select: ["id"] })
      if (res.length) await inventory.deleteReservationItems(res.map((r: any) => r.id))
    }
    await deleteProductsWorkflow(c).run({ input: { ids: productIds } })
  }
  if (categoryIds.length) await deleteProductCategoriesWorkflow(c).run({ input: categoryIds })
  if (promotionIds.length) {
    const live = (await c.resolve(Modules.PROMOTION).listPromotions({ id: promotionIds }, { take: 10000, select: ["id"] })).map((p: any) => p.id)
    if (live.length) await deletePromotionsWorkflow(c).run({ input: { ids: live } })
    await link.dismiss(promotionIds.map((id) => ({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.PROMOTION]: { promotion_id: id } })))
  }
  if (orderIds.length) await c.resolve(Modules.ORDER).softDeleteOrders(orderIds)
  if (customerIds.length) await link.dismiss(customerIds.map((id) => ({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.CUSTOMER]: { customer_id: id } })))
  if (ownCustomers.length) await c.resolve(Modules.CUSTOMER).softDeleteCustomers(ownCustomers)
  if (devices.length) await c.resolve(DEVICE_MODULE).softDeleteDevices(devices.map((d: any) => d.id))
  for (const m of BOOKING_MODELS) {
    const ids = (await booking[`list${m}`]({ tenant_id: tenantId }, { take: 100000, select: ["id"] })).map((r: any) => r.id)
    if (ids.length) await booking[`softDelete${m}`](ids)
  }
  if (listings.length) await mk.updateMarketplaceListings(listings.map((l: any) => ({ id: l.id, status: "unpublished" })))
  if (participations.length) await mk.updateMarketplaceParticipations(participations.map((p: any) => ({ id: p.id, status: "withdrawn" })))
  if (members.length) await tenants.deleteTenantMembers(members.map((m: any) => m.id))
  if (invitations.length) await c.resolve(APP_ACCESS_MODULE).updateInvitations(invitations.map((i: any) => ({ id: i.id, status: "revoked" })))
  if (accounts.length) await c.resolve(MERCHANT_PAYMENTS_MODULE).updateMerchantPaymentAccounts(accounts.map((a: any) => ({ id: a.id, status: "removed", secret_box: null, secret_key_id: null, secret_fields: {}, enabled_at: null })))
  if (domains.length) await c.resolve(WEBSITE_MODULE).updateDomains(domains.map((d: any) => ({ id: d.id, status: "removed", is_primary: false })))
  if (sites.length) {
    const w = c.resolve(WEBSITE_MODULE)
    const versions = await w.listWebsiteVersions({ tenant_id: tenantId }, { take: 10000, select: ["id"] })
    if (versions.length) await w.softDeleteWebsiteVersions(versions.map((v: any) => v.id))
    await w.softDeleteWebsites(sites.map((s: any) => s.id))
  }
  // Only the products module stays on; everything else is opt-in again for the real business.
  const biz = c.resolve(BUSINESS_MODULE)
  const mods = await biz.listBusinessModules({ tenant_id: tenantId }, { take: 100 })
  const off = mods.filter((m: any) => m.module_id !== "commerce.physical" && m.status === "enabled")
  if (off.length) await biz.updateBusinessModules(off.map((m: any) => ({ id: m.id, status: "disabled", changed_by: "system:merchant-conversion" })))
  invalidateModuleGate(tenantId)
  return { dry_run: false, removed: plan }
}
