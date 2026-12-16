import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../lib/foulad/http"
import { storeTenant } from "../_tenant"
import { websiteUrl } from "../../../../lib/foulad/website-address"
import { storefrontState } from "../../../../lib/foulad/storefront-state"

/**
 * GET /store/sedra/storefront-state — live publication and commercial state of this storefront's business, for the
 * storefront Worker's anonymous HTML cache (HTML_CACHE; off by default). Never cached, never limited per IP (the Worker
 * does not sign the shopper's IP on this read: it runs once per page view, so it must not spend a shopper's tenant-read
 * budget); bounded by single flight per business and the stamp's own memo, concurrency cap and statement timeout.
 * A suspended business answers 403 (storeTenant), exactly as GET /store/sedra/tenant does. Public fields only.
 *
 *   { state: { state: "live" | "unpublished" | "never_published", can_transact: boolean, cache_version: string | null } }
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const { tenant: t, salesChannelIds } = await storeTenant(req)
    const url = await websiteUrl(req.scope, t.id, t)
    const state = await storefrontState(req.scope, t, salesChannelIds, url)
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Vary", "x-publishable-api-key")
    res.json({ state })
  } catch (e) {
    sendError(res, e)
  }
}
