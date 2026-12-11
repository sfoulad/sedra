import { appRoute } from "../../../_route"
import { checkUsername } from "../../../../../../lib/foulad/usernames"

/** GET /sedra/app/me/username/check?u= -> { available, reason? } (taken, reserved, invalid, too_soon). */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx) => checkUsername(req.scope, "person", ctx!.actor.id, (req.query as any)?.u))
