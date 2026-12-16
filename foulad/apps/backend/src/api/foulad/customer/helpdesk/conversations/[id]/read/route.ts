import { route } from "../../../../_lib"
import { customerViewer, markRead } from "../../../../../../../lib/foulad/helpdesk"

/** POST /sedra/customer/helpdesk/conversations/{id}/read — marks the conversation read for me. */
export const POST = route({ limit: 120, stepUp: { table: "foulad_helpdesk_conversation", param: "id" } }, async (req: any, _b, id, tenant) => markRead(req.scope, customerViewer(id!, tenant), req.params.id))
