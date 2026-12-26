import { reconcileProductListing } from "../participation"
import crypto from "crypto"
import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  createInventoryLevelsWorkflow,
  createProductCategoriesWorkflow,
  createProductsWorkflow,
  updateProductCategoriesWorkflow,
  deleteProductsWorkflow,
  updateProductsWorkflow,
  updateProductVariantsWorkflow,
} from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { TenantScope, tenantCategoryIds, scopedProductIds, assertScopedProduct } from "../scope"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { assertChangedCurrencyPrecision, assertCurrencyPrecision, moneyInput } from "../money-precision"
import { listingStatus, stockState, variantStock } from "../catalog-extras"
import { assertUsage, withUsageLock } from "../usage-limits"
import { assertIdentifiersUnique, assertNoDuplicateWithinRequest, identifierShape, splitIdentifiers, variantIdentifierView, variantsHoldingCode, withIdentifierLock } from "../variant-identifiers"

const money = z.number().nonnegative().max(1_000_000).describe("Amount in major units, e.g. 12.5 = 12.500 BHD")
const handle = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120)

const PRODUCT_FIELDS = [
  "id", "title", "subtitle", "handle", "status", "description", "thumbnail", "created_at", "updated_at", "metadata",
  "categories.id", "categories.name",
  "variants.id", "variants.title", "variants.sku", "variants.manage_inventory",
  "variants.metadata", "variants.barcode", "variants.ean", "variants.upc", "variants.weight", "variants.length", "variants.width", "variants.height", "variants.hs_code", "variants.origin_country", "variants.thumbnail",
  "variants.prices.amount", "variants.prices.currency_code",
  "images.id", "images.url", "images.rank", "options.id", "options.title", "options.values.id", "options.values.value",
  "variants.options.id", "variants.options.value", "variants.options.option.title",
]

/** Additive fields per product: images, options, stock per variant and marketplace listing status. */
async function enrich(ctx: any, rows: any[]) {
  const vids = rows.flatMap((p) => (p.variants ?? []).map((v: any) => v.id))
  const [stock, listing] = await Promise.all([variantStock(ctx.container, ctx.tenantId!, vids), listingStatus(ctx.container, ctx.tenantId!, rows.map((p) => p.id))])
  return rows.map((p) => {
    const base = view(p)
    const variants = base.variants.map((v: any) => {
      const raw = (p.variants ?? []).find((x: any) => x.id === v.id)
      const qty = v.manage_inventory ? stock.get(v.id) ?? 0 : null
      return { ...v, stock: qty, stock_state: stockState(!!v.manage_inventory, qty ?? undefined), options: Object.fromEntries((raw?.options ?? []).map((o: any) => [o.option?.title ?? "Option", o.value])) }
    })
    const tracked = variants.filter((v: any) => v.manage_inventory)
    const total = tracked.length ? tracked.reduce((s: number, v: any) => s + (v.stock ?? 0), 0) : null
    const l = listing.get(p.id)
    return {
      ...base, variants,
      images: [...(p.images ?? [])].sort((a: any, b: any) => (a.rank ?? 0) - (b.rank ?? 0)).map((i: any) => i.url),
      options: (p.options ?? []).map((o: any) => ({ id: o.id, title: o.title, values: (o.values ?? []).map((v: any) => v.value) })),
      total_stock: total,
      stock_state: !tracked.length ? "not_tracked" : variants.every((v: any) => !v.manage_inventory || v.stock_state === "out_of_stock") ? "out_of_stock" : variants.some((v: any) => v.stock_state === "low_stock" || v.stock_state === "out_of_stock") ? "low_stock" : "in_stock",
      marketplace_listing_status: l?.status ?? null,
      marketplace_tenant_id: l?.marketplace_tenant_id ?? null,
    }
  })
}

function productThumbnailUrl(p: any): string | null {
  if (typeof p.thumbnail === "string" && p.thumbnail) return p.thumbnail
  const first = [...(p.images ?? [])].sort((a: any, b: any) => (a.rank ?? 0) - (b.rank ?? 0)).find((i: any) => typeof i.url === "string" && i.url)
  return first?.url ?? null
}

