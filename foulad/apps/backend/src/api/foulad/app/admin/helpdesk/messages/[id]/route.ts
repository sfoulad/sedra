import { appRoute } from "../../../../_route"
import { editMessage, sedraViewer } from "../../../../../../../lib/foulad/helpdesk"

/** POST /sedra/app/admin/helpdesk/messages/{id} {text} | {delete: true} — within 15 minutes, own messages only. */
export const POST = appRoute({ superAdmin: true, limit: 60 }, async (req: any, b: any, ctx) => editMessage(req.scope, sedraViewer(ctx!.actor), req.params.id, b ?? {}))
