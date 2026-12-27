import { boundedPages } from "./currency-totals"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import TenantProductLink from "../../links/tenant-product"
import TenantSalesChannelLink from "../../links/tenant-sales-channel"
import TenantStockLocationLink from "../../links/tenant-stock-location"
import TenantCustomerLink from "../../links/tenant-customer"
import TenantApiKeyLink from "../../links/tenant-api-key"
import TenantPromotionLink from "../../links/tenant-promotion"
import { FouladError } from "./errors"

type Container = any

async function linkIds(container: Container, link: any, filters: Record<string, any>, field: string) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: link.entryPoint, fields: [field, "foulad_tenant_id"], filters })
  return data as any[]
}

/**
 * Resolves the Medusa resources a tenant owns. Every tenant-scoped read or
 * write goes through these helpers, so isolation is enforced in one place.
 */
export const TenantScope = {
  async salesChannelIds(c: Container, tenantId: string): Promise<string[]> {
    return (await linkIds(c, TenantSalesChannelLink, { foulad_tenant_id: tenantId }, "sales_channel_id")).map((r) => r.sales_channel_id)
  },
  async stockLocationIds(c: Container, tenantId: string): Promise<string[]> {
    return (await linkIds(c, TenantStockLocationLink, { foulad_tenant_id: tenantId }, "stock_location_id")).map((r) => r.stock_location_id)
  },
  async productIds(c: Container, tenantId: string): Promise<string[]> {
    return (await linkIds(c, TenantProductLink, { foulad_tenant_id: tenantId }, "product_id")).map((r) => r.product_id)
  },
  async customerIds(c: Container, tenantId: string): Promise<string[]> {
    return (await linkIds(c, TenantCustomerLink, { foulad_tenant_id: tenantId }, "customer_id")).map((r) => r.customer_id)
  },
  /**
   * Whether the customer is linked to the tenant. Filters the link on both ids instead of loading every
   * customer of the tenant, so the cost does not grow with the size of the customer base.
   */
  async hasCustomer(c: Container, tenantId: string, customerId: string): Promise<boolean> {
    if (!tenantId || !customerId) return false
    const rows = await linkIds(c, TenantCustomerLink, { foulad_tenant_id: tenantId, customer_id: customerId }, "customer_id")
    return rows.some((r) => r.foulad_tenant_id === tenantId && r.customer_id === customerId)
  },
  /** Every business a customer is linked to (an account used at several businesses has several). */
  async tenantsOfCustomer(c: Container, customerId: string): Promise<string[]> {
    return (await linkIds(c, TenantCustomerLink, { customer_id: customerId }, "customer_id")).filter((r) => r.customer_id === customerId).map((r) => r.foulad_tenant_id)
  },
  async promotionIds(c: Container, tenantId: string): Promise<string[]> {
    return (await linkIds(c, TenantPromotionLink, { foulad_tenant_id: tenantId }, "promotion_id")).map((r) => r.promotion_id)
  },
  async publishableKeyIds(c: Container, tenantId: string): Promise<string[]> {
    return (await linkIds(c, TenantApiKeyLink, { foulad_tenant_id: tenantId }, "api_key_id")).map((r) => r.api_key_id)
  },
  async tenantOfProduct(c: Container, productId: string): Promise<string | null> {
    const rows = await linkIds(c, TenantProductLink, { product_id: productId }, "product_id")
    return rows[0]?.foulad_tenant_id ?? null
  },
  async tenantOfSalesChannel(c: Container, scId: string): Promise<string | null> {
    const rows = await linkIds(c, TenantSalesChannelLink, { sales_channel_id: scId }, "sales_channel_id")
    return rows[0]?.foulad_tenant_id ?? null
  },
  async tenantOfApiKey(c: Container, keyId: string): Promise<string | null> {
    const rows = await linkIds(c, TenantApiKeyLink, { api_key_id: keyId }, "api_key_id")
    return rows[0]?.foulad_tenant_id ?? null
  },

  /** Throws not_found (never "forbidden") so other tenants' IDs are not confirmed to exist. */
  async assertProduct(c: Container, tenantId: string, productId: string) {
    if ((await this.tenantOfProduct(c, productId)) !== tenantId) {
      throw new FouladError("not_found", `Product ${productId} not found in this business`)
    }
  },
  async assertStockLocation(c: Container, tenantId: string, locationId: string) {
    if (!(await this.stockLocationIds(c, tenantId)).includes(locationId)) {
      throw new FouladError("not_found", `Stock location ${locationId} not found in this business`)
    }
  },
  async assertOrder(c: Container, tenantId: string, orderId: string) {
    const query = c.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({ entity: "order", fields: ["id", "sales_channel_id"], filters: { id: orderId } })
    const scs = await this.salesChannelIds(c, tenantId)
    if (!data[0] || !scs.includes(data[0].sales_channel_id)) {
      throw new FouladError("not_found", `Order ${orderId} not found in this business`)
    }
    return data[0]
  },
}

