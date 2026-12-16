import { z } from "zod"
import { Modules } from "@medusajs/framework/utils"
import { defineCapability } from "../registry"
import { assertScopedProduct } from "../scope"
import { PRODUCT_TEXT_LIMITS, validateProductText } from "../product-text"

/**
 * Validate target for product text (D12, marketing.product_description_draft@1). Read-only: it saves nothing; the
 * person (or an approved flow) saves the returned normalized_patch with catalog.products.update.
 */
defineCapability({
  name: "catalog.products.validate_text",
  vendorAware: true,
  title: "Validate product text",
  description: "Checks a drafted product title or description (English and Arabic) without saving anything: plain text only (no HTML, CSS, scripts or templates), length limits, then advisory warnings (too short, too long for a phone, capitals, links or contact details, wrong language field). Optionally compares with an existing product of this business. Returns valid, JSON-pointer issues and warnings, changes per field and normalized_patch to send to catalog.products.update. Never edits or publishes.",
  action: "read",
  scope: "catalog:read",
  minRole: "operator",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({
    id: z.string().max(100).optional().describe("Product id of this business, to report what would change; omit for a new product"),
    title: z.string().max(PRODUCT_TEXT_LIMITS.title_max * 2).optional(),
    title_ar: z.string().max(PRODUCT_TEXT_LIMITS.title_ar_max * 2).optional(),
    description: z.string().max(PRODUCT_TEXT_LIMITS.description_max * 2).optional(),
    description_ar: z.string().max(PRODUCT_TEXT_LIMITS.description_ar_max * 2).optional(),
  }).strict(),
  handler: async (ctx, { id, ...text }) => {
    let current: Parameters<typeof validateProductText>[1] = null
    if (id) {
      await assertScopedProduct(ctx, id)
      const p: any = await ctx.container.resolve(Modules.PRODUCT).retrieveProduct(id)
      current = { title: p.title, description: p.description, title_ar: p.metadata?.title_ar, description_ar: p.metadata?.description_ar }
    }
    const r = validateProductText(text, current)
    return { ...r, product_id: id ?? null, normalized_patch: r.normalized_patch ? { ...(id ? { id } : {}), ...r.normalized_patch } : null }
  },
})
