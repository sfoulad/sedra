import { appRoute } from "../../../../../_route"
import { invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/** POST …/campaigns/:id/preview-token — a private 24-hour preview link of the overlay on the published website (managers). */
export const POST = appRoute({ limit: 30 }, async (req, b, ctx) => invokeForApp(req, ctx!, "campaigns.preview_link", { id: req.params.id }, b))
