import { appRoute } from "../../../../_route"
import { invokeForApp } from "../../../../../../../lib/foulad/app-invoke"

/** GET …/campaigns/packs — ready-made campaign packs (members). */
export const GET = appRoute({}, async (req, _b, ctx) => invokeForApp(req, ctx!, "campaigns.packs.list", {}))
