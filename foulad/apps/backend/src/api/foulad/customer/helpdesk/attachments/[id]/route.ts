import { route } from "../../../_lib"
import { customerViewer, downloadAttachment } from "../../../../../../lib/foulad/helpdesk"
import { sendFile } from "../../../../app/helpdesk/_files"

/** GET /sedra/customer/helpdesk/attachments/{id} — a file of one of my conversations (or my own unsent upload). */
export const GET = route({ stepUp: "history" }, async (req: any, _b, id, tenant, res) => {
  sendFile(res, await downloadAttachment(req.scope, customerViewer(id!, tenant), req.params.id))
})
