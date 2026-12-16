import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../lib/foulad/http"
import { storeTenant } from "../_tenant"
import { websiteUrl } from "../../../../lib/foulad/website-address"
import { storefrontState } from "../../../../lib/foulad/storefront-state"

/**
 * GET /store/sedra/storefront-state — live publication, suspension and commercial state of this storefront's business.
 * The storefront Worker reads it once per page view, always (not only with the HTML cache), before it renders anything:
 * it is the authority on whether the site is public, and the Worker's cached tenant and site reads are not. Never
 * cached, never limited per IP (the Worker does not sign the shopper's IP on this read: it runs once per page view, so it
 * must not spend a shopper's tenant-read budget, and unsigned reads all arrive from the Worker's addresses); bounded by
 * single flight per storefront, a timeout and a per-process cap (503 `unavailable`, reason `storefront_state_timeout` /
 * `storefront_state_busy`, fail closed), and the stamp's own memo, concurrency cap and statement timeout.
 * A suspended business answers 403 (storeTenant), exactly as GET /store/sedra/tenant does. Public fields only.
 *
 * `?stamp=0` (sent when the HTML cache is off) skips the catalog stamp and the website URL: `cache_version` is then null
 * and the answer is just the live parts.
 *
 *   { state: { state: "live" | "unpublished" | "never_published", cache_version: string | null, live_version: string } }
 *
 * The body is public, so it carries no commercial-lock state at all (no can_transact, no reason, no verification
 * status): a commercial lock is enforced by Core on carts, payments and orders (commercialState) and does not take the
 * site offline, so the Worker has no use for it. `live_version` is an HMAC under a server secret (storefront-state.ts), so
 * the lock cannot be recovered from it.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const scIds: string[] = (req as any).publishable_key_context?.sales_channel_ids ?? []
    const stamp = (req.query as any)?.stamp !== "0"
    const state = await storefrontState(req.scope, scIds, async () => (await storeTenant(req)).tenant, (t) => websiteUrl(req.scope, t.id, t), { stamp })
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Vary", "x-publishable-api-key")
    res.json({ state })
  } catch (e) {
    sendError(res, e)
  }
}