function view(p: any) {
  return {
    id: p.id, title: p.title, subtitle: p.subtitle, handle: p.handle, status: p.status,
    description: p.description, thumbnail: p.thumbnail,
    // Additive: a stable image for lists. The product thumbnail, else its first image (by rank), else null.
    thumbnail_url: productThumbnailUrl(p),
    // Additive: the Arabic texts the business saved (null when none).
    title_ar: typeof p.metadata?.title_ar === "string" && p.metadata.title_ar.trim() ? p.metadata.title_ar : null, description_ar: typeof p.metadata?.description_ar === "string" && p.metadata.description_ar.trim() ? p.metadata.description_ar : null,
    categories: (p.categories ?? []).map((c: any) => ({ id: c.id, name: c.name })),
    variants: (p.variants ?? []).map((v: any) => ({
      id: v.id, title: v.title, sku: v.sku, manage_inventory: v.manage_inventory,
      ...variantIdentifierView(v),
      // Additive: the variant's own image when it has one, else the product's stable thumbnail_url.
      thumbnail_url: v.thumbnail || productThumbnailUrl(p),
      prices: (v.prices ?? []).map((pr: any) => ({ amount: Number(pr.amount), currency_code: pr.currency_code })),
    })),
    updated_at: p.updated_at,
  }
}

async function tenantCurrency(container: any, tenantId: string) {
  const t = await container.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  return t.default_currency_code as string
}

async function linkToTenant(container: any, tenantId: string, module: string, key: string, ids: string[]) {
  if (!ids.length) return
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  await link.create(ids.map((id) => ({ foulad_tenant: { foulad_tenant_id: tenantId }, [module]: { [key]: id } })))
}

defineCapability({
  name: "catalog.products.search",
  vendorAware: true,
  title: "Search products",
  description: "Searches the selected business's products by text (title/handle/description) and status. Returns variants, SKUs and prices. Only this business's products are visible.",
  action: "read",
  scope: "catalog:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    q: z.string().max(200).optional(),
    status: z.enum(["draft", "proposed", "published", "rejected"]).optional(),
    category_id: z.string().optional(),
    stock: z.enum(["in_stock", "low_stock", "out_of_stock"]).optional().describe("low_stock = 1 to 5 left in some variant, or any variant out"),
    channel: z.enum(["website", "marketplace"]).optional().describe("marketplace = products published in a marketplace"),
    barcode: z.string().trim().min(1).max(64).optional().describe("Find the product and variant with this scanned code (barcode, EAN or UPC, exact match, this business only)"),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  }).strict(),
  handler: async (ctx, input) => {
    let ids = await scopedProductIds(ctx)
    if (!ids.length) return { products: [], count: 0 }
    if (input.channel === "marketplace") {
      const l = await listingStatus(ctx.container, ctx.tenantId!, ids)
      ids = ids.filter((id) => l.get(id)?.status === "published")
      if (!ids.length) return { products: [], count: 0 }
    }
    let matched: Map<string, { variant_id: string; field: string }[]> | null = null
    if (input.barcode) {
      const own = new Set(ids)
      matched = new Map()
      for (const h of await variantsHoldingCode(ctx.container, input.barcode)) {
        if (!own.has(h.product_id)) continue
        matched.set(h.product_id, [...(matched.get(h.product_id) ?? []), { variant_id: h.id, field: h.field }])
      }
      ids = [...matched.keys()]
      if (!ids.length) return { products: [], count: 0 }
    }
    const withMatches = (rows: any[]) => (matched ? rows.map((p) => ({ ...p, matched_variants: matched!.get(p.id) ?? [] })) : rows)
    const query = ctx.container.resolve(ContainerRegistrationKeys.QUERY)
    const filters = { id: ids, ...(input.q ? { q: input.q } : {}), ...(input.status ? { status: input.status } : {}), ...(input.category_id ? { categories: { id: input.category_id } } : {}) } as any
    if (input.stock) {
      // Stock is computed per business location, so this filter is applied after loading (up to 500 products).
      const { data } = await query.graph({ entity: "product", fields: PRODUCT_FIELDS, filters, pagination: { take: 500, skip: 0, order: { updated_at: "DESC" } } })
      const all = (await enrich(ctx, data)).filter((p: any) => p.stock_state === input.stock || (input.stock === "low_stock" && p.stock_state === "low_stock"))
      return { products: withMatches(all.slice(input.offset, input.offset + input.limit)), count: all.length }
    }
    const { data, metadata } = await query.graph({ entity: "product", fields: PRODUCT_FIELDS, filters, pagination: { take: input.limit, skip: input.offset, order: { updated_at: "DESC" } } })
    return { products: withMatches(await enrich(ctx, data)), count: metadata?.count ?? data.length }
  },
})

