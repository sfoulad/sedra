import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { storeTenant } from "../_tenant"
import { sendError } from "../../../../lib/foulad/http"
import { listOptions } from "../../../../lib/foulad/capabilities/delivery"

/**
 * GET /store/sedra/delivery-options — the delivery options and pickup points this business offers (enabled ones only),
 * for product pages and checkout (a vending machine's own option is never listed): { options: [{ id, kind, name, name_ar, description, amount, currency_code, pickup }] }.
 * `currency_code` is the currency of `amount` (the business currency unless the option has no price in it).
 * Exact fees are still calculated on the cart at checkout.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const { tenant } = await storeTenant(req)
    const opts = await listOptions({ container: req.scope, tenantId: tenant.id, vendorId: null, actor: null }, tenant, { shopper: true })
    res.setHeader("Cache-Control", "public, max-age=60")
    res.setHeader("Vary", "x-publishable-api-key")
    res.json({ options: opts.filter((o: any) => o.enabled).map(({ enabled: _e, ...o }: any) => o) })
  } catch (e) { sendError(res, e) }
}
