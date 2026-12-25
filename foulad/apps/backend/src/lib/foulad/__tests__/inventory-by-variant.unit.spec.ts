import { inventoryByVariant } from "../inventory-by-variant"

const row = (variant_id: string, location_id: string, stocked: number, reserved = 0) => ({ product_id: "p", product: "P", variant_id, variant: "V", sku: null, inventory_item_id: `ii_${variant_id}`, location_id, stocked_quantity: stocked, reserved_quantity: reserved, available_quantity: stocked - reserved })

describe("inventoryByVariant", () => {
  it("sums each variant across its stock locations and keeps the per-location rows", () => {
    const v = inventoryByVariant([row("a", "l1", 0), row("a", "l2", 7, 2), row("b", "l1", 0), row("b", "l2", 0)])
    expect(v).toHaveLength(2)
    expect(v[0]).toMatchObject({ variant_id: "a", stocked_quantity: 7, reserved_quantity: 2, available_quantity: 5 })
    expect(v[0].locations.map((l: any) => l.location_id)).toEqual(["l1", "l2"])
    expect(v[1]).toMatchObject({ variant_id: "b", available_quantity: 0 })
  })

  it("counts a variant out of stock only when every location together has none (the foulad-store case)", () => {
    const rows = [row("a", "l1", 3), row("a", "l2", 0), row("b", "l1", 0), row("b", "l2", 0)]
    expect(rows.filter((r) => r.available_quantity <= 0)).toHaveLength(3) // the old per-row count
    expect(inventoryByVariant(rows).filter((v) => v.available_quantity <= 0)).toHaveLength(1)
  })
})

import { briefingLowStock } from "../inventory-by-variant"

describe("briefingLowStock (daily briefing)", () => {
  it("lists a multi-location variant once, with the summed quantity and a labelled per-location breakdown", () => {
    const rows = [row("a", "l1", 1), row("a", "l2", 2), row("a", "l3", 0), row("b", "l1", 9)]
    const r = briefingLowStock(rows, 5)
    expect(r.count).toBe(1)
    expect(r.items).toHaveLength(1)
    expect(r.items[0]).toMatchObject({ variant_id: "a", available: 3 })
    expect(r.items[0].available_by_location).toHaveLength(3)
  })

  it("does not list a variant that is low in one location but above the threshold in total", () => {
    expect(briefingLowStock([row("a", "l1", 0), row("a", "l2", 8)], 5).items).toEqual([])
  })

  it("omits the breakdown for a single-location variant, sorts lowest first and caps the list while counting all", () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`v${i}`, "l1", i % 6))
    const r = briefingLowStock(rows, 5, 10)
    expect(r.count).toBe(12)
    expect(r.items).toHaveLength(10)
    expect(r.items[0].available).toBe(0)
    expect(r.items[0]).not.toHaveProperty("available_by_location")
    expect(new Set(r.items.map((i: any) => i.variant_id)).size).toBe(10)
  })
})
