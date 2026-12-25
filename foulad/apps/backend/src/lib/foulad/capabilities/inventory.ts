import crypto from "node:crypto"
import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createInventoryLevelsWorkflow, updateInventoryLevelsWorkflow } from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { TenantScope, scopedProductIds, assertScopedProduct } from "../scope"
import { FouladError } from "../errors"
import { locationReadiness } from "../address/core"
import { schemaFor } from "../address/schema"
import { inventoryEmitterEnabled, movementActor, recordAdjustment, safely } from "../erp/inventory-movement"
import { BULK_MAX_ROWS, EXPORT_COLUMNS, MAX_STOCK, applyBulkSet, withInventoryItemLocks, planBulkSet, publicPlan, tenantLocations, toInventoryCsv } from "../inventory-bulk"

export async function tenantInventory(ctx: any, opts: { product_id?: string; low_stock_threshold?: number } = {}) {
  const c = ctx.container
  const [productIds, locIds] = await Promise.all([scopedProductIds(ctx), TenantScope.stockLocationIds(c, ctx.tenantId)])
  const ids = opts.product_id ? productIds.filter((p) => p === opts.product_id) : productIds
  if (!ids.length) return []
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "variant",
    fields: ["id", "title", "sku", "product_id", "product.title", "inventory_items.inventory_item_id", "inventory_items.inventory.location_levels.location_id", "inventory_items.inventory.location_levels.stocked_quantity", "inventory_items.inventory.location_levels.reserved_quantity"],
    filters: { product_id: ids },
  })
  const rows: any[] = []
  for (const v of data) {
    for (const ii of v.inventory_items ?? []) {
      for (const lvl of ii.inventory?.location_levels ?? []) {
        if (!locIds.includes(lvl.location_id)) continue // never show other tenants' locations
        const stocked = Number(lvl.stocked_quantity), reserved = Number(lvl.reserved_quantity)
        rows.push({ product_id: v.product_id, product: v.product?.title, variant_id: v.id, variant: v.title, sku: v.sku, inventory_item_id: ii.inventory_item_id, location_id: lvl.location_id, stocked_quantity: stocked, reserved_quantity: reserved, available_quantity: stocked - reserved })
      }
    }
  }
  return opts.low_stock_threshold !== undefined ? rows.filter((r) => r.available_quantity <= opts.low_stock_threshold!) : rows
}

defineCapability({
  name: "inventory.levels.list",
  vendorAware: true,
  title: "Query inventory levels",
  description: "Lists stocked, reserved and available quantities per variant and stock location for the selected business. Optionally filter by product or a low-stock threshold.",
  action: "read",
  scope: "inventory:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ product_id: z.string().optional(), low_stock_threshold: z.number().int().min(0).optional() }).strict(),
  handler: async (ctx, input) => tenantInventory(ctx, input),
})

defineCapability({
  name: "inventory.stock_locations.list",
  returnsUntrustedContent: true,
  vendorAware: true,
  title: "List stock locations",
  description: "Lists the selected business's stock locations (warehouses, shops, vending machines). Each branch includes its saved structured address (sedra_address, as set with locations.address.set, or null) with address_ready and address_missing.",
  action: "read",
  scope: "inventory:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const ids = await TenantScope.stockLocationIds(ctx.container, ctx.tenantId!)
    if (!ids.length) return []
    const locs = await ctx.container.resolve(Modules.STOCK_LOCATION).listStockLocations({ id: ids }, { relations: ["address"] })
    // Additive (Sedra Apple branch editor): the branch's saved structured address and whether it is complete.
    // Business-owned data, so AI callers see it too.
    return Promise.all(locs.map(async (l: any) => {
      const sa = l.metadata?.sedra_address?.v === 1 ? l.metadata.sedra_address : null
      const r = sa ? locationReadiness(await schemaFor(ctx.container, sa.country_code), sa) : { address_ready: false, address_missing: null }
      return { id: l.id, name: l.name, city: l.address?.city ?? null, country_code: l.address?.country_code ?? null, kind: l.metadata?.kind ?? "warehouse", sedra_address: sa, ...r }
    }))
  },
})

