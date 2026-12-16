import { z } from "zod"
import { appRoute } from "../../../_route"
import { helpdeskKey, idempotent, sedraViewer, uploadAttachment } from "../../../../../../lib/foulad/helpdesk"

const Body = z.object({ filename: z.string().max(200).optional(), content_type: z.string().max(100).optional(), data_base64: z.string().max(14_000_000) }).strict()

/** POST /sedra/app/admin/helpdesk/attachments {filename, content_type, data_base64} */
export const POST = appRoute({ superAdmin: true, body: Body, limit: 30 }, async (req: any, b, ctx) =>
  idempotent(req.scope, ctx!.actor, helpdeskKey(req, null), "attachments.upload", { tenant_id: null, b }, () => uploadAttachment(req.scope, sedraViewer(ctx!.actor), b)))