defineCapability({
  name: "catalog.products.get",
  vendorAware: true,
  title: "Get a product",
  description: "Returns one product of the selected business. Give either id or handle (one of them is required).",
  action: "read",
  scope: "catalog:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ id: z.string().optional(), handle: handle.optional() }).strict().refine((v) => v.id || v.handle, "id or handle required"),
  handler: async (ctx, input) => {
    const ids = await scopedProductIds(ctx)
    const query = ctx.container.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({ entity: "product", fields: PRODUCT_FIELDS, filters: (input.id ? { id: input.id } : { id: ids, handle: input.handle }) as any })
    const p = data.find((d: any) => ids.includes(d.id))
    if (!p) throw new FouladError("not_found", "Product not found in this business")
    return (await enrich(ctx, [p]))[0]
  },
})

const createInput = z.object({
  title: z.string().min(1).max(200),
  title_ar: z.string().max(200).optional().describe("Arabic title (stored in product metadata)"),
  handle: handle.optional(),
  description: z.string().max(5000).optional(),
  description_ar: z.string().max(5000).optional(),
  status: z.enum(["draft", "published"]).default("draft"),
  thumbnail: z.url().optional(),
  images: z.array(z.url()).max(20).optional().describe("Additional image URLs (https), in display order"),
  external_id: z.string().min(1).max(120).optional().describe("Your own id for this product (for example from a previous shop); stored for imports and reconciliation"),
  category_ids: z.array(z.string()).max(10).default([]),
  variants: z.array(z.object({
    title: z.string().min(1).max(100).default("Default"),
    sku: z.string().max(64).optional(),
    price: money,
    initial_stock: z.number().int().min(0).max(1_000_000).default(0),
    ...identifierShape,
  })).min(1).max(50),
}).strict()

