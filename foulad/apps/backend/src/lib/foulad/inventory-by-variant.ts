/** One entry per variant: quantities summed across its stock locations, with the per-location rows kept. */
export function inventoryByVariant(rows: any[]) {
  const by = new Map<string, any>()
  for (const r of rows) {
    const v = by.get(r.variant_id) ?? { product_id: r.product_id, product: r.product, variant_id: r.variant_id, variant: r.variant, sku: r.sku, stocked_quantity: 0, reserved_quantity: 0, available_quantity: 0, locations: [] as any[] }
    v.stocked_quantity += r.stocked_quantity; v.reserved_quantity += r.reserved_quantity; v.available_quantity += r.available_quantity
    v.locations.push({ location_id: r.location_id, inventory_item_id: r.inventory_item_id, stocked_quantity: r.stocked_quantity, reserved_quantity: r.reserved_quantity, available_quantity: r.available_quantity })
    by.set(r.variant_id, v)
  }
  return [...by.values()]
}

/**
 * Daily-briefing low-stock list: one entry per variant (never one per stock location), judged on the quantity
 * summed across the business's locations, the same definition as reports.inventory and the business overview.
 * `available` is the variant total; `locations` (per-location available, labelled) is only present when the variant
 * is stocked in more than one location. Lowest stock first; ties keep their input order.
 */
export function briefingLowStock(rows: any[], threshold: number, limit = 10) {
  const low = inventoryByVariant(rows).filter((v) => v.available_quantity <= threshold)
  low.sort((a, b) => a.available_quantity - b.available_quantity)
  return {
    count: low.length,
    items: low.slice(0, limit).map((v) => ({
      product: v.product, variant: v.variant, sku: v.sku, variant_id: v.variant_id, available: v.available_quantity,
      ...(v.locations.length > 1 ? { available_by_location: v.locations.map((l: any) => ({ location_id: l.location_id, available: l.available_quantity })) } : {}),
    })),
  }
}
