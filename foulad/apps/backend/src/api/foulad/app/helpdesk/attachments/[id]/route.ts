import { appRoute } from "../../../_route"
import { businessViewer, downloadAttachment } from "../../../../../../lib/foulad/helpdesk"
import { tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { sendFile } from "../../_files"

/** GET /sedra/app/helpdesk/attachments/{id}?tenant_id= — a file of one of the business's conversations (support.view). Needs the session. */
export const GET = appRoute({}, async (req: any, _b, ctx, res) => {
  const ref = typeof req.query?.tenant_id === "string" ? req.query.tenant_id : ""
  if (!ref) throw new FouladError("not_found", "File not found")
  const t = await tenantFor(req.scope, ctx!.actor, ref)
  sendFile(res, await downloadAttachment(req.scope, await businessViewer(req.scope, ctx!.actor, t.id), req.params.id))
})
