import { appRoute } from "../../../_route"
import { catalog } from "../../../../../../lib/foulad/payment-providers"
import { providersFor } from "../../../../../../lib/foulad/live-payments"

/** GET /sedra/app/businesses/:tenant/payment-providers — the gateway catalog for this business; "live" in `modes` only when it is on the live allowlist (D18) and the caller is a member. */
export const GET = appRoute({}, async (req, _b, ctx) => ({ providers: await providersFor(req.scope, ctx!.actor, req.params.tenant, catalog()) }))
