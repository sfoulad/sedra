import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createAndLinkProductOptionsToProductWorkflow, createInventoryLevelsWorkflow, createProductVariantsWorkflow, deleteProductVariantsWorkflow, updateProductVariantsWorkflow } from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { TenantScope, assertScopedProduct } from "../scope"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { assertChangedCurrencyPrecision, assertCurrencyPrecision } from "../money-precision"
import { assertPriceUnchangedSinceRequest } from "../price-approval"
import { assertIdentifiersUnique, identifierShape, identifierShapeNullable, splitIdentifiers, withIdentifierLock } from "../variant-identifiers"

/**
 * Product variations (size, colour, …) for merchants. Options are { "Size": "M", "Color": "Red" }: every
 * variant of a product names a value for each of the product's options; new options and values are created on
 * the product as needed. Prices are in the business currency (major units).
 */
const money = z.number().nonnegative().max(1_000_000)
const Options = z.record(z.string().min(1).max(40), z.string().min(1).max(60)).refine((o) => Object.keys(o).length <= 3, "At most 3 options")

async function productWithOptions(c: any, productId: string) {
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["id", "options.id", "options.title", "options.values.id", "options.values.value", "variants.id", "variants.title"], filters: { id: productId } })
  return data[0] as any
}

async function variantOfTenant(ctx: any, variantId: string) {
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product_variant", fields: ["id", "product_id", "title", "manage_inventory", "metadata"], filters: { id: variantId } })
  const v = data[0] as any
  if (!v) throw new FouladError("not_found", "Variant not found in this business")
  await assertScopedProduct(ctx, v.product_id)
  return v
}

/** The variant's current price in the business currency (null when it has none). */
async function currentPrice(ctx: any, variantId: string, currency: string) {
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product_variant", fields: ["id", "prices.amount", "prices.currency_code"], filters: { id: variantId } })
  const p = ((data[0] as any)?.prices ?? []).find((x: any) => x.currency_code === currency)
  return p ? Number(p.amount) : null
}

/** Whether customers can see the product (published). Throws not_found for another business's product. */
async function productIsPublished(ctx: any, productId: string) {
  await assertScopedProduct(ctx, productId)
  const [p] = await ctx.container.resolve(Modules.PRODUCT).listProducts({ id: productId }, { select: ["id", "status"], take: 1 })
  return p?.status === "published"
}

/** Makes sure the product has these options and values (creating them), and returns the full option map for a new variant. */
async function resolveOptions(c: any, product: any, wanted: Record<string, string> | undefined, title: string) {
  const existing: any[] = product.options ?? []
  let opts = wanted
  if (!opts) {
    if (existing.length === 0) return undefined
    if (existing.length > 1) throw new FouladError("invalid_input", `This product has options ${existing.map((o) => o.title).join(", ")}: give a value for each`, { options: existing.map((o) => o.title) })
    opts = { [existing[0].title]: title }
  }
  const missing = existing.filter((o) => !(o.title in opts!))
  if (missing.length) throw new FouladError("invalid_input", `Give a value for: ${missing.map((o) => o.title).join(", ")}`, { options: existing.map((o) => o.title) })
  const add: any[] = []
  const update: any[] = []
  for (const [k, val] of Object.entries(opts)) {
    const o = existing.find((x) => x.title === k)
    if (!o) add.push({ title: k, values: [val] })
    else if (!(o.values ?? []).some((v: any) => v.value === val)) update.push({ product_option_id: o.id, add: [{ value: val }] })
  }
  if (add.length && (product.variants ?? []).length) throw new FouladError("invalid_input", `New option ${add.map((a) => a.title).join(", ")}: existing variants have no value for it. Use the product's options: ${existing.map((o) => o.title).join(", ") || "none"}`)
  if (add.length || update.length) await createAndLinkProductOptionsToProductWorkflow(c).run({ input: { product_id: product.id, ...(add.length ? { add } : {}), ...(update.length ? { update } : {}) } as any })
  return opts
}

