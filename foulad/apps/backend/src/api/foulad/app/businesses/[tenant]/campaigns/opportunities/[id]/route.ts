import { appRoute } from "../../../../../_route"
import { invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/** GET …/campaigns/opportunities/:id — one proposal with its evidence (members). */
export const GET = appRoute({}, async (req, _b, ctx) => invokeForApp(req, ctx!, "campaigns.opportunities.get", { id: req.params.id }))