defineCapability({
  name: "catalog.products.create",
  vendorAware: true,
  title: "Create a product",
  description: "Creates a product in the selected business with one or more variants priced in the business currency, attaches it to the business's sales channel and seeds stock at the business's stock locations. Supports dry_run. Defaults to draft. Creating it as published by an AI assistant or integration only creates an approval request for a manager or owner.",
  action: "write",
  scope: "catalog:write",
  minRole: "operator",
  tenantScoped: true,
  input: createInput,
  // Publishing makes its prices visible to customers at once (create-then-swap, MCP-S-02 review). Drafts stay free.
  apiClientApproval: { reason: "creating a product as published", when: (_ctx, i) => i.status === "published" },
  preview: async (ctx, input) => {
    const currency = await tenantCurrency(ctx.container, ctx.tenantId!)
    for (const v of input.variants) assertCurrencyPrecision(v.price, currency, "price")
    return {
      will_create: { title: input.title, status: input.status, variants: input.variants.map((v) => ({ title: v.title, sku: v.sku, price: v.price, currency: "tenant default" })) },
      sales_channels: await TenantScope.salesChannelIds(ctx.container, ctx.tenantId!),
    }
  },
  // limits.products: checked and created under one per-business lock, so concurrent creates cannot pass the limit.
  handler: async (ctx, input) => withUsageLock(ctx.container, ctx.tenantId!, "products", () => withIdentifierLock(ctx.container, ctx.tenantId!, async () => {
    await assertUsage(ctx.container, ctx.tenantId!, "products")
    assertNoDuplicateWithinRequest(input.variants)
    for (const v of input.variants) await assertIdentifiersUnique(ctx.container, ctx.tenantId!, v, undefined, !!ctx.vendorId)
    const c = ctx.container
    const [scIds, locIds, catIds, currency] = await Promise.all([
      TenantScope.salesChannelIds(c, ctx.tenantId!),
      TenantScope.stockLocationIds(c, ctx.tenantId!),
      tenantCategoryIds(c, ctx.tenantId!),
      tenantCurrency(c, ctx.tenantId!),
    ])
    for (const v of input.variants) assertCurrencyPrecision(v.price, currency, "price")
    for (const id of input.category_ids) if (!catIds.includes(id)) throw new FouladError("not_found", `Category ${id} not found in this business`)
    const fulfillment = c.resolve(Modules.FULFILLMENT)
    const [profile] = await fulfillment.listShippingProfiles({ type: "default" }, { take: 1 })
    // Handles are platform-unique in Medusa: namespace by business and de-duplicate so two
    // sellers can list products with the same title (Arabic-only titles get a short random slug).
    const tenantRec = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    const productModule = c.resolve(Modules.PRODUCT)
    const slug = input.title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)
    const baseHandle = input.handle ?? `${tenantRec.handle}-${slug || crypto.randomBytes(3).toString("hex")}`
    let productHandle = baseHandle
    for (let n = 2; (await productModule.listProducts({ handle: productHandle }, { take: 1, withDeleted: true })).length; n++) {
      if (input.handle) throw new FouladError("conflict", `Handle ${input.handle} is already used`)
      productHandle = `${baseHandle}-${n}`
    }
    const { result } = await createProductsWorkflow(c).run({
      input: {
        products: [{
          title: input.title,
          handle: productHandle,
          description: input.description,
          status: input.status,
          thumbnail: input.thumbnail,
          images: input.images?.map((url) => ({ url })),
          shipping_profile_id: profile?.id,
          category_ids: input.category_ids,
          metadata: { title_ar: input.title_ar, description_ar: input.description_ar, created_via: ctx.channel, ...(input.external_id ? { external_id: input.external_id } : {}) },
          sales_channels: scIds.map((id) => ({ id })),
          options: [{ title: "Variant", values: input.variants.map((v) => v.title) }],
          variants: input.variants.map((v) => ({
            title: v.title,
            sku: v.sku,
            manage_inventory: true,
            ...(({ native, metadata }) => ({ ...native, ...(metadata ? { metadata } : {}) }))(splitIdentifiers(v)),
            options: { Variant: v.title },
            prices: [{ amount: v.price, currency_code: currency }],
          })),
        }],
      },
    })
    const product = result[0]
    await linkToTenant(c, ctx.tenantId!, Modules.PRODUCT, "product_id", [product.id])
    if (ctx.vendorId) {
      await c.resolve(ContainerRegistrationKeys.LINK).create({ [MARKETPLACE_MODULE]: { foulad_vendor_id: ctx.vendorId }, [Modules.PRODUCT]: { product_id: product.id } })
    }

    // Seed inventory levels at every tenant location (first location gets the initial stock).
    const query = c.resolve(ContainerRegistrationKeys.QUERY)
    const { data: vars } = await query.graph({ entity: "variant", fields: ["id", "title", "inventory_items.inventory_item_id"], filters: { product_id: product.id } })
    const levels: any[] = []
    for (const v of vars) {
      const item = v.inventory_items?.[0]?.inventory_item_id
      const spec = input.variants.find((s) => s.title === v.title)
      if (!item) continue
      locIds.forEach((loc, i) => levels.push({ inventory_item_id: item, location_id: loc, stocked_quantity: i === 0 ? spec?.initial_stock ?? 0 : 0 }))
    }
    if (levels.length) await createInventoryLevelsWorkflow(c).run({ input: { inventory_levels: levels } })
    // product.created fires before the tenant link exists, so an approved marketplace participant's new published
    // product is listed here (the subscriber covers later changes). Never fails the create.
    if (product.status === "published") await reconcileProductListing(c, product.id, ctx.tenantId).catch(() => undefined)
    return { id: product.id, handle: product.handle, status: product.status, variants: vars.map((v: any) => ({ id: v.id, title: v.title })) }
  })),
})

/** A product's status and pictures, images in display order. The caller has checked that the product is in scope. */
async function productPictures(ctx: { container: any }, id: string) {
  const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["status", "thumbnail", "images.url", "images.rank"], filters: { id } })
  const p: any = data[0]
  return { status: p?.status as string | undefined, thumbnail: (p?.thumbnail ?? null) as string | null, images: [...(p?.images ?? [])].sort((a: any, b: any) => (a.rank ?? 0) - (b.rank ?? 0)).map((x: any) => x.url as string) }
}