defineCapability({
  name: "catalog.variants.create",
  vendorAware: true,
  title: "Add a product variation",
  description: "Adds a variant (for example size M, colour red) to a product of the selected business, with its price in the business currency, optional SKU and initial stock at the first location. On a published product, a variant added by an AI assistant or integration only creates an approval request for a manager or owner. Supports dry_run.",
  action: "write",
  scope: "catalog:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    product_id: z.string(),
    title: z.string().min(1).max(100),
    options: Options.optional().describe('e.g. {"Size":"M"}. Omit for single-option products (the title becomes the value)'),
    sku: z.string().max(64).optional(),
    price: money,
    manage_inventory: z.boolean().default(true),
    initial_stock: z.number().int().min(0).max(1_000_000).default(0),
    ...identifierShape,
  }).strict(),
  // A new variant of a published product is a new price customers see at once (create-then-swap, MCP-S-02 review).
  apiClientApproval: { reason: "new variants of a published product", when: (ctx, i) => productIsPublished(ctx, i.product_id) },
  preview: async (ctx, i) => {
    await assertScopedProduct(ctx, i.product_id)
    assertCurrencyPrecision(i.price, (await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)).default_currency_code, "price")
    await assertIdentifiersUnique(ctx.container, ctx.tenantId!, i, undefined, !!ctx.vendorId)
    return { will_create: { product_id: i.product_id, title: i.title, options: i.options ?? "from title", price: i.price, sku: i.sku ?? null } }
  },
  handler: (ctx, i) => withIdentifierLock(ctx.container, ctx.tenantId!, async () => {
    const c = ctx.container
    await assertScopedProduct(ctx, i.product_id)
    await assertIdentifiersUnique(c, ctx.tenantId!, i, undefined, !!ctx.vendorId)
    const { native, metadata } = splitIdentifiers(i)
    const product = await productWithOptions(c, i.product_id)
    if ((product.variants ?? []).length >= 100) throw new FouladError("invalid_input", "A product can have at most 100 variants")
    const options = await resolveOptions(c, product, i.options, i.title)
    const currency = (await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)).default_currency_code
    assertCurrencyPrecision(i.price, currency, "price")
    let created: any
    try {
      const { result } = await createProductVariantsWorkflow(c).run({ input: { product_variants: [{ product_id: i.product_id, title: i.title, sku: i.sku, manage_inventory: i.manage_inventory, ...native, ...(metadata ? { metadata } : {}), ...(options ? { options } : {}), prices: [{ amount: i.price, currency_code: currency }] }] } as any })
      created = (result as any[])[0]
    } catch (e: any) {
      throw new FouladError(/already exists/i.test(e?.message ?? "") ? "conflict" : "invalid_input", e?.message ?? "The variant could not be created")
    }
    if (i.manage_inventory) {
      const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product_variant", fields: ["id", "inventory_items.inventory_item_id"], filters: { id: created.id } })
      const item = (data[0] as any)?.inventory_items?.[0]?.inventory_item_id
      const locs = await TenantScope.stockLocationIds(c, ctx.tenantId!)
      if (item && locs.length) await createInventoryLevelsWorkflow(c).run({ input: { inventory_levels: locs.map((loc, n) => ({ inventory_item_id: item, location_id: loc, stocked_quantity: n === 0 ? i.initial_stock : 0 })) } })
    }
    const ids = { barcode: i.barcode ?? null, ean: i.ean ?? null, upc: i.upc ?? null, weight: i.weight ?? null, length: i.length ?? null, width: i.width ?? null, height: i.height ?? null, hs_code: i.hs_code ?? null, origin_country: i.origin_country ?? null }
    return { id: created.id, product_id: i.product_id, title: created.title, sku: created.sku ?? null, options: options ?? {}, price: i.price, currency_code: currency, ...ids }
  }),
})

