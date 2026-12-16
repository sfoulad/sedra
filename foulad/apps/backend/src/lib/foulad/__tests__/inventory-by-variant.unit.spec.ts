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