defineCapability({
  name: "catalog.products.update",
  vendorAware: true,
  title: "Update a product",
  description: "Updates title, description, Arabic texts, status (draft/published), thumbnail or categories of a product in the selected business. Prices are changed with catalog.prices.bulk_update. Publishing a draft, or changing the images of a published product, by an AI assistant or integration only creates an approval request for a manager or owner.",
  action: "write",
  scope: "catalog:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    id: z.string(),
    title: z.string().min(1).max(200).optional(),
    title_ar: z.string().max(200).optional(),
    description: z.string().max(5000).optional(),
    description_ar: z.string().max(5000).optional(),
    status: z.enum(["draft", "published"]).optional(),
    thumbnail: z.url().nullable().optional().describe("null removes the thumbnail"),
    images: z.array(z.url().refine((u) => u.startsWith("https://"), "Only https URLs")).max(20).optional().describe("Full ordered image list (replaces the current images); upload with POST /businesses/{t}/media"),
    category_ids: z.array(z.string()).max(10).optional(),
  }).strict(),
  // Publishing a draft shows its prices to customers (create-then-swap, MCP-S-02 review).
  apiClientApproval: { reason: "publishing a product or changing the images of a published one", when: async (ctx, i) => {
    if (i.status === undefined && i.thumbnail === undefined && !i.images) return false
    if (i.status === "draft") return false
    await assertScopedProduct(ctx, i.id)
    const [product] = await ctx.container.resolve(Modules.PRODUCT).listProducts({ id: i.id }, { select: ["id", "status"], take: 1 })
    if (product?.status !== "published") return i.status === "published"
    if (i.thumbnail === undefined && !i.images) return false
    // Customers see a published product's pictures at once. Sending the current ones again changes nothing.
    const p = await productPictures(ctx, i.id)
    return (i.thumbnail !== undefined && i.thumbnail !== p.thumbnail) || (!!i.images && i.images.join("\n") !== p.images.join("\n"))
  } },
  // Publishing is approved for the product as it was: texts, images, categories and which variants it has.
  // Amounts are left out: an assistant cannot change the price of an existing variant without its own approval, so a
  // price that moved since the request was set or approved by a person. A variant added since then is a new id.
  approvalBinding: async (ctx, i) => {
    if (i.status !== "published") {
      if (i.thumbnail === undefined && !i.images) return undefined
      await assertScopedProduct(ctx, i.id)
      return productPictures(ctx, i.id)
    }
    await assertScopedProduct(ctx, i.id)
    const { data } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["title", "handle", "description", "thumbnail", "metadata", "images.url", "categories.id", "options.title", "options.values.value", "variants.id", "variants.title", "variants.sku", "variants.options.value", "variants.options.option_id"], filters: { id: i.id } })
    const p: any = data[0]
    const by = (key: string) => (a: any, b: any) => String(a[key]).localeCompare(String(b[key]))
    return { title: p?.title, handle: p?.handle, options: (p?.options ?? []).map((o: any) => [o.title, (o.values ?? []).map((x: any) => x.value).sort()]).sort(), description: p?.description ?? null, thumbnail: p?.thumbnail ?? null, metadata: p?.metadata ?? null,
      images: (p?.images ?? []).map((x: any) => x.url).sort(), categories: (p?.categories ?? []).map((x: any) => x.id).sort(),
      variants: [...(p?.variants ?? [])].sort(by("id")).map((v: any) => ({ id: v.id, title: v.title, sku: v.sku ?? null, options: (v.options ?? []).map((x: any) => `${x.option_id}=${x.value}`).sort() })) }
  },
  preview: async (ctx, input) => {
    await assertScopedProduct(ctx, input.id)
    const changesPictures = input.thumbnail !== undefined || !!input.images
    return { will_update: input, ...(changesPictures ? { current: await productPictures(ctx, input.id) } : {}) }
  },
  handler: async (ctx, input) => {
    const c = ctx.container
    await assertScopedProduct(ctx, input.id)
    if (input.category_ids) {
      const catIds = await tenantCategoryIds(c, ctx.tenantId!)
      for (const id of input.category_ids) if (!catIds.includes(id)) throw new FouladError("not_found", `Category ${id} not found in this business`)
    }
    const product = await c.resolve(Modules.PRODUCT).retrieveProduct(input.id)
    const { id, title_ar, description_ar, images, ...rest } = input
    if (images) (rest as any).images = images.map((url) => ({ url }))
    const metadata = { ...(product.metadata ?? {}), ...(title_ar !== undefined ? { title_ar } : {}), ...(description_ar !== undefined ? { description_ar } : {}) }
    const { result } = await updateProductsWorkflow(c).run({ input: { selector: { id }, update: { ...rest, metadata } as any } })
    return { id: result[0].id, status: result[0].status, title: result[0].title, updated_at: result[0].updated_at }
  },
})