defineCapability({
  name: "catalog.variants.update",
  vendorAware: true,
  title: "Update a product variation",
  description: "Changes a variant's title, SKU, barcode/EAN/UPC (unique within the business; null clears), weight in grams, length/width/height in centimetres, HS code, origin country, price (business currency) or whether stock is tracked. Stock levels are changed with inventory.levels.set. A price change by an AI assistant or integration only creates an approval request: nothing changes until a manager or owner approves it in the Sedra app. Other changes apply directly. Supports dry_run.",
  action: "write",
  scope: "catalog:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({ id: z.string(), title: z.string().min(1).max(100).optional(), sku: z.string().max(64).nullable().optional(), price: money.optional(), manage_inventory: z.boolean().optional(), ...identifierShapeNullable }).strict(),
  // The consent screen promises "price changes need your approval" (ai-authorization.ts SCOPE_INFO catalog:write).
  apiClientApproval: { reason: "price changes", when: (_ctx, i) => i.price !== undefined },
  preview: async (ctx, i) => {
    const v = await variantOfTenant(ctx, i.id)
    await assertIdentifiersUnique(ctx.container, ctx.tenantId!, i, i.id, !!ctx.vendorId)
    if (i.price === undefined) return { will_update: i }
    // A price change is shown to the approver with the current price (same shape as catalog.prices.bulk_update).
    const currency = (await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)).default_currency_code
    const old = await currentPrice(ctx, i.id, currency)
    assertChangedCurrencyPrecision(i.price, old, currency, "price") // an unchanged legacy price passes
    return { will_update: i, changes: [{ variant_id: v.id, variant: v.title, currency_code: currency, old_amount: old, new_amount: i.price }], price_check: { currency_code: currency, amount: old } }
  },
  handler: (ctx, i) => withIdentifierLock(ctx.container, ctx.tenantId!, async () => {
    const c = ctx.container
    const existing = await variantOfTenant(ctx, i.id)
    await assertIdentifiersUnique(c, ctx.tenantId!, i, i.id, !!ctx.vendorId)
    const currency = (await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)).default_currency_code
    const stored = i.price !== undefined ? await currentPrice(ctx, i.id, currency) : null
    assertChangedCurrencyPrecision(i.price, stored, currency, "price") // only a changed price is checked; an unchanged legacy price never fails
    const update: any = {}
    if (i.title !== undefined) update.title = i.title
    if (i.sku !== undefined) update.sku = i.sku
    if (i.manage_inventory !== undefined) update.manage_inventory = i.manage_inventory
    const { native, metadata } = splitIdentifiers(i, existing.metadata ?? null)
    Object.assign(update, native)
    if (metadata) update.metadata = metadata
    if (i.price !== undefined) {
      await assertPriceUnchangedSinceRequest(ctx, "catalog.variants.update", { currency_code: currency, amount: stored })
      update.prices = [{ amount: i.price, currency_code: currency }]
    }
    try {
      await updateProductVariantsWorkflow(c).run({ input: { selector: { id: i.id }, update } })
    } catch (e: any) {
      throw new FouladError("invalid_input", e?.message ?? "The variant could not be updated")
    }
    return { id: i.id, updated: Object.keys(update) }
  }),
})

defineCapability({
  name: "catalog.variants.delete",
  vendorAware: true,
  title: "Delete a product variation (approval required)",
  description: "Deletes one variant of a product. Sensitive: creates an approval request. The last variant of a product cannot be deleted (delete or unpublish the product instead). Past orders keep their lines.",
  action: "sensitive",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ id: z.string() }).strict(),
  approvalBinding: async (ctx, i) => { const v = await variantOfTenant(ctx, i.id); return { title: v.title, sku: v.sku ?? null, product_id: v.product_id } },
  preview: async (ctx, i) => {
    const v = await variantOfTenant(ctx, i.id)
    return { variant: v.title, product_id: v.product_id }
  },
  handler: async (ctx, i) => {
    const v = await variantOfTenant(ctx, i.id)
    const product = await productWithOptions(ctx.container, v.product_id)
    if ((product.variants ?? []).length <= 1) throw new FouladError("conflict", "A product needs at least one variant. Delete or unpublish the product instead.")
    await deleteProductVariantsWorkflow(ctx.container).run({ input: { ids: [i.id] } })
    return { id: i.id, deleted: true }
  },
})