import TenantCategoryLink from "../../links/tenant-product-category"
export async function tenantCategoryIds(c: Container, tenantId: string): Promise<string[]> {
  return (await linkIds(c, TenantCategoryLink, { foulad_tenant_id: tenantId }, "product_category_id")).map((r) => r.product_category_id)
}

/* ---------------- Marketplace vendor scoping ---------------- */
import VendorProductLink from "../../links/vendor-product"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"

export async function vendorProductIds(c: Container, vendorId: string): Promise<string[]> {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: VendorProductLink.entryPoint, fields: ["product_id"], filters: { foulad_vendor_id: vendorId } })
  return (data as any[]).map((r) => r.product_id)
}

export async function vendorOfProduct(c: Container, productId: string): Promise<string | null> {
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: VendorProductLink.entryPoint, fields: ["foulad_vendor_id"], filters: { product_id: productId } })
  return (data as any[])[0]?.foulad_vendor_id ?? null
}

/** product_id -> vendor id for the given products, in one link query (products without a vendor are absent). */
export async function vendorsOfProducts(c: Container, productIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(productIds.filter(Boolean))]
  const out = new Map<string, string>()
  if (!ids.length) return out
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: VendorProductLink.entryPoint, fields: ["product_id", "foulad_vendor_id"], filters: { product_id: ids } })
  for (const r of data as any[]) {
    // First row wins, as in vendorOfProduct (a product has at most one vendor).
    if (r?.product_id && r.foulad_vendor_id && !out.has(r.product_id)) out.set(r.product_id, r.foulad_vendor_id)
  }
  return out
}

/** Products the caller may see: the tenant's, narrowed to the caller's vendor when it holds a vendor seat. */
export async function scopedProductIds(ctx: { container: Container; tenantId: string | null; vendorId?: string | null }) {
  const ids = await TenantScope.productIds(ctx.container, ctx.tenantId!)
  if (!ctx.vendorId) return ids
  const mine = new Set(await vendorProductIds(ctx.container, ctx.vendorId))
  return ids.filter((id) => mine.has(id))
}

export async function assertScopedProduct(ctx: { container: Container; tenantId: string | null; vendorId?: string | null }, productId: string) {
  await TenantScope.assertProduct(ctx.container, ctx.tenantId!, productId)
  if (ctx.vendorId && (await vendorOfProduct(ctx.container, productId)) !== ctx.vendorId) {
    throw new FouladError("not_found", `Product ${productId} not found in this business`)
  }
}

/** order_id -> vendor share, for the caller's vendor. Null when the caller is not vendor-scoped. */
export async function vendorOrderShares(ctx: { container: Container; tenantId: string | null; vendorId?: string | null }): Promise<(Map<string, any> & { truncated?: boolean }) | null> {
  if (!ctx.vendorId) return null
  const mk = ctx.container.resolve(MARKETPLACE_MODULE)
  // Bounded and de-duplicated (boundedPages): `truncated` is set on the map when the vendor has more shares than the cap.
  const { rows, truncated } = await boundedPages<any>((skip, take) => mk.listVendorOrders({ tenant_id: ctx.tenantId, vendor_id: ctx.vendorId }, { skip, take, order: { created_at: "DESC", id: "DESC" } }))
  return Object.assign(new Map<string, any>(rows.map((r: any) => [r.order_id, r])), { truncated })
}

export async function assertScopedOrder(ctx: { container: Container; tenantId: string | null; vendorId?: string | null }, orderId: string) {
  const o = await TenantScope.assertOrder(ctx.container, ctx.tenantId!, orderId)
  const shares = await vendorOrderShares(ctx)
  if (shares && !shares.has(orderId) && shares.truncated) {
    // The capped share map may not hold an older order: look the share up directly instead of failing closed on a gap.
    const mk = ctx.container.resolve(MARKETPLACE_MODULE)
    const [own] = await mk.listVendorOrders({ tenant_id: ctx.tenantId, vendor_id: ctx.vendorId, order_id: orderId }, { take: 1 })
    if (own) return o
  }
  if (shares && !shares.has(orderId)) throw new FouladError("not_found", `Order ${orderId} not found in this business`)
  return o
}
