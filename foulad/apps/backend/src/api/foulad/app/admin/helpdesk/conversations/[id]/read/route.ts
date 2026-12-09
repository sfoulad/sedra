import { appRoute } from "../../../../../_route"
import { markRead, sedraViewer } from "../../../../../../../../lib/foulad/helpdesk"

/** POST /sedra/app/admin/helpdesk/conversations/{id}/read */
export const POST = appRoute({ superAdmin: true }, async (req: any, _b, ctx) => markRead(req.scope, sedraViewer(ctx!.actor), req.params.id))
