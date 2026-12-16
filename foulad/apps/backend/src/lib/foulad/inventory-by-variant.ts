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
