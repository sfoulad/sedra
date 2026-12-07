import { appRoute } from "../../../../_route"
import { downloadAttachment, sedraViewer } from "../../../../../../../lib/foulad/helpdesk"
import { sendFile } from "../../../../helpdesk/_files"

/** GET /sedra/app/admin/helpdesk/attachments/{id} — platform context, audited (appRoute superAdmin). */
export const GET = appRoute({ superAdmin: true }, async (req: any, _b, ctx, res) => {
  sendFile(res, await downloadAttachment(req.scope, sedraViewer(ctx!.actor), req.params.id))
})