defineCapability({
  name: "catalog.products.delete",
  vendorAware: true,
  title: "Delete products (approval required)",
  description: "Deletes products from the selected business. Sensitive: creates an approval request that a human manager must approve before anything is deleted.",
  action: "sensitive",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ ids: z.array(z.string()).min(1).max(50) }).strict(),
  // The products as named to the approver: a renamed or republished one is no longer what was reviewed.
  approvalBinding: async (ctx, input) => {
    for (const id of input.ids) await assertScopedProduct(ctx, id)
    const products = await ctx.container.resolve(Modules.PRODUCT).listProducts({ id: input.ids }, { select: ["id", "title", "status"] })
    return products.map((p: any) => [p.id, p.title, p.status]).sort()
  },
  preview: async (ctx, input) => {
    for (const id of input.ids) await assertScopedProduct(ctx, id)
    const products = await ctx.container.resolve(Modules.PRODUCT).listProducts({ id: input.ids }, { select: ["id", "title", "status"] })
    return { will_delete: products.map((p: any) => ({ id: p.id, title: p.title, status: p.status })) }
  },
  handler: async (ctx, input) => {
    for (const id of input.ids) await assertScopedProduct(ctx, id)
    await deleteProductsWorkflow(ctx.container).run({ input: { ids: input.ids } })
    return { deleted: input.ids }
  },
})

const priceChanges = z.object({
  changes: z.array(z.object({ variant_id: z.string(), amount: z.union([money, z.string().trim().min(1).max(40)]).describe("Amount in major units: a JSON number or an exact decimal string such as \"12.345\"") })).min(1).max(500),
}).strict()

async function priceDiff(ctx: any, input: z.infer<typeof priceChanges>) {
  const query = ctx.container.resolve(ContainerRegistrationKeys.QUERY)
  const currency = await tenantCurrency(ctx.container, ctx.tenantId)
  const productIds = await scopedProductIds(ctx)
  const { data } = await query.graph({ entity: "variant", fields: ["id", "title", "product_id", "product.title", "prices.amount", "prices.currency_code"], filters: { id: input.changes.map((c) => c.variant_id) } })
  return input.changes.map((ch) => {
    const v = data.find((d: any) => d.id === ch.variant_id)
    if (!v || !productIds.includes(v.product_id)) throw new FouladError("not_found", `Variant ${ch.variant_id} not found in this business`)
    const old = v.prices?.find((p: any) => p.currency_code === currency)
    // Only a changed amount is checked; a stored price that exceeds the precision is shown as it is, never rewritten.
    // A decimal string is parsed exactly (too_many_decimals, never rounded).
    const amount = typeof ch.amount === "string" ? moneyInput(ch.amount, currency, "amount", { allowZero: true })! : ch.amount
    if (typeof amount === "number" && amount > 1_000_000) throw new FouladError("invalid_input", "The amount is too large", { reason: "amount_too_large", field: "amount" })
    assertChangedCurrencyPrecision(amount, old ? Number(old.amount) : null, currency, "amount")
    return { variant_id: v.id, product: v.product?.title, variant: v.title, currency_code: currency, old_amount: old ? Number(old.amount) : null, new_amount: amount, prices: v.prices }
  })
}

defineCapability({
  name: "catalog.prices.bulk_update",
  vendorAware: true,
  title: "Bulk-change variant prices (approval required)",
  description: "Changes prices of many variants in the business currency. Sensitive: returns a before/after preview and requires human approval before applying.",
  action: "sensitive",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  input: priceChanges,
  // The old and new price of every variant as the approver saw them: a price moved in between needs a new approval.
  approvalBinding: async (ctx, input) => (await priceDiff(ctx, input)).map(({ prices, ...r }) => r),
  preview: async (ctx, input) => ({ changes: (await priceDiff(ctx, input)).map(({ prices, ...r }) => r) }),
  handler: async (ctx, input) => {
    const diff = await priceDiff(ctx, input)
    await updateProductVariantsWorkflow(ctx.container).run({
      input: {
        product_variants: diff.map((d) => ({
          id: d.variant_id,
          prices: [
            ...(d.prices ?? []).filter((p: any) => p.currency_code !== d.currency_code).map((p: any) => ({ amount: Number(p.amount), currency_code: p.currency_code })),
            { amount: d.new_amount, currency_code: d.currency_code },
          ],
        })),
      },
    })
    return { updated: diff.map(({ prices, ...r }) => r) }
  },
})

