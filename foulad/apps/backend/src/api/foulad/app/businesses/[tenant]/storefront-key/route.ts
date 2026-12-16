import { appRoute } from "../../../_route"
import { storefrontKey } from "../../../../../../lib/foulad/storefront-key"

/** GET /sedra/app/businesses/:tenant/storefront-key — the business's storefront publishable key (owners only). */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx) => storefrontKey(req.scope, ctx!.actor, String(req.params.tenant)))
