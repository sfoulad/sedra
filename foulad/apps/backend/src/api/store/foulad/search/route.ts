import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "../../../../lib/foulad/errors"
import { sendError } from "../../../../lib/foulad/http"
import { clientIp } from "../../../../lib/foulad/client-ip"
import { rateLimit } from "../../../../lib/foulad/rate-limit"
import { TenantScope } from "../../../../lib/foulad/scope"
import { searchProducts } from "../../../../lib/foulad/search"
import { storeTenant } from "../_tenant"

/** Most products one business can have searched at once; a larger catalog is cut here (newest first) and says so. */
export const SEARCH_CATALOG_CAP = 2000

/** Ids per page: default and ceiling (a caller asking for more gets the ceiling). */
export const SEARCH_PAGE_DEFAULT = 100
export const SEARCH_PAGE_MAX = 200
/** Requests per minute per business and client address on this public route (sedra-api-contracts: rate limits). */
export const SEARCH_RATE_LIMIT = 120

const intParam = (v: unknown, fallback: number, min: number, max: number) => {
  const n = Number.parseInt(String(v ?? ""), 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

/**
 * GET /store/sedra/search?q=&category_id=&limit=&offset= (additive, D16 criterion 1): the ids of this business's
 * published products that match `q` in Arabic or English, best first. Tenant-scoped through the publishable key's
 * business (TenantScope.productIds), published products only; prices, stock, sorting and the sales channel stay with
 * Medusa's own product read, which the storefront applies to these ids.
 *
 * 200 `{ product_ids, count, limit, offset, has_more, truncated }`: one page of ids (`limit` 1..200, default 100) out of
 * `count` matches; `truncated` is true when the business has more than SEARCH_CATALOG_CAP products and only the newest
 * were searched. 429 `rate_limited` (with Retry-After) above SEARCH_RATE_LIMIT requests a minute per business and address.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const { tenant } = await storeTenant(req)
    const rl = rateLimit(`store-search:${tenant.id}:${clientIp(req as any)}`, SEARCH_RATE_LIMIT)
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((rl.retryAfterMs ?? 60_000) / 1000))))
      throw new FouladError("rate_limited", "Too many requests")
    }
    const q = String(req.query.q ?? "").slice(0, 100)
    const categoryId = typeof req.query.category_id === "string" && req.query.category_id ? req.query.category_id : undefined
    const limit = intParam(req.query.limit, SEARCH_PAGE_DEFAULT, 1, SEARCH_PAGE_MAX)
    const offset = intParam(req.query.offset, 0, 0, SEARCH_CATALOG_CAP)
    const ids = await TenantScope.productIds(req.scope, tenant.id)
    let products: any[] = []
    if (ids.length) {
      const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
      const { data } = await query.graph({
        entity: "product",
        fields: ["id", "title", "handle", "description", "metadata", "created_at", "categories.id", "variants.sku"],
        filters: { id: ids, status: "published" },
        pagination: { take: SEARCH_CATALOG_CAP, order: { created_at: "DESC" } },
      })
      products = data
    }
    const matched = searchProducts(products, q, { categoryId })
    res.setHeader("Cache-Control", "private, max-age=30")
    res.setHeader("Vary", "x-publishable-api-key")
    res.json({
      product_ids: matched.slice(offset, offset + limit).map((p) => p.id), count: matched.length, limit, offset,
      has_more: offset + limit < matched.length, truncated: ids.length > SEARCH_CATALOG_CAP,
    })
  } catch (e) {
    sendError(res, e)
  }
}