defineCapability({
  name: "inventory.levels.set",
  vendorAware: true,
  title: "Set stock quantity",
  description: "Sets the stocked quantity of a variant at one of the business's stock locations (absolute value, or a relative adjustment with `adjust_by`). Supports dry_run.",
  action: "write",
  scope: "inventory:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    variant_id: z.string(),
    location_id: z.string(),
    stocked_quantity: z.number().int().min(0).max(1_000_000).optional(),
    adjust_by: z.number().int().min(-1_000_000).max(1_000_000).optional(),
    note: z.string().max(500).optional(),
  }).strict().refine((v) => (v.stocked_quantity === undefined) !== (v.adjust_by === undefined), "Provide exactly one of stocked_quantity or adjust_by"),
  preview: async (ctx, input) => {
    await TenantScope.assertStockLocation(ctx.container, ctx.tenantId!, input.location_id)
    const rows = (await tenantInventory(ctx)).filter((r) => r.variant_id === input.variant_id && r.location_id === input.location_id)
    const current = rows[0]?.stocked_quantity ?? 0
    return { variant_id: input.variant_id, location_id: input.location_id, current, new: input.stocked_quantity ?? current + (input.adjust_by ?? 0) }
  },
  handler: async (ctx, input) => {
    const c = ctx.container
    await TenantScope.assertStockLocation(c, ctx.tenantId!, input.location_id)
    const query = c.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({ entity: "variant", fields: ["id", "sku", "product_id", "inventory_items.inventory_item_id"], filters: { id: input.variant_id } })
    const v = data[0]
    if (!v) throw new FouladError("not_found", "Variant not found in this business")
    await assertScopedProduct(ctx, v.product_id)
    const itemId = v.inventory_items?.[0]?.inventory_item_id
    if (!itemId) throw new FouladError("conflict", "Variant does not manage inventory")
    const inv = c.resolve(Modules.INVENTORY)
    const write = async () => {
      const [lvl] = await inv.listInventoryLevels({ inventory_item_id: itemId, location_id: input.location_id }, { take: 1 })
      const current = lvl ? Number(lvl.stocked_quantity) : 0
      const target = input.stocked_quantity ?? current + (input.adjust_by ?? 0)
      if (target < 0) throw new FouladError("invalid_input", `Adjustment would make stock negative (current ${current})`)
      if (lvl) await updateInventoryLevelsWorkflow(c).run({ input: { updates: [{ inventory_item_id: itemId, location_id: input.location_id, stocked_quantity: target }] } })
      else await createInventoryLevelsWorkflow(c).run({ input: { inventory_levels: [{ inventory_item_id: itemId, location_id: input.location_id, stocked_quantity: target }] } })
      // Inventory movement ledger (SEDRA_ERP_INVENTORY_EMITTER, default off): recorded under the same inventory-item lock as the write; never fails the change.
      await safely(c, "inventory.levels.set", () => recordAdjustment(c, { tenantId: ctx.tenantId!, variantId: input.variant_id, sku: v.sku ?? null, inventoryItemId: itemId, locationId: input.location_id, before: current, after: target, key: ctx.idempotencyKey ?? `set:${crypto.randomUUID()}`, actor: movementActor(ctx.actor), note: input.note }))
      return { variant_id: input.variant_id, location_id: input.location_id, previous: current, stocked_quantity: target }
    }
    // Flag off: exactly the previous code path (no lock, no extra reads).
    return inventoryEmitterEnabled() ? withInventoryItemLocks(c, [itemId], write) : write()
  },
})

const bulkRow = z.object({
  variant_id: z.string().min(1).max(100).optional(),
  sku: z.string().min(1).max(64).optional(),
  location_id: z.string().min(1).max(100).optional(),
  location_code: z.string().min(1).max(200).optional(),
  stocked_quantity: z.number().int().min(0).max(MAX_STOCK).optional(),
  adjust_by: z.number().int().min(-MAX_STOCK).max(MAX_STOCK).optional(),
}).strict()
  .refine((r) => !!(r.variant_id || r.sku), "Provide variant_id or sku")
  .refine((r) => (r.stocked_quantity === undefined) !== (r.adjust_by === undefined), "Provide exactly one of stocked_quantity or adjust_by")

defineCapability({
  name: "inventory.levels.bulk_set",
  vendorAware: true,
  title: "Set stock for many variants",
  description: `Sets stock for up to ${BULK_MAX_ROWS} variants in one batch. Each row names a variant by variant_id or sku and gives an absolute stocked_quantity or a relative adjust_by, at location_id (or location_code: a location's code or exact name) or else the business's default stock location (or default_location_id). Stock never goes below zero or below the quantity reserved for orders. All or nothing: if any row is invalid nothing changes and every row's problem is reported. dry_run returns a per-row preview (before, after, errors).`,
  action: "write",
  scope: "inventory:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    rows: z.array(bulkRow).min(1).max(BULK_MAX_ROWS),
    default_location_id: z.string().min(1).max(100).optional(),
    note: z.string().max(500).optional(),
  }).strict(),
  preview: async (ctx, input) => ({ dry_run: true, ...publicPlan(await planBulkSet(ctx, input)) }),
  handler: async (ctx, input) => applyBulkSet(ctx, input),
})

defineCapability({
  name: "inventory.levels.export",
  vendorAware: true,
  title: "Export stock levels as CSV",
  description: "Returns the business's stock levels as CSV text (sku, variant_id, product, variant, location, location_name, quantity, reserved, available) for editing in a spreadsheet and importing again (edit quantity, or add an adjust column). Optionally filter by product or stock location.",
  action: "read",
  scope: "inventory:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ product_id: z.string().max(100).optional(), location_id: z.string().max(100).optional() }).strict(),
  handler: async (ctx, input) => {
    const locs = await tenantLocations(ctx.container, ctx.tenantId!)
    if (input.location_id && !locs.some((l) => l.id === input.location_id)) throw new FouladError("not_found", `Stock location ${input.location_id} not found in this business`)
    const names = new Map(locs.map((l) => [l.id, l.name]))
    const rows = (await tenantInventory(ctx, { product_id: input.product_id }))
      .filter((r) => !input.location_id || r.location_id === input.location_id)
      .sort((a, b) => String(a.product ?? "").localeCompare(String(b.product ?? "")) || String(a.sku ?? "").localeCompare(String(b.sku ?? "")) || a.location_id.localeCompare(b.location_id))
    const csv = toInventoryCsv(rows.map((r) => ({ ...r, location_name: names.get(r.location_id) ?? null })))
    return {
      filename: `sedra-inventory-${new Date().toISOString().slice(0, 10)}.csv`,
      content_type: "text/csv; charset=utf-8",
      columns: [...EXPORT_COLUMNS],
      row_count: rows.length,
      max_import_rows: BULK_MAX_ROWS,
      default_location_id: locs.find((l) => l.is_default)?.id ?? null,
      csv,
    }
  },
})
