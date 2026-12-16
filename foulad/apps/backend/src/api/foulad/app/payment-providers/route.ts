import { appRoute } from "../_route"
import { catalog } from "../../../../lib/foulad/payment-providers"
import { providersFor } from "../../../../lib/foulad/live-payments"

/**
 * GET /sedra/app/payment-providers — gateways a business can connect, with form metadata (any signed-in user).
 * No business in the path. Without `?tenant=`, "live" is listed in `modes` when SEDRA_LIVE_PAYMENTS_ENABLED is on and the caller
 * is a member of at least one allowlisted business (D18; a UI hint, createAccount and enable still check the actual business).
 * With `?tenant=` (members only) or GET /sedra/app/businesses/:tenant/payment-providers it is that business alone.
 */
export const GET = appRoute({}, async (req, _b, ctx) => ({ providers: await providersFor(req.scope, ctx!.actor, (req.query as any)?.tenant, catalog()) }))