defineCapability({
  name: "catalog.categories.list",
  vendorAware: true,
  title: "List categories",
  description: "Lists the selected business's product categories.",
  action: "read",
  scope: "catalog:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const ids = await tenantCategoryIds(ctx.container, ctx.tenantId!)
    if (!ids.length) return []
    const cats = await ctx.container.resolve(Modules.PRODUCT).listProductCategories({ id: ids }, { take: 500 })
    return cats.map((c: any) => ({ id: c.id, name: c.name, handle: c.handle, name_ar: c.metadata?.name_ar ?? null, parent_category_id: c.parent_category_id, is_active: c.is_active }))
  },
})

defineCapability({
  name: "catalog.categories.create",
  title: "Create a category",
  description: "Creates a product category in the selected business (optionally under a parent category of the same business).",
  action: "write",
  scope: "catalog:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({ name: z.string().min(1).max(120), name_ar: z.string().max(120).optional(), handle: handle.optional(), parent_category_id: z.string().optional() }).strict(),
  handler: async (ctx, input) => {
    const c = ctx.container
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    if (input.parent_category_id && !(await tenantCategoryIds(c, t.id)).includes(input.parent_category_id)) {
      throw new FouladError("not_found", "Parent category not found in this business")
    }
    // Category handles are globally unique in Medusa, so namespace them by tenant.
    const h = `${t.handle}-${input.handle ?? (input.name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "category")}`
    const { result } = await createProductCategoriesWorkflow(c).run({
      input: { product_categories: [{ name: input.name, handle: h, is_active: true, parent_category_id: input.parent_category_id ?? null, metadata: { name_ar: input.name_ar } }] },
    })
    await linkToTenant(c, t.id, Modules.PRODUCT, "product_category_id", [result[0].id])
    return { id: result[0].id, name: result[0].name, handle: result[0].handle }
  },
})

defineCapability({
  name: "catalog.categories.update",
  title: "Update a category",
  description: "Renames a product category of the selected business, sets its Arabic name, or shows or hides it. The handle and parent stay as they are. Other keys in the category's metadata are kept.",
  action: "write",
  scope: "catalog:write",
  minRole: "operator",
  tenantScoped: true,
  input: z.object({
    id: z.string(),
    name: z.string().min(1).max(120).optional(),
    name_ar: z.string().max(120).nullable().optional(),
    is_active: z.boolean().optional(),
  }).strict().refine((i) => i.name !== undefined || i.name_ar !== undefined || i.is_active !== undefined, { message: "Nothing to update" }),
  handler: async (ctx, input) => {
    const c = ctx.container
    if (!(await tenantCategoryIds(c, ctx.tenantId!)).includes(input.id)) throw new FouladError("not_found", "Category not found in this business")
    const [cur] = await c.resolve(Modules.PRODUCT).listProductCategories({ id: [input.id] }, { take: 1 })
    if (!cur) throw new FouladError("not_found", "Category not found in this business")
    const update: Record<string, any> = {}
    if (input.name !== undefined) update.name = input.name
    if (input.is_active !== undefined) update.is_active = input.is_active
    if (input.name_ar !== undefined) {
      const metadata = { ...((cur as any).metadata ?? {}) }
      if (input.name_ar === null || input.name_ar === "") delete metadata.name_ar
      else metadata.name_ar = input.name_ar
      update.metadata = metadata
    }
    const { result } = await updateProductCategoriesWorkflow(c).run({ input: { selector: { id: input.id }, update } as any })
    const r: any = Array.isArray(result) ? result[0] : result
    return { id: input.id, name: r?.name ?? update.name ?? (cur as any).name, name_ar: r?.metadata?.name_ar ?? update.metadata?.name_ar ?? (cur as any).metadata?.name_ar ?? null, is_active: r?.is_active ?? update.is_active ?? (cur as any).is_active }
  },
})
