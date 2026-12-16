import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { sendError } from "../../../../lib/foulad/http"
import { tenantCategoryIds } from "../../../../lib/foulad/scope"
import { storeTenant } from "../_tenant"

/**
 * GET /store/foulad/categories — this storefront's categories only.
 * Medusa's /store/product-categories is platform-global and must not be used by tenant storefronts.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const { tenant } = await storeTenant(req)
    const ids = await tenantCategoryIds(req.scope, tenant.id)
    const cats = ids.length ? await (req.scope as any).resolve(Modules.PRODUCT).listProductCategories({ id: ids, is_active: true, is_internal: false }, { take: 200, order: { rank: "ASC" } }) : []
    res.setHeader("Cache-Control", "private, max-age=60")
    // Targeted at the Sedra storefront edge cache, whose keys carry the publishable key (Vary); generic shared caches stay excluded by `private`.
    res.setHeader("Sedra-Edge-Cache-Control", "max-age=60")
    res.setHeader("Vary", "x-publishable-api-key")
    res.json({ product_categories: cats.map((c: any) => ({ id: c.id, name: c.name, handle: c.handle, name_ar: c.metadata?.name_ar ?? null, parent_category_id: c.parent_category_id })) })
  } catch (e) {
    sendError(res, e)
  }
}
