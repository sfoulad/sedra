import { appRoute } from "../../../../../_route"
import { invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/** GET …/campaigns/:id/history — the campaign's audit trail (members). */
export const GET = appRoute({}, async (req, _b, ctx) => invokeForApp(req, ctx!, "campaigns.history", { id: req.params.id }))
