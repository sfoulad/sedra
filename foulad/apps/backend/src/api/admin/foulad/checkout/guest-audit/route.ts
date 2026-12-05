import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendError } from "../../../../../lib/foulad/http"
import { guestCheckoutAudit } from "../../../../../lib/foulad/guest-checkout-audit"
import { adminActor, requirePlatformAdmin } from "../../_helpers"

/**
 * GET /admin/foulad/checkout/guest-audit — the guest checkout audit for the web admin (Sedra page, Guest checkout tab).
 * Same data and rule as GET /sedra/app/admin/checkout/guest-audit: platform administrators only (server-checked), read-only.
 */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    requirePlatformAdmin(await adminActor(req))
    res.setHeader("Cache-Control", "no-store")
    res.json(await guestCheckoutAudit(req.scope))
  } catch (e) {
    sendError(res, e)
  }
}
