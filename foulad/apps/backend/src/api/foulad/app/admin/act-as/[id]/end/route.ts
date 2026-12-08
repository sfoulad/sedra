import { appRoute } from "../../../../_route"
import { endActAs } from "../../../../../../../lib/foulad/act-as"

/** POST /sedra/app/admin/act-as/{id}/end — ends one of my grants at once (ended_by me, end_reason "ended"). Idempotent. */
export const POST = appRoute({ superAdmin: true }, async (req, _b, ctx) => endActAs(req.scope, ctx!.actor, req.params.id))
