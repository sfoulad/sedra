import { appRoute } from "../../../foulad/app/_route"
import { FouladError } from "../../../../lib/foulad/errors"
import { publicCatalogue } from "../../../../lib/foulad/commercial-catalogue"

/**
 * GET /sedra/catalog/packages?currency=bhd — the public commercial catalogue (read-only, no sign-in, rate-limited).
 * Packages, bilingual names and descriptions, monthly and yearly prices, trial, included capabilities, public limits
 * (null = unlimited) and public commercial terms. Never includes internal cost settings, custom allowances, businesses
 * or non-commercial plans. Contract: docs/contracts/commercial-catalogue.md.
 */
export const GET = appRoute({ auth: false, limit: 120 }, async (req, _b, _ctx, res) => {
  const currency = String((req.query as any).currency ?? "bhd").toLowerCase()
  if (!/^[a-z]{3}$/.test(currency)) throw new FouladError("invalid_input", "currency must be a three-letter code", { field: "currency" })
  const out = await publicCatalogue(req.scope, currency)
  res.setHeader("Cache-Control", "public, max-age=300")
  // Public data without credentials or personal data: any site (sedra.one, Marketing) may read it from a browser.
  res.setHeader("Access-Control-Allow-Origin", "*")
  return out
})
