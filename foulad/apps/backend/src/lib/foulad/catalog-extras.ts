import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TenantScope } from "./scope"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"

type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
export const LOW_STOCK = 5

/** Available stock per variant at this business's own locations (stocked minus reserved). */
export async function variantStock(c: C, tenantId: string, variantIds: string[]) {
  const out = new Map<string, number>()
  if (!variantIds.length) return out
  const locs = await TenantScope.stockLocationIds(c, tenantId)
  if (!locs.length) return out
  const { rows } = await pg(c).raw(
    `select pvii.variant_id, floor(min(coalesce(lv.available, 0) / greatest(pvii.required_quantity, 1))) as qty
       from product_variant_inventory_item pvii
       left join lateral (select sum(il.stocked_quantity - il.reserved_quantity) as available from inventory_level il
                           where il.inventory_item_id = pvii.inventory_item_id and il.deleted_at is null and il.location_id = any(?)) lv on true
      where pvii.deleted_at is null and pvii.variant_id = any(?) group by pvii.variant_id`, [locs, variantIds])
  for (const r of rows) out.set(r.variant_id, Math.max(0, Number(r.qty ?? 0)))
  return out
}

/** Latest Sedra Marketplace (or other marketplace) listing status per product of this business. */
export async function listingStatus(c: C, tenantId: string, productIds: string[]) {
  const out = new Map<string, { status: string; marketplace_tenant_id: string; listing_id: string }>()
  if (!productIds.length) return out
  const rows = await c.resolve(MARKETPLACE_MODULE).listMarketplaceListings({ merchant_tenant_id: tenantId, kind: "product", item_id: productIds }, { take: 5000, order: { updated_at: "ASC" } })
  for (const l of rows) {
    const prev = out.get(l.item_id)
    // A published listing wins over older or other-marketplace states.
    if (!prev || prev.status !== "published" || l.status === "published") out.set(l.item_id, { status: l.status, marketplace_tenant_id: l.marketplace_tenant_id, listing_id: l.id })
  }
  return out
}

/**
 * The one stock-attention definition (business overview, reports.inventory summary, specialist summaries): per
 * VARIANT of a published product that tracks inventory, available quantity summed across this business's own
 * locations (assemblies by required quantity); out = 0, low = 1..LOW_STOCK.
 */
export async function stockAttention(c: C, tenantId: string, productIds: string[]) {
  const { data } = productIds.length ? await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product_variant", fields: ["id", "manage_inventory", "product.status"], filters: { product_id: productIds } }) : { data: [] }
  const live = (data as any[]).filter((v) => v.manage_inventory && v.product?.status === "published")
  const stock = await variantStock(c, tenantId, live.map((v) => v.id))
  const states = live.map((v) => stockState(true, stock.get(v.id)))
  return { basis: "variant" as const, variants_counted: live.length, out_of_stock: states.filter((s) => s === "out_of_stock").length, low_stock: states.filter((s) => s === "low_stock").length, low_stock_threshold: LOW_STOCK }
}

export function stockState(manage: boolean, qty: number | undefined) {
  if (!manage) return "not_tracked"
  const q = qty ?? 0
  return q <= 0 ? "out_of_stock" : q <= LOW_STOCK ? "low_stock" : "in_stock"
}
