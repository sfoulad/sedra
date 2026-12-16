import { appRoute } from "../../_route"
import { listJurisdictions } from "../../../../../lib/foulad/tax-jurisdictions"

/** GET /sedra/app/tax/jurisdictions — the tax jurisdictions Core supports (public, no secrets): authority, tax system, number rule. Bahrain only today. */
export const GET = appRoute({ auth: false }, async () => ({ jurisdictions: listJurisdictions() }))
